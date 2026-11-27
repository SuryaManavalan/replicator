// The app shell: sessions in a sidebar, a home page that walks through setup
// (no terminal needed), a session workspace, and the developer test library.

import { useEffect, useState } from "react";
import "@excalidraw/excalidraw/index.css";
import { agentState, ago, api, clock, type Health, type SessionInfo, useHealth, useSessions } from "./api";
import { Library } from "./Library";
import { NewSession } from "./NewSession";
import { SessionView } from "./SessionView";

type Route = { page: "home" } | { page: "session"; name: string } | { page: "library" };

const readRoute = (): Route => {
  const h = location.hash.slice(1);
  if (h.startsWith("/s/")) return { page: "session", name: decodeURIComponent(h.slice(3)) };
  if (h === "/library") return { page: "library" };
  return { page: "home" };
};

export default function App() {
  const [route, setRouteState] = useState<Route>(readRoute);
  useEffect(() => {
    const on = () => setRouteState(readRoute());
    addEventListener("hashchange", on);
    return () => removeEventListener("hashchange", on);
  }, []);
  const go = (r: Route) => {
    location.hash = r.page === "session" ? `/s/${encodeURIComponent(r.name)}` : r.page === "library" ? "/library" : "/";
  };
  const [sessions, refresh] = useSessions();
  const [health, recheck] = useHealth();
  const [creating, setCreating] = useState(false);
  const [collapsed, setCollapsed] = useState(() => localStorage.getItem("replicator.sidebar") === "1");
  useEffect(() => localStorage.setItem("replicator.sidebar", collapsed ? "1" : "0"), [collapsed]);
  const ready = !!health?.captureBuilt && !!health?.python;
  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.closest?.("input, textarea, select, [contenteditable], .excalidraw")) return;
      if (e.key === "n" && !e.metaKey && !e.ctrlKey && ready) { e.preventDefault(); setCreating(true); }
    };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, [ready]);

  const current = route.page === "session" ? sessions?.find((s) => s.name === route.name) : undefined;
  const recording = sessions?.filter((s) => s.status === "recording") ?? [];

  return (
    <div className={"shell" + (collapsed ? " collapsed" : "")}>
      <aside className="sidebar">
        <div className="brand">
          <button className="icon-btn" onClick={() => setCollapsed(!collapsed)} aria-label="Toggle sidebar">☰</button>
          {!collapsed && <a href="#/" className="logo">replicator</a>}
        </div>
        <button className="btn primary new" onClick={() => setCreating(true)} disabled={!ready} title="New session (N)">
          {collapsed ? "+" : "+ New session"}
        </button>
        {!collapsed && (
          <nav className="session-list">
            {recording.length > 0 && <div className="list-label">Live</div>}
            {recording.map((s) => <SessionLink key={s.name} s={s} active={route.page === "session" && route.name === s.name} />)}
            <div className="list-label">Recent</div>
            {sessions?.filter((s) => s.status !== "recording").map((s) => (
              <SessionLink key={s.name} s={s} active={route.page === "session" && route.name === s.name} />
            ))}
            {sessions && !sessions.length && <div className="muted small pad">No sessions yet.</div>}
          </nav>
        )}
        {!collapsed && (
          <div className="sidebar-foot">
            <a href="#/library" className={route.page === "library" ? "on" : ""}>Test library</a>
          </div>
        )}
      </aside>
      <main className="content">
        {route.page === "home" && <Home sessions={sessions ?? []} health={health} recheck={recheck} onNew={() => setCreating(true)} />}
        {route.page === "library" && <Library />}
        {route.page === "session" && (current
          ? <SessionView session={current} onDeleted={() => { refresh(); go({ page: "home" }); }} />
          : <div className="empty-state">{sessions ? "This session doesn't exist (anymore)." : "Loading…"}</div>)}
      </main>
      {creating && (
        <NewSession sessions={sessions ?? []} onClose={() => setCreating(false)}
          onStarted={(s) => { setCreating(false); refresh(); go({ page: "session", name: s.name }); }} />
      )}
    </div>
  );
}

function SessionLink({ s, active }: { s: SessionInfo; active: boolean }) {
  const agent = agentState(s.agent);
  return (
    <a href={`#/s/${encodeURIComponent(s.name)}`} className={"session-link" + (active ? " on" : "")}>
      <span className={`status-dot ${s.status}`} />
      <span className="grow col-text">
        <span className="ellipsis">{s.title}</span>
        <span className="muted small">
          {s.status === "recording" ? `REC ${clock(Date.now() / 1000 - s.start)}`
            : `${new Date(s.start * 1000).toLocaleDateString(undefined, { month: "short", day: "numeric" })} · ${clock(s.duration)}`}
          {s.status === "interrupted" && " · interrupted"}
        </span>
      </span>
      {agent !== "none" && <span className={`agent-dot ${agent}`} title={`agent ${agent} · ${ago(s.agent.last_seen)}`} />}
    </a>
  );
}

function Home({ sessions, health, recheck, onNew }: { sessions: SessionInfo[]; health?: Health; recheck: () => void; onNew: () => void }) {
  const [building, setBuilding] = useState(false);
  useEffect(() => { if (health && !health.building) setBuilding(false); }, [health]);
  const build = () => { setBuilding(true); api("/api/build", { method: "POST" }).then(recheck).catch(() => setBuilding(false)); };
  const ready = health?.captureBuilt && health.python;
  return (
    <div className="home">
      <h1>Your calls, replicated live</h1>
      <p className="muted lead">replicator watches a window or your screen, transcribes the call and keeps a live, structured
        replica of what's shown. You and an AI agent build a whiteboard from it while you talk.</p>
      {health && health.platform !== "darwin" && <div className="callout">Live capture needs macOS. You can still open sessions and the test library.</div>}
      {health && health.platform === "darwin" && !ready && (
        <div className="setup">
          <h3>Set up (once)</h3>
          <Check ok={health.swift} label="Swift (Xcode or Command Line Tools)" fix={<code>xcode-select --install</code>} />
          <Check ok={health.captureBuilt} label="Capture tool built" fix={
            <button className="btn" onClick={build} disabled={building || health.building || !health.swift}>
              {health.building || building ? "Building… (about a minute)" : "Build it"}
            </button>} />
          <Check ok={health.python} label="Board pipeline (Python)" fix={<code>cd pipeline && uv sync</code>} />
          {(health.building || health.buildLog) && <pre className="log">{health.buildLog || "starting…"}</pre>}
          <p className="muted small">The first session asks for Screen Recording and Microphone permission for the app the viewer runs in.</p>
        </div>
      )}
      <div className="row">
        <button className="btn primary big" onClick={onNew} disabled={!ready}>+ New session</button>
        {ready && <span className="muted small">or press <kbd>N</kbd></span>}
      </div>
      {sessions.length > 0 && (
        <>
          <h3>Recent sessions</h3>
          <div className="cards">
            {sessions.slice(0, 9).map((s) => (
              <a key={s.name} className="card" href={`#/s/${encodeURIComponent(s.name)}`}>
                <div className="row"><span className={`status-dot ${s.status}`} /><strong className="ellipsis">{s.title}</strong></div>
                <div className="muted small">{new Date(s.start * 1000).toLocaleString()} · {clock(s.duration)}</div>
                <div className="muted small">{s.target.kind === "display" ? "Entire screen" : s.target.app}
                  {s.agent.client ? ` · agent: ${s.agent.client}` : ""}</div>
              </a>
            ))}
          </div>
        </>
      )}
    </div>
  );
}

const Check = ({ ok, label, fix }: { ok: boolean; label: string; fix: React.ReactNode }) => (
  <div className="check"><span className={ok ? "ok" : "todo"}>{ok ? "✓" : "○"}</span><span className="grow">{label}</span>{!ok && fix}</div>
);
