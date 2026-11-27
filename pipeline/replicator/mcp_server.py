#!/usr/bin/env python3
"""MCP server: lets any agent (Copilot in VS Code, Claude Code, ...) follow a
live capture and work on its shared whiteboard. Standard library only;
speaks MCP over stdio (newline-delimited JSON-RPC).

    python3 pipeline/replicator/mcp_server.py      (see .vscode/mcp.json)

Tools
    live_sessions      capture sessions, newest last, with their status
    live_stream        events since a time: board changes + what was said;
                       waits up to `wait` s for new ones (follow a call by
                       calling it again with the returned `next_since`)
    live_screen        what is on screen now, in board syntax
    whiteboard_read    the shared whiteboard, with who made each element
    whiteboard_edit    add / change / delete whiteboard elements

Sessions are read from samples/live/ (written by capture/live.sh). The
whiteboard lives in the viewer's dev server (cd viewer && npm run dev), at
$REPLICATOR_VIEWER (default http://localhost:5173).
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

SESSION = {"type": "string", "description": "session name (default: the newest one)"}
TOOLS = [
    {"name": "live_sessions", "description": "List live capture sessions (newest last): name, recording or ended, duration, what is captured.",
     "inputSchema": {"type": "object", "properties": {}}},
    {"name": "live_stream",
     "description": "Events of a live session after `since` seconds: board changes on screen (KEY = full snapshot, Δ = changes) "
                    "and speech (`SAY them` = the call, `SAY me` = the user's mic), in time order. Waits up to `wait` seconds "
                    "for something new. To follow a call, call again with the returned next_since until `recording` is false.",
     "inputSchema": {"type": "object", "properties": {
         "session": SESSION,
         "since": {"type": "number", "description": "seconds into the session; omit for everything so far"},
         "wait": {"type": "number", "description": "seconds to wait for new events (0-60, default 20)"},
         "full_snapshots": {"type": "boolean", "description": "include KEY snapshots in full (default false: summarised)"}}}},
    {"name": "live_screen", "description": "What is on screen right now in the session, as a board (text, shapes, tables, code with positions).",
     "inputSchema": {"type": "object", "properties": {"session": SESSION}}},
    {"name": "whiteboard_read",
     "description": "The session's shared whiteboard in board syntax, each element tagged with who made it last (human or agent), and its version.",
     "inputSchema": {"type": "object", "properties": {"session": SESSION}}},
    {"name": "whiteboard_edit",
     "description": "Edit the shared whiteboard the human sees and edits too. Each op is {\"op\":\"upsert\",\"line\":STATEMENT} "
                    "(adds, or replaces the element with that #id) or {\"op\":\"delete\",\"id\":ID}. Statements are board syntax, "
                    "one per op, every element with an #id: `rect #api \"API Gateway\" @400,200 200x80 [fill=blue]`, "
                    "`ellipse #db \"Postgres\" @700,200 180x90`, `diamond #ok \"Valid?\" @...`, `#note1 \"free text\" @x,y WxH`, "
                    "edges `#api -> #db : \"SQL\"` (also <-, <->, --; ends must exist). Coordinates: a 1000x700 board, origin "
                    "top-left. Styles: fill=/stroke= gray red pink violet blue cyan teal green yellow orange, dashed. "
                    "Don't move or delete what the human made unless asked.",
     "inputSchema": {"type": "object", "required": ["ops"], "properties": {
         "session": SESSION,
         "ops": {"type": "array", "items": {"type": "object", "properties": {
             "op": {"type": "string", "enum": ["upsert", "delete"]}, "line": {"type": "string"}, "id": {"type": "string"}},
             "required": ["op"]}}}}},
]


# ---------------------------------------------------------------- sessions

def sessions() -> list[Path]:
    return sorted(p for p in LIVE.glob("*") if (p / "session.json").exists()) if LIVE.exists() else []


def session(name: str | None) -> Path:
    if name:
        p = LIVE / name
        if "/" in name or name.startswith(".") or not (p / "session.json").exists():
            raise ValueError(f"no session {name!r} (see live_sessions)")
        return p
    all_ = sessions()
    if not all_:
        raise ValueError("no live sessions yet: start one with capture/live.sh")
    return all_[-1]


def info(p: Path) -> dict:
    try:
        return json.loads((p / "session.json").read_text())
    except (OSError, json.JSONDecodeError):
        return {}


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


def summarise(e: str) -> str:
    head, _, body = e.partition("\n")
    if " KEY" in head and body:
        return f"{head}\n(full snapshot of the screen, {body.count(chr(10)) + 1} lines: see live_screen)"
    return e


# ---------------------------------------------------------------- tools

def t_live_sessions(_):
    rows = []
    for p in sessions():
        i = info(p)
        tgt = i.get("target", {})
        what = tgt.get("app") or tgt.get("kind", "?")
        if tgt.get("title"):
            what += f" — {tgt['title']}"
        ended = i.get("ended")
        status = f"ended after {ended:.0f}s" if ended else f"recording ({time.time() - i.get('start_epoch', time.time()):.0f}s so far)"
        rows.append(f"{p.name}: {status}; capturing {what}")
    return "\n".join(rows) or "no live sessions yet: start one with capture/live.sh"


def t_live_stream(a):
    p = session(a.get("session"))
    since = a.get("since")
    wait = max(0.0, min(float(a.get("wait", 20)), 60.0))
    deadline = time.time() + wait
    while True:
        evs = [(t, e) for t, e in events(p) if since is None or t > since]
        ended = info(p).get("ended")
        if evs or ended is not None or time.time() >= deadline:
            break
        time.sleep(0.5)
    shown = [e if a.get("full_snapshots") else summarise(e) for _, e in evs]
    nxt = max([t for t, _ in evs], default=since if since is not None else 0.0)
    head = json.dumps({"session": p.name, "recording": ended is None, "next_since": nxt, "events": len(evs)})
    return head + "\n\n" + ("\n\n".join(shown) if shown else "(nothing new)")


def t_live_screen(a):
    p = session(a.get("session"))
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
        raise ValueError(f"the viewer isn't reachable at {VIEWER} ({e.reason}): start it with `cd viewer && npm run dev`")


def t_whiteboard_read(a):
    p = session(a.get("session"))
    d = http("GET", f"/live/{p.name}/whiteboard")
    lines = [f"# whiteboard of {p.name}, version {d.get('version', 0)}", "board 1000x700", ""]
    nodes = [i for i in d.get("items", []) if i["kind"] == "node"]
    edges = [i for i in d.get("items", []) if i["kind"] == "edge"]
    lines += [f"{i['line']}  # by {i['author']}" for i in nodes]
    if edges:
        lines += [""] + [f"{i['line']}  # by {i['author']}" for i in edges]
    if not d.get("items"):
        lines.append("# (empty)")
    return "\n".join(lines)


def t_whiteboard_edit(a):
    p = session(a.get("session"))
    ops = a.get("ops")
    if not isinstance(ops, list) or not ops:
        raise ValueError("ops: a non-empty list")
    r = http("POST", f"/live/{p.name}/whiteboard", {"author": "agent", "ops": ops})
    if "error" in r:
        raise ValueError(r["error"])
    msg = f"applied {r.get('applied', 0)} of {len(ops)}, whiteboard version {r.get('version')}"
    return msg + ("\nerrors:\n" + "\n".join(f"- {e}" for e in r["errors"]) if r.get("errors") else "")


HANDLERS = {"live_sessions": t_live_sessions, "live_stream": t_live_stream, "live_screen": t_live_screen,
            "whiteboard_read": t_whiteboard_read, "whiteboard_edit": t_whiteboard_edit}


# ---------------------------------------------------------------- MCP over stdio

def handle(msg: dict) -> dict | None:
    method, mid = msg.get("method"), msg.get("id")
    if mid is None:
        return None  # a notification (e.g. notifications/initialized)
    if method == "initialize":
        version = (msg.get("params") or {}).get("protocolVersion", "2025-06-18")
        result = {"protocolVersion": version, "capabilities": {"tools": {}},
                  "serverInfo": {"name": "replicator", "version": "0.1.0"},
                  "instructions": "Follow a live call/screen (live_stream) and work on its shared whiteboard with the human."}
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
            result = {"content": [{"type": "text", "text": fn(params.get("arguments") or {})}]}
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
