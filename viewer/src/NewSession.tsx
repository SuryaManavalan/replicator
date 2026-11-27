// Start a session: choose a window (or the whole screen) from thumbnails,
// set what to record, optionally a goal for the agent and a whiteboard to
// continue from. Options are remembered for next time.

import { useEffect, useMemo, useState } from "react";
import { api, type SessionInfo, type Target, useStored } from "./api";

const CALL_APPS = /teams|zoom|meet|webex|slack|facetime|discord|skype|chime|gotomeeting|whereby/i;
// call-app chrome that isn't the call: sharing bars, the app's own home tabs
const NOT_A_CALL = /sharing indicator|modulehost|^(calendar|chat|activity|teams|calls|files|home)$/i;
const isCall = (t: Target) => t.kind === "window" && CALL_APPS.test(t.app) && !NOT_A_CALL.test(t.title) && !/modulehost/i.test(t.app);
const hidden = (t: Target) => /sharing indicator/i.test(t.title) || /modulehost/i.test(t.app);

interface Options { mic: boolean; systemAudio: boolean; transcribe: boolean; interval: number }

export function NewSession({ sessions, onClose, onStarted }: {
  sessions: SessionInfo[]; onClose: () => void; onStarted: (s: SessionInfo) => void;
}) {
  const [targets, setTargets] = useState<Target[]>();
  const [error, setError] = useState<{ text: string; permission?: boolean }>();
  const [query, setQuery] = useState("");
  const [pick, setPick] = useState<Target>();
  const [title, setTitle] = useState("");
  const [goal, setGoal] = useState("");
  const [from, setFrom] = useState("");
  const [opts, setOpts] = useStored<Options>("replicator.capture", { mic: true, systemAudio: true, transcribe: true, interval: 0.5 });
  const [starting, setStarting] = useState(false);

  const load = () => {
    setError(undefined);
    fetch("/api/targets").then(async (r) => {
      const d = await r.json();
      if (!r.ok) throw Object.assign(new Error(d.error), { permission: d.permission });
      setTargets(d);
      // keep the choice if that window still exists; drop it if it closed
      setPick((p) => p && (d as Target[]).find((t) => t.kind === p.kind && t.id === p.id));
      // default: a call app if one is open, else nothing chosen yet
      setPick((p) => p ?? (d as Target[]).find(isCall));
    }).catch((e) => setError({ text: e.message, permission: e.permission }));
  };
  useEffect(load, []);
  // you often switch apps to open or arrange the window you want: re-list when you come back
  useEffect(() => {
    let last = Date.now();
    const back = () => { if (Date.now() - last > 1500) { last = Date.now(); load(); } };
    addEventListener("focus", back);
    return () => removeEventListener("focus", back);
  }, []); // eslint-disable-line react-hooks/exhaustive-deps

  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === "Escape") onClose(); };
    addEventListener("keydown", k);
    return () => removeEventListener("keydown", k);
  }, [onClose]);

  const shown = useMemo(() => {
    const q = query.toLowerCase();
    const list = (targets ?? []).filter((t) => !hidden(t) && (!q || `${t.app} ${t.title}`.toLowerCase().includes(q)));
    const rank = (t: Target) => (t.kind === "display" ? 0 : isCall(t) ? 1 : 2);
    return list.sort((a, b) => rank(a) - rank(b));
  }, [targets, query]);

  const start = async () => {
    if (!pick) return;
    setStarting(true);
    setError(undefined);
    try {
      const s = await api<SessionInfo>("/api/sessions", { method: "POST", json: {
        target: { kind: pick.kind, id: pick.id }, title: title.trim() || undefined,
        engine: opts.transcribe ? "apple" : "none", mic: opts.mic, systemAudio: opts.systemAudio,
        interval: opts.interval, whiteboardFrom: from || undefined,
      } });
      if (goal.trim()) {
        await api(`/api/sessions/${s.name}/control`, { method: "POST", json: { message: `Goal for this call: ${goal.trim()}` } });
      }
      onStarted(s);
    } catch (e) {
      setError({ text: String((e as Error).message) });
      setStarting(false);
    }
  };

  const previous = sessions.filter((s) => s.status !== "recording");
  return (
    <div className="modal-back" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className="modal" role="dialog" aria-label="New session">
        <div className="modal-head">
          <h2>New session</h2>
          <button className="icon-btn" onClick={onClose} aria-label="Close">✕</button>
        </div>
        <div className="modal-body">
          <section>
            <div className="row between">
              <h3>What should replicator watch?</h3>
              <div className="row">
                <input className="search" placeholder="Search windows…" value={query} onChange={(e) => setQuery(e.target.value)} autoFocus />
                <button className="btn ghost" onClick={load} title="Refresh the list">↻</button>
              </div>
            </div>
            {error && (
              <div className="callout error">
                {error.text}
                {error.permission && <div className="muted">After allowing it, quit and reopen that app, then restart the viewer.</div>}
              </div>
            )}
            {!targets && !error && <div className="muted pad">Looking for windows…</div>}
            <div className="targets">
              {shown.map((t) => (
                <button key={`${t.kind}${t.id}`} className={"target" + (pick?.kind === t.kind && pick.id === t.id ? " on" : "")}
                  onClick={() => setPick(t)} onDoubleClick={() => { setPick(t); }}>
                  <div className="thumb">{t.thumb ? <img src={t.thumb} alt="" /> : <span className="muted">no preview</span>}</div>
                  <div className="target-label">
                    <strong>{t.kind === "display" ? "Entire screen" : t.app}</strong>
                    {isCall(t) && <span className="tag">call</span>}
                    <span className="muted ellipsis">{t.kind === "display" ? `${t.size[0]}×${t.size[1]}` : t.title || "untitled window"}</span>
                  </div>
                </button>
              ))}
              {targets && !shown.length && <div className="muted pad">No window matches “{query}”.</div>}
            </div>
            <p className="muted small">Not listed? Windows on another desktop, in full screen or minimized can't be captured:
              bring the window onto this desktop and it shows up here.</p>
          </section>
          <section className="grid2">
            <label className="field">
              <span>Title</span>
              <input placeholder={pick ? (pick.kind === "display" ? "Screen session" : pick.app) : "e.g. Payments design review"}
                value={title} onChange={(e) => setTitle(e.target.value)} />
            </label>
            <label className="field">
              <span>Whiteboard</span>
              <select value={from} onChange={(e) => setFrom(e.target.value)}>
                <option value="">Start blank</option>
                {previous.map((s) => <option key={s.name} value={s.name}>Continue from “{s.title}” ({new Date(s.start * 1000).toLocaleDateString()})</option>)}
              </select>
            </label>
            <label className="field wide">
              <span>Goal for the agent <em className="muted">(optional, sent when it connects)</em></span>
              <input placeholder="e.g. Build a system design diagram of what we learn on this call"
                value={goal} onChange={(e) => setGoal(e.target.value)} />
            </label>
          </section>
          <section className="toggles">
            <label><input type="checkbox" checked={opts.systemAudio} onChange={(e) => setOpts({ ...opts, systemAudio: e.target.checked })} /> Record the call's audio</label>
            <label><input type="checkbox" checked={opts.mic} onChange={(e) => setOpts({ ...opts, mic: e.target.checked })} /> Record my microphone</label>
            <label><input type="checkbox" checked={opts.transcribe} onChange={(e) => setOpts({ ...opts, transcribe: e.target.checked })} /> Transcribe on this Mac</label>
            <label>Screen check every{" "}
              <select value={opts.interval} onChange={(e) => setOpts({ ...opts, interval: Number(e.target.value) })}>
                <option value={0.5}>0.5 s</option><option value={1}>1 s</option><option value={2}>2 s</option>
              </select>
            </label>
          </section>
          <p className="muted small">Recording a call outside the call app's own recording: let the other participants know.</p>
        </div>
        <div className="modal-foot">
          <span className="muted">{pick ? `Will watch: ${pick.kind === "display" ? "the entire screen" : `${pick.app} — ${pick.title}`}` : "Pick a window, or the entire screen"}</span>
          <button className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" disabled={!pick || starting} onClick={start}>
            {starting ? "Starting… (first time can take a minute)" : "● Start session"}
          </button>
        </div>
      </div>
    </div>
  );
}
