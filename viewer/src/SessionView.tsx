// A session's workspace: the call (screen + activity), the replica and the
// shared whiteboard as resizable panes the user can show/hide; recording and
// agent controls in the header.

import { exportToBlob, convertToExcalidrawElements } from "@excalidraw/excalidraw";
import { Fragment, useEffect, useMemo, useRef, useState } from "react";
import {
  agentState, ago, api, clock, type Event, type LiveData, type SessionInfo, useLiveData, useStored,
} from "./api";
import { parse } from "./board/parse";
import { toSkeletons } from "./board/toExcalidraw";
import { Replica } from "./Replica";
import { Whiteboard } from "./Whiteboard";

type PaneId = "screen" | "activity" | "replica" | "whiteboard";
const PANES: { id: PaneId; label: string; key: string }[] = [
  { id: "screen", label: "Screen", key: "1" }, { id: "activity", label: "Activity", key: "2" },
  { id: "replica", label: "Replica", key: "3" }, { id: "whiteboard", label: "Whiteboard", key: "4" },
];
interface Layout { show: Record<PaneId, boolean>; widths: Record<string, number>; split: number; sketchy: boolean }
const LAYOUT: Layout = {
  show: { screen: true, activity: true, replica: true, whiteboard: true },
  widths: { call: 1.1, replica: 1.6, whiteboard: 2.2 }, split: 0.38, sketchy: true,
};

export function SessionView({ session, onDeleted }: { session: SessionInfo; onDeleted: () => void }) {
  const live = useLiveData(session.name);
  const [layout, setLayout] = useStored<Layout>("replicator.layout", LAYOUT);
  const [frameIdx, setFrameIdx] = useState<number | null>(null);  // null = follow live
  const frame = live.frames[frameIdx ?? live.frames.length - 1];
  const [boardText, setBoardText] = useState("");
  const [refit, setRefit] = useState(0);
  useEffect(() => {
    if (!frame) return;
    let ok = true;
    frame.board().then((b) => {
      if (!ok) return;
      setBoardText(b);
      if (frame.action.includes("KEY") || frameIdx !== null) setRefit((n) => n + 1);
    });
    return () => { ok = false; };
  }, [frame]); // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { setFrameIdx(null); setRefit((n) => n + 1); }, [session.name]);

  const toggle = (id: PaneId) => setLayout((l) => {
    const show = { ...l.show, [id]: !l.show[id] };
    return Object.values(show).some(Boolean) ? { ...l, show } : l;  // keep at least one pane
  });
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input, textarea, [contenteditable], .excalidraw")) return;
      const p = PANES.find((x) => x.key === e.key);
      if (p && !e.metaKey && !e.ctrlKey) toggle(p.id);
    };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }); // eslint-disable-line react-hooks/exhaustive-deps

  const columns = [
    ...(layout.show.screen || layout.show.activity ? ["call"] : []),
    ...(layout.show.replica ? ["replica"] : []),
    ...(layout.show.whiteboard ? ["whiteboard"] : []),
  ];
  const row = useRef<HTMLDivElement>(null);
  const drag = (i: number) => (e: React.PointerEvent) => {
    const a = columns[i], b = columns[i + 1];
    const total = row.current!.getBoundingClientRect().width;
    const sum = columns.reduce((s, c) => s + layout.widths[c], 0);
    const pair = layout.widths[a] + layout.widths[b];
    const x0 = e.clientX, wa = layout.widths[a];
    const move = (ev: PointerEvent) => {
      const d = ((ev.clientX - x0) / total) * sum;
      const na = Math.min(pair - 0.25, Math.max(0.25, wa + d));
      setLayout((l) => ({ ...l, widths: { ...l.widths, [a]: na, [b]: pair - na } }));
    };
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); document.body.classList.remove("dragging"); };
    document.body.classList.add("dragging");
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  };
  const vdrag = (e: React.PointerEvent) => {
    const col = (e.currentTarget.parentElement as HTMLElement).getBoundingClientRect();
    const move = (ev: PointerEvent) =>
      setLayout((l) => ({ ...l, split: Math.min(0.85, Math.max(0.12, (ev.clientY - col.top) / col.height)) }));
    const up = () => { removeEventListener("pointermove", move); removeEventListener("pointerup", up); document.body.classList.remove("dragging"); };
    document.body.classList.add("dragging");
    addEventListener("pointermove", move);
    addEventListener("pointerup", up);
  };

  return (
    <div className="session">
      <SessionHeader session={session} live={live} layout={layout} toggle={toggle}
        setSketchy={(v) => setLayout((l) => ({ ...l, sketchy: v }))} onDeleted={onDeleted} />
      <div className="panes" ref={row}>
        {columns.map((c, i) => (
          <Fragment key={c}>
            {i > 0 && <div className="splitter" onPointerDown={drag(i - 1)} />}
            <div className="col" style={{ flex: layout.widths[c] }}>
              {c === "call" && (
                <>
                  {layout.show.screen && (
                    <div className="pane" style={{ flex: layout.show.activity ? layout.split : 1 }}>
                      <PaneHead title="Screen" hint={frame ? `${clock(frame.t)}${frameIdx === null && session.status === "recording" ? " · live" : ""}` : ""} />
                      <ScreenPane live={live} frameIdx={frameIdx} setFrameIdx={setFrameIdx} recording={session.status === "recording"} />
                    </div>
                  )}
                  {layout.show.screen && layout.show.activity && <div className="vsplitter" onPointerDown={vdrag} />}
                  {layout.show.activity && (
                    <div className="pane" style={{ flex: layout.show.screen ? 1 - layout.split : 1 }}>
                      <Activity session={session} live={live} upTo={frameIdx === null ? undefined : frame?.t} />
                    </div>
                  )}
                </>
              )}
              {c === "replica" && (
                <div className="pane">
                  <PaneHead title="Replica" hint="what replicator reads on screen" />
                  <div className="pane-body">
                    {boardText ? <Replica key={session.name} text={boardText} sketchy={layout.sketchy} refit={refit} />
                      : <Empty text={session.status === "recording" ? "Waiting for the first screen…" : "No screen captured."} />}
                  </div>
                </div>
              )}
              {c === "whiteboard" && (
                <div className="pane">
                  <PaneHead title="Whiteboard" hint="you + agent · drag, draw, type" />
                  <div className="pane-body"><Whiteboard key={session.name} session={session.name} sketchy={layout.sketchy} /></div>
                </div>
              )}
            </div>
          </Fragment>
        ))}
      </div>
    </div>
  );
}

const PaneHead = ({ title, hint, children }: { title: string; hint?: string; children?: React.ReactNode }) => (
  <div className="pane-head"><strong>{title}</strong>{hint && <span className="muted">{hint}</span>}<span className="grow" />{children}</div>
);
const Empty = ({ text }: { text: string }) => <div className="empty-state">{text}</div>;

// ------------------------------------------------------------------ header

function SessionHeader({ session, live, layout, toggle, setSketchy, onDeleted }: {
  session: SessionInfo; live: LiveData; layout: Layout; toggle: (id: PaneId) => void;
  setSketchy: (v: boolean) => void; onDeleted: () => void;
}) {
  const [title, setTitle] = useState(session.title);
  useEffect(() => setTitle(session.title), [session.name, session.title]);
  const [, tick] = useState(0);
  useEffect(() => { const id = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(id); }, []);
  const recording = session.status === "recording";
  const elapsed = recording ? Date.now() / 1000 - session.start : session.duration;
  const [menu, setMenu] = useState<"" | "agent" | "export" | "view">("");
  const [stopping, setStopping] = useState(false);
  useEffect(() => setStopping(false), [session.status]);

  const save = () => {
    if (title.trim() && title !== session.title) api(`/api/sessions/${session.name}`, { method: "PATCH", json: { title } }).catch(() => {});
  };
  const stop = () => {
    setStopping(true);
    api(`/api/sessions/${session.name}/stop`, { method: "POST" }).catch(() => setStopping(false));
  };
  const remove = async () => {
    if (!confirm(`Delete “${session.title}”? Its recording, transcript and whiteboard are removed.`)) return;
    await api(`/api/sessions/${session.name}`, { method: "DELETE" }).catch((e) => alert(e.message));
    onDeleted();
  };

  return (
    <header className="session-head">
      <input className="title-input" value={title} onChange={(e) => setTitle(e.target.value)} onBlur={save}
        onKeyDown={(e) => e.key === "Enter" && (e.target as HTMLInputElement).blur()} aria-label="Session title" />
      <StatusPill status={session.status} elapsed={elapsed} />
      {recording && <button className="btn danger" onClick={stop} disabled={stopping}>{stopping ? "Stopping…" : "■ Stop"}</button>}
      <span className="muted small ellipsis">
        {session.target.kind === "display" ? "Entire screen" : `${session.target.app ?? ""} ${session.target.title ? "— " + session.target.title : ""}`}
      </span>
      <span className="grow" />
      <AgentChip session={session} open={menu === "agent"} setOpen={(o) => setMenu(o ? "agent" : "")} />
      <div className="seg" role="group" aria-label="Panes">
        {PANES.map((p) => (
          <button key={p.id} className={layout.show[p.id] ? "on" : ""} onClick={() => toggle(p.id)} title={`${p.label} (${p.key})`}>{p.label}</button>
        ))}
      </div>
      <div className="menu-wrap">
        <button className="btn" onClick={() => setMenu(menu === "export" ? "" : "export")}>Export ▾</button>
        {menu === "export" && <ExportMenu session={session} live={live} sketchy={layout.sketchy} close={() => setMenu("")} />}
      </div>
      <div className="menu-wrap">
        <button className="icon-btn" onClick={() => setMenu(menu === "view" ? "" : "view")} aria-label="More">⋯</button>
        {menu === "view" && (
          <div className="menu" onMouseLeave={() => setMenu("")}>
            <label className="menu-item"><input type="checkbox" checked={layout.sketchy} onChange={(e) => setSketchy(e.target.checked)} /> Hand-drawn style</label>
            <button className="menu-item" onClick={() => { localStorage.removeItem("replicator.layout"); location.reload(); }}>Reset layout</button>
            {!recording && <button className="menu-item danger" onClick={remove}>Delete session…</button>}
          </div>
        )}
      </div>
    </header>
  );
}

function StatusPill({ status, elapsed }: { status: SessionInfo["status"]; elapsed: number }) {
  if (status === "recording") return <span className="pill rec"><span className="dot" /> REC {clock(elapsed)}</span>;
  if (status === "interrupted") return <span className="pill warn" title="The capture stopped unexpectedly (crash, sleep, viewer restart)">Interrupted · {clock(elapsed)}</span>;
  if (status === "starting") return <span className="pill">Starting…</span>;
  return <span className="pill">Ended · {clock(elapsed)}</span>;
}

// ------------------------------------------------------------------ agent

const CONNECT_PROMPT = "/live-whiteboard";
const RESUME_PROMPT = "Resume following my live call with the replicator tools (live_stream picks up where you left off) and keep the whiteboard up to date.";

function AgentChip({ session, open, setOpen }: { session: SessionInfo; open: boolean; setOpen: (o: boolean) => void }) {
  const st = agentState(session.agent);
  const c = session.control;
  const label = c.paused ? "Agent paused" : st === "connected" ? `${session.agent.client ?? "Agent"} connected`
    : st === "dropped" ? "Agent disconnected" : "Connect an agent";
  const [msg, setMsg] = useState("");
  const [copied, setCopied] = useState("");
  const control = (json: object) => api(`/api/sessions/${session.name}/control`, { method: "POST", json });
  const copy = (s: string) => navigator.clipboard.writeText(s).then(() => { setCopied(s); setTimeout(() => setCopied(""), 1500); });
  return (
    <div className="menu-wrap">
      <button className={`chip agent-${c.paused ? "paused" : st}`} onClick={() => setOpen(!open)}>
        <span className="dot" /> {label}
      </button>
      {open && (
        <div className="menu agent-panel">
          {st === "connected" && (
            <p><strong>{session.agent.client ?? "An agent"}</strong> {session.status === "recording" ? "is following this call" : "followed this call"} (last seen {ago(session.agent.last_seen)}
              {session.agent.cursor != null ? `, read up to ${clock(session.agent.cursor)}` : ""}).</p>
          )}
          {st === "dropped" && (
            <>
              <p><strong>{session.agent.client ?? "The agent"}</strong> stopped following {ago(session.agent.last_seen)}
                {session.agent.cursor != null ? ` (it had read up to ${clock(session.agent.cursor)})` : ""}. Nothing is lost:
                when it comes back it gets a catch-up of what it missed.</p>
              <p className="muted small">In the same Copilot chat, send:</p>
              <div className="copy-row"><code>{RESUME_PROMPT}</code><button className="btn" onClick={() => copy(RESUME_PROMPT)}>{copied === RESUME_PROMPT ? "Copied" : "Copy"}</button></div>
            </>
          )}
          {st === "none" && (
            <>
              <p>Let an AI agent follow this call and build on the whiteboard with you.</p>
              <ol className="steps">
                <li>Open <strong>Copilot Chat</strong> in VS Code, <strong>Agent</strong> mode (the <code>replicator</code> tools are set up in this repo).</li>
                <li>Send <code>{CONNECT_PROMPT}</code> <button className="btn small" onClick={() => copy(CONNECT_PROMPT)}>{copied === CONNECT_PROMPT ? "Copied" : "Copy"}</button>
                  {" "}or just “connect to the live stream of the screen capture”.</li>
              </ol>
              <p className="muted small">Any MCP client works (Claude Code: <code>claude mcp add replicator -- python3 pipeline/replicator/mcp_server.py</code>).
                It joins whichever call is recording, and picks up the next one by itself.</p>
            </>
          )}
          <hr />
          <label className="menu-item"><input type="checkbox" checked={c.paused} onChange={(e) => control({ paused: e.target.checked })} /> Pause the agent</label>
          <label className="menu-item"><input type="checkbox" checked={c.read_only} onChange={(e) => control({ read_only: e.target.checked })} /> Whiteboard is read-only for the agent</label>
          <form className="row" onSubmit={(e) => { e.preventDefault(); if (msg.trim()) control({ message: msg }).then(() => setMsg("")); }}>
            <input className="grow" placeholder="Tell the agent… (e.g. focus on the data model)" value={msg} onChange={(e) => setMsg(e.target.value)} />
            <button className="btn" disabled={!msg.trim()}>Send</button>
          </form>
          <p className="muted small">Messages reach the agent on its next look at the call{st !== "connected" ? ", once it connects" : ""}.</p>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ screen

function ScreenPane({ live, frameIdx, setFrameIdx, recording }: {
  live: LiveData; frameIdx: number | null; setFrameIdx: (i: number | null) => void; recording: boolean;
}) {
  const n = live.frames.length;
  const i = frameIdx ?? n - 1;
  const frame = live.frames[i];
  return (
    <div className="pane-body screen">
      {frame ? <img src={frame.image} alt="captured screen" /> : <Empty text={recording ? "Waiting for the first screen…" : "No screen captured."} />}
      {n > 1 && (
        <div className="scrub">
          <input type="range" min={0} max={n - 1} value={i} aria-label="Timeline"
            onChange={(e) => { const v = Number(e.target.value); setFrameIdx(v >= n - 1 ? null : v); }} />
          <button className={"btn small" + (frameIdx === null ? " on" : "")} onClick={() => setFrameIdx(null)}>
            {recording ? "● Live" : "Latest"}
          </button>
        </div>
      )}
    </div>
  );
}

// ------------------------------------------------------------------ activity

type Filter = "all" | "speech" | "screen" | "agent";
interface Item { runs?: number; until?: number; t: number; kind: "say-them" | "say-me" | "screen" | "key" | "note" | "summary" | "question" | "message"; text: string; body?: string; who?: string }

function items(live: LiveData): Item[] {
  const out: Item[] = [];
  for (const e of live.events as Event[]) {
    const say = e.head.match(/^@\S+ SAY (\w+) "(.*)"$/);
    if (say) out.push({ t: e.t, kind: say[1] === "me" ? "say-me" : "say-them", text: say[2].replace(/\\"/g, '"').replace(/\\\\/g, "\\") });
    else if (/ KEY/.test(e.head)) out.push({ t: e.t, kind: "key", text: "New screen", body: `${e.body.split("\n").length} lines` });
    else out.push({ t: e.t, kind: "screen", text: e.body.split("\n").length + " change" + (e.body.split("\n").length > 1 ? "s" : ""), body: e.body });
  }
  for (const n of live.notes) out.push({ t: n.t, kind: n.kind === "summary" ? "summary" : n.kind === "question" ? "question" : "note", text: n.text, who: n.client });
  for (const m of live.messages) out.push({ t: m.t, kind: "message", text: m.text });
  out.sort((a, b) => a.t - b.t);
  // a ticking counter would bury the conversation: fold runs of screen changes into one row
  const folded: Item[] = [];
  for (const it of out) {
    const prev = folded[folded.length - 1];
    if (it.kind === "screen" && prev?.kind === "screen") {
      const n = (prev.runs ?? 1) + 1;
      Object.assign(prev, { runs: n, until: it.t, text: `${n} updates`, body: `${prev.body}\n\n@${clock(it.t)}\n${it.body}` });
    } else folded.push(it.kind === "screen" ? { ...it, body: `@${clock(it.t)}\n${it.body}` } : it);
  }
  return folded;
}

function Activity({ session, live, upTo }: { session: SessionInfo; live: LiveData; upTo?: number }) {
  const [filter, setFilter] = useState<Filter>("all");
  const [q, setQ] = useState("");
  const all = useMemo(() => items(live), [live]);
  const shown = all.filter((it) =>
    (upTo === undefined || it.t <= upTo + 0.5) &&
    (filter === "all" || (filter === "speech" ? it.kind.startsWith("say") : filter === "screen" ? it.kind === "screen" || it.kind === "key"
      : ["note", "summary", "question", "message"].includes(it.kind))) &&
    (!q || (it.text + " " + (it.body ?? "")).toLowerCase().includes(q.toLowerCase())));
  const box = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);  // stick to the bottom unless the user scrolled up
  useEffect(() => { if (pinned.current) box.current?.scrollTo({ top: box.current.scrollHeight }); }, [shown.length]);
  const [open, setOpen] = useState<Set<number>>(new Set());
  const counts = { speech: all.filter((i) => i.kind.startsWith("say")).length, agent: all.filter((i) => ["note", "summary", "question"].includes(i.kind)).length };
  return (
    <>
      <div className="pane-head">
        <strong>Activity</strong>
        <div className="seg small">
          {(["all", "speech", "screen", "agent"] as Filter[]).map((f) => (
            <button key={f} className={filter === f ? "on" : ""} onClick={() => setFilter(f)}>
              {f === "all" ? "All" : f === "speech" ? `Speech ${counts.speech || ""}` : f === "screen" ? "Screen" : `Agent ${counts.agent || ""}`}
            </button>
          ))}
        </div>
        <span className="grow" />
        <input className="search small" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
      </div>
      <div className="pane-body feed" ref={box}
        onScroll={(e) => { const el = e.currentTarget; pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40; }}>
        {!shown.length && <Empty text={all.length ? "Nothing matches." : session.status === "recording" ? "Listening… speech and screen changes appear here." : "No activity recorded."} />}
        {shown.map((it, k) => (
          <div key={k} className={`item ${it.kind}`}>
            <span className="time">{clock(it.t)}</span>
            {it.kind.startsWith("say") && <><span className="who">{it.kind === "say-me" ? "You" : "Them"}</span><span className="text">{it.text}</span></>}
            {(it.kind === "screen" || it.kind === "key") && (
              <button className="screen-change" onClick={() => setOpen((s) => { const n = new Set(s); n.has(k) ? n.delete(k) : n.add(k); return n; })}>
                <span className="who">Screen</span> {it.text}{it.until !== undefined ? ` (to ${clock(it.until)})` : ""} {it.kind === "screen" && <span className="muted">{open.has(k) ? "▾" : "▸"}</span>}
                {it.kind === "screen" && open.has(k) && <pre>{it.body}</pre>}
              </button>
            )}
            {["note", "summary", "question"].includes(it.kind) && (
              <><span className="who">{it.kind === "summary" ? "Summary" : it.kind === "question" ? "Agent asks" : "Agent"}</span><span className="text pre">{it.text}</span></>
            )}
            {it.kind === "message" && <><span className="who">You → agent</span><span className="text">{it.text}</span></>}
          </div>
        ))}
      </div>
    </>
  );
}

// ------------------------------------------------------------------ export

function download(name: string, data: Blob | string, type = "text/plain") {
  const url = URL.createObjectURL(typeof data === "string" ? new Blob([data], { type }) : data);
  const a = Object.assign(document.createElement("a"), { href: url, download: name });
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function ExportMenu({ session, live, sketchy, close }: { session: SessionInfo; live: LiveData; sketchy: boolean; close: () => void }) {
  const base = `/live/${session.name}`;
  const safe = session.title.replace(/[^\w.-]+/g, "-").replace(/^-|-$/g, "") || session.name;
  const transcript = () => {
    const lines = [`# ${session.title}`, "", `${new Date(session.start * 1000).toLocaleString()} · ${clock(session.duration)}`, ""];
    for (const it of items(live)) {
      if (it.kind.startsWith("say")) lines.push(`**${clock(it.t)} ${it.kind === "say-me" ? "You" : "Them"}:** ${it.text}  `);
      else if (it.kind === "summary") lines.push("", "## Agent summary", "", it.text, "");
      else if (it.kind === "note" || it.kind === "question") lines.push(`> ${clock(it.t)} agent: ${it.text}`, "");
    }
    download(`${safe}-transcript.md`, lines.join("\n"), "text/markdown");
  };
  const board = async (png: boolean) => {
    const d = await api<{ text: string }>(`${base}/whiteboard`);
    if (!png) return download(`${safe}-whiteboard.board`, d.text);
    const elements = convertToExcalidrawElements(toSkeletons(parse(d.text), { sketchy }).skeletons, { regenerateIds: false });
    const blob = await exportToBlob({ elements, files: null, appState: { exportBackground: true, viewBackgroundColor: "#ffffff" }, mimeType: "image/png" });
    download(`${safe}-whiteboard.png`, blob);
  };
  return (
    <div className="menu" onMouseLeave={close}>
      <button className="menu-item" onClick={() => { transcript(); close(); }}>Transcript (.md)</button>
      <button className="menu-item" onClick={() => { board(true); close(); }}>Whiteboard image (.png)</button>
      <button className="menu-item" onClick={() => { board(false); close(); }}>Whiteboard as board text</button>
      <a className="menu-item" href={`${base}/events.log`} download={`${safe}-events.log`}>Full event stream (.log)</a>
      {session.speakers?.includes("them") && <a className="menu-item" href={`${base}/them.wav`} download={`${safe}-call-audio.wav`}>Call audio (.wav)</a>}
      {session.speakers?.includes("me") && <a className="menu-item" href={`${base}/me.wav`} download={`${safe}-my-mic.wav`}>My microphone (.wav)</a>}
    </div>
  );
}
