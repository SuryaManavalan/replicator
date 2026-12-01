#!/usr/bin/env python3
"""MCP server: lets any agent (Copilot in VS Code, Claude Code, ...) take part
in a live call: follow what is shown and said, and build on the shared
whiteboard with the human. Standard library only; MCP over stdio.

    python3 pipeline/replicator/mcp_server.py      (see .vscode/mcp.json)

The agent never has to manage session names or cursors:
- tools default to the session being recorded (else the newest one);
- `live_stream` resumes where this agent left off (the cursor is kept in the
  session dir), so a dropped or restarted agent just calls it again and gets a
  catch-up digest of what it missed;
- before any call starts it waits for one; when a call ends it says so, and a
  later call (another day, same chat) is picked up automatically.

Per session (samples/live/NAME/): agent.json (written here: who is connected,
cursor, last whiteboard version read), agent-notes.jsonl (the agent's notes
and summary, shown in the viewer), control.json (written by the viewer:
paused / read-only, messages from the human). The whiteboard itself lives in
the viewer's dev server, $REPLICATOR_VIEWER (default http://localhost:5173).
"""

from __future__ import annotations

import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from pathlib import Path

LIVE = Path(os.environ.get("REPLICATOR_LIVE", Path(__file__).resolve().parents[2] / "samples" / "live"))
VIEWER = os.environ.get("REPLICATOR_VIEWER", "http://localhost:5173").rstrip("/")
STAMP = re.compile(r"@(\d+):(\d+(?:\.\d+)?)")
CLIENT = {"name": "agent"}  # filled from initialize

LAYOUT = (
    "How the board renders (follow this and it looks like you expect): a 1000-wide board, origin top-left, growing "
    "downward as needed; nothing renders outside the given @X,Y WxH. Kinds: `rect`/`ellipse`/`diamond` (label centred), "
    "`note` (a sticky note: text top-left, for definitions and explanations; yellow unless fill=), `frame` (a titled "
    "section: the title is drawn above its top edge; it holds whatever lies inside it), text `#id \"…\" @X,Y WxH` "
    "(wraps to W). Text never overflows: it is wrapped and shrunk to fit its box (labels from 20px, notes 16px, "
    "edge labels 14px; [size=N] fixes it), so if a box is too small the text just gets tiny. Room for a label: rect/note "
    "the whole box minus ~10px; ellipse only ~71% of width and height; diamond only HALF the width and height, so "
    "diamonds and circles need short labels or big shapes. Rough sizes at 14-16px: ~7-8px per character, ~20px per "
    "line (a 240px-wide note fits ~30 chars a line; 4 lines need ~100px). Edges are straight lines from border to "
    "border, centre to centre, with the label at the middle; they cross anything in between, so keep connected shapes "
    "close and in line, and nothing between them. Leave >= 20px between elements."
)

SESSION = {"type": "string", "description": "session name; omit to use the call being recorded (or the newest)"}
TOOLS = [
    {"name": "live_status",
     "description": "Where things stand: the current session (recording / ended / interrupted), other recent sessions, "
                    "whether the user paused you or made the whiteboard read-only, and what to do next. Start here.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "live_stream",
     "description": "What happened on the call since you last looked: messages from the user to you (act on these first), "
                    "board changes on the shared screen (Δ lines; KEY = whole new screen) and speech (`SAY them` = other "
                    "participants, `SAY me` = the user). Resumes automatically where you left off, also after a restart. "
                    "Waits up to `wait` s for something new; if no call is running yet, waits for one to start. Call it "
                    "again and again to follow the call; the reply's `instructions` say when to stop.",
     "inputSchema": {"type": "object", "properties": {
         "session": SESSION,
         "since": {"type": "number", "description": "seconds into the session to read from (default: where you left off; 0 = replay all)"},
         "wait": {"type": "number", "description": "seconds to wait for new events (0-55, default 25)"},
         "max_chars": {"type": "number", "description": "size budget; beyond it you get a digest (default 6000)"}}}},
    {"name": "live_screen", "description": "What is on the shared screen right now, as a board (text, shapes, tables, code, with positions).",
     "inputSchema": {"type": "object", "properties": {"session": SESSION}}},
    {"name": "whiteboard_read",
     "description": "The shared whiteboard in board syntax; each element is tagged `# by human` or `# by agent`, then the "
                    "layout problems a reader would see. Read it before editing.",
     "inputSchema": {"type": "object", "properties": {"session": SESSION}}},
    {"name": "whiteboard_view",
     "description": "LOOK at the whiteboard: a picture of it exactly as the user sees it (including their freehand drawing), "
                    "plus the layout problems (text squeezed or not fitting, overlaps, edges running through shapes or "
                    "with labels longer than the arrow), each with the size that would fix it. Use it after a batch of "
                    "edits and fix what looks wrong.",
     "inputSchema": {"type": "object", "properties": {"session": SESSION}}},
    {"name": "whiteboard_edit",
     "description": "Edit the whiteboard the user sees and edits too. Each op is {\"op\":\"upsert\",\"line\":STATEMENT} "
                    "(adds, or replaces the element with that #id) or {\"op\":\"delete\",\"id\":ID}. Statements are board syntax, "
                    "one per op, every element with an #id: `rect #api \"API Gateway\" @400,200 200x80 [fill=blue]`, "
                    "`ellipse #db \"Postgres\" @700,200 180x90`, `diamond #ok \"Valid?\" @...`, `#note1 \"free text\" @x,y WxH`, "
                    "edges `#api -> #db : \"SQL\"` (also <-, <->, --; both ends must exist). Board 1000x700, origin top-left. "
                    "Styles: fill=/stroke= gray red pink violet blue cyan teal green yellow orange, dashed, size=N. Also "
                    "`note #id \"text\" @…` and `frame #id \"Section title\" @…`. " + LAYOUT + " Ops on elements "
                    "the user changed after your last whiteboard_read are refused: read again, then build around their change. "
                    "The reply lists layout problems with what you just edited: fix them.",
     "inputSchema": {"type": "object", "required": ["ops"], "properties": {
         "session": SESSION,
         "ops": {"type": "array", "items": {"type": "object", "properties": {
             "op": {"type": "string", "enum": ["upsert", "delete"]}, "line": {"type": "string"}, "id": {"type": "string"}},
             "required": ["op"]}}}}},
    {"name": "agent_note",
     "description": "Post a short note to the user's session view (what you changed and why, a question for them), or "
                    "kind=summary for your end-of-call summary. Keep notes rare and useful.",
     "inputSchema": {"type": "object", "required": ["text"], "properties": {
         "session": SESSION, "text": {"type": "string"},
         "kind": {"type": "string", "enum": ["note", "question", "summary"]}}}},
]


# ---------------------------------------------------------------- session files

def read_json(p: Path, default):
    try:
        return json.loads(p.read_text())
    except (OSError, json.JSONDecodeError):
        return default


def write_json(p: Path, data):
    tmp = p.with_name(f".{p.name}.{os.getpid()}.tmp")
    tmp.write_text(json.dumps(data, indent=1))
    tmp.replace(p)


def sessions() -> list[Path]:
    if not LIVE.exists():
        return []
    return sorted((p for p in LIVE.iterdir() if (p / "session.json").exists()),
                  key=lambda p: read_json(p / "session.json", {}).get("start_epoch", 0))


def pid_alive(pid) -> bool:
    try:
        os.kill(int(pid), 0)
        return True
    except (OSError, TypeError, ValueError):
        return False


def status(p: Path) -> str:
    i = read_json(p / "session.json", {})
    if i.get("ended") is not None:
        return "ended"
    if "pid" in i:
        return "recording" if pid_alive(i["pid"]) else "interrupted"
    f = p / "frames.jsonl"  # older sessions: no pid, judge by activity
    return "recording" if f.exists() and time.time() - f.stat().st_mtime < 30 else "interrupted"


def duration(p: Path) -> float:
    i = read_json(p / "session.json", {})
    if i.get("ended") is not None:
        return float(i["ended"])
    return max(0.0, time.time() - i.get("start_epoch", time.time()))


def title(p: Path) -> str:
    i = read_json(p / "session.json", {})
    meta = read_json(p / "meta.json", {})
    t = i.get("target", {})
    return meta.get("title") or i.get("title") or t.get("app") or p.name


def current() -> Path | None:
    s = sessions()
    rec = [p for p in s if status(p) == "recording"]
    return (rec or s or [None])[-1]


def resolve(name: str | None) -> Path:
    if name:
        p = LIVE / name
        if "/" in name or name.startswith(".") or not (p / "session.json").exists():
            raise ValueError(f"no session {name!r} (see live_status)")
        return p
    p = current()
    if p is None:
        raise ValueError("no sessions yet: the user starts one from the replicator viewer (New session)")
    return p


def events(p: Path) -> list[tuple[float, str]]:
    try:
        text = (p / "events.log").read_text()
    except OSError:
        return []
    out = []
    for e in re.split(r"\n(?=@\d)", text):
        if e.strip():
            m = STAMP.match(e)
            out.append((int(m.group(1)) * 60 + float(m.group(2)) if m else 0.0, e.strip()))
    return out


def agent_state(p: Path) -> dict:
    return read_json(p / "agent.json", {})


def touch(p: Path, tool: str, **changes):
    """Presence: the viewer shows who is connected and when they were last seen."""
    s = agent_state(p)
    s.update(changes, client=CLIENT.get("name", "agent"), last_seen=time.time(), last_tool=tool)
    try:
        write_json(p / "agent.json", s)
    except OSError:
        pass


def control(p: Path) -> dict:
    return read_json(p / "control.json", {})


def stamp(t: float) -> str:
    return f"@{int(t // 60):02d}:{int(t % 60):02d}"


# ---------------------------------------------------------------- tools

def t_live_status(_):
    s = sessions()
    if not s:
        return json.dumps({"current": None, "instructions": "No call yet. Call live_stream: it waits for one to start."})
    cur = current()
    rows = []
    for p in s[-8:]:
        a = agent_state(p)
        rows.append({"session": p.name, "title": title(p), "status": status(p), "duration_s": round(duration(p)),
                     "your_cursor_s": a.get("cursor"), "current": p == cur})
    c = control(cur)
    st = status(cur)
    if st == "recording":
        todo = "Follow it: call live_stream (it resumes where you left off)."
    else:
        todo = ("The last call has ended. If you haven't summarised it, do (agent_note kind=summary). "
                "To wait for the next call, call live_stream.")
    if c.get("paused"):
        todo = "The user paused you: don't edit anything. Call live_stream to wait; it tells you when you're resumed."
    return json.dumps({"current": cur.name, "status": st, "paused": bool(c.get("paused")),
                       "whiteboard_read_only": bool(c.get("read_only")), "sessions": rows, "instructions": todo}, indent=1)


def _digest(evs: list[tuple[float, str]], p: Path, budget: int) -> str:
    """Too much to replay: everything said, how much the screen changed, and the screen now."""
    said = [e for _, e in evs if " SAY " in e.split("\n", 1)[0]]
    board = [e for _, e in evs if " SAY " not in e.split("\n", 1)[0]]
    parts = [f"(catch-up digest: {len(evs)} events; {len(board)} screen updates condensed)", ""]
    parts += said[-200:]
    screen = (p / "state.board").read_text() if (p / "state.board").exists() else ""
    room = max(500, budget - sum(len(x) + 1 for x in parts))
    parts += ["", "screen now:", screen[:room] + ("\n… (more: live_screen)" if len(screen) > room else "")]
    return "\n".join(parts)


def t_live_stream(a):
    wait = max(0.0, min(float(a.get("wait", 25)), 55.0))
    budget = int(a.get("max_chars", 6000))
    deadline = time.time() + wait
    name = a.get("session")
    # no call yet: wait for one
    while not name and current() is None:
        if time.time() >= deadline:
            return json.dumps({"session": None, "status": "waiting",
                               "instructions": "No call has started yet. Call live_stream again to keep waiting."})
        time.sleep(1)
    p = resolve(name)
    st = agent_state(p)
    since = a.get("since", st.get("cursor"))
    delivered = set(st.get("delivered", []))
    while True:
        c = control(p)
        inbox = [m for m in c.get("inbox", []) if m.get("id") not in delivered]
        evs = [(t, e) for t, e in events(p) if since is None or t > since]
        s = status(p)
        if evs or inbox or s != "recording" or time.time() >= deadline:
            break
        time.sleep(0.5)
    nxt = max([t for t, _ in evs], default=since if since is not None else 0.0)
    shown = [f'{stamp(m.get("t", 0))} USER (to you) {json.dumps(m["text"])}' for m in inbox]
    body = "\n\n".join(e if " KEY" not in e.split("\n", 1)[0] else
                       e.split("\n", 1)[0] + "\n(new screen: whole snapshot omitted, see live_screen)" for _, e in evs)
    if len(body) > budget:
        body = _digest(evs, p, budget)
    head = {"session": p.name, "title": title(p), "status": s, "next_since": nxt, "events": len(evs),
            "paused": bool(c.get("paused")), "whiteboard_read_only": bool(c.get("read_only"))}
    newer = current()
    if newer is not None and newer != p and status(newer) == "recording":
        head["newer_session"] = newer.name
    if inbox:
        instr = "The user wrote to you (USER lines): do what they ask first."
    elif c.get("paused"):
        instr = "Paused by the user: don't edit. Keep calling live_stream; it says when you're resumed."
    elif s == "recording":
        instr = "Update the whiteboard if something relevant came up, then call live_stream again."
    elif s == "interrupted":
        instr = "The capture stopped unexpectedly (crash, sleep). Wait: call live_stream again; a new call is picked up."
    else:
        instr = ("The call has ended. Tidy the whiteboard, post your summary (agent_note kind=summary), then stop "
                 "following it. If the user starts another call, live_stream (without `session`) picks it up.")
    if "newer_session" in head:
        instr = f"A newer call is recording: {head['newer_session']}. Omit `session` to follow it."
    head["instructions"] = instr
    touch(p, "live_stream", cursor=nxt, delivered=sorted(delivered | {m["id"] for m in inbox}))
    text = "\n\n".join(x for x in ["\n\n".join(shown), body] if x)
    return json.dumps(head) + "\n\n" + (text or "(nothing new)")


def t_live_screen(a):
    p = resolve(a.get("session"))
    touch(p, "live_screen")
    try:
        return (p / "state.board").read_text()
    except OSError:
        return "(no board yet: the session has no processed frame)"


def http(method: str, path: str, body: dict | None = None) -> dict:
    req = urllib.request.Request(VIEWER + path, method=method, data=json.dumps(body).encode() if body else None,
                                 headers={"Content-Type": "application/json"})
    try:
        with urllib.request.urlopen(req, timeout=10) as r:
            return json.loads(r.read())
    except urllib.error.HTTPError as e:
        return json.loads(e.read() or b"{}") | {"status": e.code}
    except urllib.error.URLError as e:
        raise ValueError(f"the replicator viewer isn't running at {VIEWER} ({e.reason}); ask the user to open it")


def issue_lines(d: dict, ids: set | None = None, limit: int = 25) -> list[str]:
    iss = d.get("issues", [])
    if ids is not None:
        iss = [i for i in iss if i.get("id") in ids or any(f"#{x}" in i["message"].split(":")[0] for x in ids)]
    if not iss:
        return []
    out = [f"layout problems ({len(iss)}):"] + [f"- {i['message']}" for i in iss[:limit]]
    if len(iss) > limit:
        out.append(f"- … {len(iss) - limit} more (whiteboard_view)")
    return out


def t_whiteboard_read(a):
    p = resolve(a.get("session"))
    d = http("GET", f"/live/{p.name}/whiteboard")
    touch(p, "whiteboard_read", read_version=d.get("version", 0))
    lines = [f"# whiteboard of {p.name}, version {d.get('version', 0)}"
             + (" (read-only: the user locked it)" if control(p).get("read_only") else ""), "board 1000x700", ""]
    nodes = [i for i in d.get("items", []) if i["kind"] == "node"]
    edges = [i for i in d.get("items", []) if i["kind"] == "edge"]
    lines += [f"{i['line']}  # by {i['author']}" for i in nodes]
    if edges:
        lines += [""] + [f"{i['line']}  # by {i['author']}" for i in edges]
    if not d.get("items"):
        lines.append("# (empty)")
    probs = issue_lines(d)
    return "\n".join(lines + ([""] + probs if probs else []))


def t_whiteboard_view(a):
    p = resolve(a.get("session"))
    d = http("GET", f"/live/{p.name}/whiteboard")
    touch(p, "whiteboard_view", read_version=d.get("version", 0))
    probs = issue_lines(d, limit=60)
    text = [f"whiteboard of {p.name}, version {d.get('version', 0)}, {len(d.get('items', []))} elements"]
    img, meta = p / "whiteboard.png", read_json(p / "whiteboard.png.json", {})
    content = []
    if img.exists():
        import base64
        content.append({"type": "image", "data": base64.b64encode(img.read_bytes()).decode(), "mimeType": "image/png"})
        if meta.get("version", 0) < d.get("version", 0):
            text.append(f"(the picture is of version {meta.get('version')}: the viewer hasn't redrawn your latest edits yet; "
                        "look again in a few seconds)")
    else:
        text.append("(no picture yet: it comes from the user's viewer; ask them to open this session there)")
    text += probs or ["no layout problems found"]
    return content + [{"type": "text", "text": "\n".join(text)}]


def t_whiteboard_edit(a):
    p = resolve(a.get("session"))
    ops = a.get("ops")
    if not isinstance(ops, list) or not ops:
        raise ValueError("ops: a non-empty list")
    c = control(p)
    if c.get("paused"):
        raise ValueError("paused by the user: no edits until they resume you (live_stream tells you)")
    if c.get("read_only"):
        raise ValueError("the user made the whiteboard read-only: suggest changes with agent_note instead")
    st = agent_state(p)
    r = http("POST", f"/live/{p.name}/whiteboard",
             {"author": "agent", "ops": ops, "guard_version": st.get("read_version", 0)})
    if "error" in r:
        raise ValueError(r["error"])
    touch(p, "whiteboard_edit")
    msg = f"applied {r.get('applied', 0)} of {len(ops)}, whiteboard version {r.get('version')}"
    if r.get("errors"):
        msg += "\nerrors:\n" + "\n".join(f"- {e}" for e in r["errors"])
    ids = set()
    for o in ops:
        m_ = re.match(r"^(?:[a-z]+ )?#([\w-]+)", str(o.get("line", ""))) if o.get("op") == "upsert" else None
        if m_:
            ids.add(m_.group(1))
    probs = issue_lines(http("GET", f"/live/{p.name}/whiteboard"), ids)
    return msg + ("\n" + "\n".join(probs) if probs else "\nlayout: no problems with these elements")


def t_agent_note(a):
    p = resolve(a.get("session"))
    text = str(a.get("text", "")).strip()
    if not text:
        raise ValueError("text: what to tell the user")
    kind = a.get("kind") if a.get("kind") in ("note", "question", "summary") else "note"
    rec = {"t": round(duration(p), 1), "epoch": time.time(), "kind": kind, "text": text[:4000],
           "client": CLIENT.get("name", "agent")}
    with (p / "agent-notes.jsonl").open("a") as f:
        f.write(json.dumps(rec) + "\n")
    touch(p, "agent_note")
    return f"posted to the user's session view ({kind})"


HANDLERS = {"live_status": t_live_status, "live_stream": t_live_stream, "live_screen": t_live_screen,
            "whiteboard_read": t_whiteboard_read, "whiteboard_view": t_whiteboard_view, "whiteboard_edit": t_whiteboard_edit, "agent_note": t_agent_note,
            "live_sessions": t_live_status}  # old name


# ---------------------------------------------------------------- MCP over stdio

def handle(msg: dict) -> dict | None:
    method, mid = msg.get("method"), msg.get("id")
    if mid is None:
        return None  # a notification (e.g. notifications/initialized)
    if method == "initialize":
        params = msg.get("params") or {}
        ci = params.get("clientInfo") or {}
        CLIENT["name"] = (ci.get("title") or ci.get("name") or "agent")[:60]
        result = {"protocolVersion": params.get("protocolVersion", "2025-06-18"), "capabilities": {"tools": {}},
                  "serverInfo": {"name": "replicator", "version": "0.2.0"},
                  "instructions": "Take part in the user's live call: live_status, then follow it with live_stream "
                                  "and build on the shared whiteboard. Resuming after a drop is automatic."}
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": TOOLS}
    elif method == "tools/call":
        params = msg.get("params") or {}
        fn = HANDLERS.get(params.get("name"))
        if not fn:
            return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32602, "message": f"unknown tool {params.get('name')}"}}
        try:
            out = fn(params.get("arguments") or {})
            result = {"content": out if isinstance(out, list) else [{"type": "text", "text": out}]}
        except Exception as e:  # tool errors go back to the agent, not the protocol
            result = {"content": [{"type": "text", "text": f"error: {e}"}], "isError": True}
    else:
        return {"jsonrpc": "2.0", "id": mid, "error": {"code": -32601, "message": f"method not found: {method}"}}
    return {"jsonrpc": "2.0", "id": mid, "result": result}


def main():
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            msg = json.loads(line)
        except json.JSONDecodeError:
            reply = {"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "parse error"}}
        else:
            reply = handle(msg)
        if reply is not None:
            sys.stdout.write(json.dumps(reply) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
