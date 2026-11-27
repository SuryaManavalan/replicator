import { useEffect, useMemo, useRef, useState } from "react";
import { Excalidraw, convertToExcalidrawElements } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import "@excalidraw/excalidraw/index.css";
import { parse } from "./board/parse";
import { toSkeletons } from "./board/toExcalidraw";
import { Whiteboard } from "./Whiteboard";

// Still samples: samples/**/NAME.png with optional NAME.board (ground truth)
// and NAME.pred.board (converter output).
const boards = import.meta.glob(["../../samples/**/*.board", "!../../samples/video/*/**", "!../../samples/live/**"], { query: "?raw", import: "default", eager: true }) as Record<string, string>;
const images = import.meta.glob(["../../samples/**/*.png", "!../../samples/video/*/**", "!../../samples/live/**"], { query: "?url", import: "default", eager: true }) as Record<string, string>;

// Video samples: samples/video/NAME/{frames/NNNN.png, boards/NNNN.board, steps.json, events.log}
// written by `python -m replicator.video`.
const vFrames = import.meta.glob("../../samples/video/*/frames/*.png", { query: "?url", import: "default", eager: true }) as Record<string, string>;
// boards are loaded on demand (hundreds of them across recordings)
const vBoards = import.meta.glob("../../samples/video/*/boards/*.board", { query: "?raw", import: "default" }) as Record<string, () => Promise<string>>;
const vSteps = import.meta.glob("../../samples/video/*/steps.json", { import: "default", eager: true }) as Record<string, Step[]>;
const vEvents = import.meta.glob("../../samples/video/*/events.log", { query: "?raw", import: "default", eager: true }) as Record<string, string>;

type Version = "converted" | "truth";
interface Step { t: number; action: string; frame?: number; ms_total?: number; ocr?: string }
interface Frame { t: number; image: string; board: () => Promise<string>; action: string; ms?: number }
interface Event { t: number; head: string; body: string }
interface Sample {
  name: string;
  image?: string;
  versions: Partial<Record<Version, string>>;
  video?: { frames: Frame[]; events: Event[] };
  /** a live capture session (samples/live/NAME), polled while it records */
  live?: string;
}

const parseTime = (stamp: string) => {
  const [m, s] = stamp.slice(1).split(":");
  return Number(m) * 60 + Number(s);
};

const pad = (n: number) => String(n).padStart(4, "0");

const parseEvents = (log: string): Event[] =>
  log
    .split(/\n(?=@\d)/)
    .filter((e) => e.trim())
    .map((e) => {
      const [first, ...rest] = e.split("\n");
      return { t: parseTime(first.split(" ")[0]), head: first, body: rest.join("\n").trim() };
    });

const samples: Sample[] = (() => {
  const byName = new Map<string, Sample>();
  const get = (name: string) => {
    if (!byName.has(name)) byName.set(name, { name, versions: {} });
    return byName.get(name)!;
  };
  const strip = (p: string) => p.replace("../../samples/", "");
  for (const [p, url] of Object.entries(images)) get(strip(p).replace(/\.png$/, "")).image = url;
  for (const [p, text] of Object.entries(boards)) {
    const n = strip(p);
    if (n.endsWith(".pred.board")) get(n.replace(/\.pred\.board$/, "")).versions.converted = text;
    else get(n.replace(/\.board$/, "")).versions.truth = text;
  }
  const stills = [...byName.values()].filter((s) => Object.keys(s.versions).length);

  const videos: Sample[] = Object.entries(vSteps).map(([p, steps]) => {
    const dir = p.replace(/steps\.json$/, "");
    const name = strip(dir).replace(/\/$/, "");
    const frames: Frame[] = [];
    let current: Frame | undefined;
    for (const st of steps) {
      if (st.frame) {
        current = {
          t: st.t, action: st.action, ms: st.ms_total,
          image: vFrames[`${dir}frames/${pad(st.frame)}.png`],
          board: vBoards[`${dir}boards/${pad(st.frame)}.board`] ?? (async () => ""),
        };
        frames.push(current);
      }
    }
    const events = parseEvents(vEvents[`${dir}events.log`] ?? "");
    return { name, versions: { converted: "" }, image: frames[0]?.image, video: { frames, events } };
  });

  return [...videos, ...stills].sort((a, b) => a.name.localeCompare(b.name));
})();

const firstVersion = (s?: Sample): Version => (s?.versions.converted !== undefined ? "converted" : "truth");

const liveSample = (name: string): Sample => ({
  name: `live/${name}`, live: name, versions: { converted: "" }, video: { frames: [], events: [] },
});

/** Live sessions in samples/live/, re-listed every few seconds. */
function useLiveSessions(): string[] {
  const [names, setNames] = useState<string[]>([]);
  useEffect(() => {
    let stop = false;
    const tick = () => fetch("/live/sessions").then((r) => (r.ok ? r.json() : [])).catch(() => [])
      .then((n: string[]) => { if (!stop) setNames((old) => (old.join() === n.join() ? old : n)); });
    tick();
    const id = setInterval(tick, 3000);
    return () => { stop = true; clearInterval(id); };
  }, []);
  return names;
}

/** Poll one live session: processed frames (steps.json) and events. Frame
 * objects are kept stable so a poll doesn't reload the board on screen. */
interface LiveData { frames: Frame[]; events: Event[]; recording: boolean; log: string }

function useLiveData(name: string | undefined): LiveData | undefined {
  const [data, setData] = useState<LiveData>();
  const cache = useRef(new Map<number, Frame>());
  useEffect(() => {
    if (!name) return;
    cache.current = new Map();
    setData(undefined);
    let stop = false;
    const base = `/live/${encodeURIComponent(name)}`;
    const get = <T,>(file: string, as: (r: Response) => Promise<T>, empty: T) =>
      fetch(`${base}/${file}`).then((r) => (r.ok ? as(r) : empty)).catch(() => empty);
    const tick = async () => {
      const [steps, log, session] = await Promise.all([
        get<Step[]>("steps.json", (r) => r.json(), []),
        get("events.log", (r) => r.text(), ""),
        get<{ ended?: number | null }>("session.json", (r) => r.json(), {}),
      ]);
      if (stop) return;
      const frames = steps.filter((s) => s.frame).map((s) => {
        const n = s.frame!;
        let f = cache.current.get(n);
        if (!f) {
          f = {
            t: s.t, action: s.action, ms: s.ms_total, image: `${base}/frames/${pad(n)}.png`,
            board: () => fetch(`${base}/boards/${pad(n)}.board`).then((r) => (r.ok ? r.text() : "")),
          };
          cache.current.set(n, f);
        }
        return f;
      });
      setData((old) => {
        const recording = session.ended == null;
        if (old && old.frames.length === frames.length && old.recording === recording && old.log === log) return old;
        return { frames, events: parseEvents(log), recording, log };
      });
    };
    tick();
    const id = setInterval(tick, 1000);
    return () => { stop = true; clearInterval(id); };
  }, [name]);
  return data;
}

export default function App() {
  const [index, setIndex] = useState(0);
  const [version, setVersion] = useState<Version>(firstVersion(samples[0]));
  const [text, setText] = useState(samples[0]?.versions[firstVersion(samples[0])] ?? "board 1280x800\n");
  const [sketchy, setSketchy] = useState(true);
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [frameIdx, setFrameIdx] = useState(0);
  const [playing, setPlaying] = useState(false);
  const fitNext = useRef(true);
  // the replica pane changes size when the live layout (3 panes) comes and goes: refit it then
  const canvasRef = useRef<HTMLElement>(null);
  useEffect(() => {
    const el = canvasRef.current;
    if (!el || !api) return;
    const ro = new ResizeObserver(() => api.scrollToContent(undefined, { fitToContent: true }));
    ro.observe(el);
    return () => ro.disconnect();
  }, [api]);
  // the dev server says when new outputs land in samples/ (never auto-reloads)
  const [stale, setStale] = useState(false);
  useEffect(() => {
    const hot = import.meta.hot;
    if (!hot) return;
    const on = () => setStale(true);
    hot.on("samples-changed", on);
    return () => hot.off?.("samples-changed", on);
  }, []);
  // Excalidraw measures text when elements are created; re-create them once
  // its fonts finish loading, or widths are computed with a fallback font.
  const [fontEpoch, setFontEpoch] = useState(0);
  useEffect(() => {
    const bump = () => setFontEpoch((n) => n + 1);
    document.fonts.addEventListener("loadingdone", bump);
    return () => document.fonts.removeEventListener("loadingdone", bump);
  }, []);
  // live: stay on the newest frame unless the slider was moved back
  const [follow, setFollow] = useState(true);
  const liveNames = useLiveSessions();
  const all = useMemo(() => [...samples, ...liveNames.map(liveSample)], [liveNames]);
  const sample = all[index];
  const liveData = useLiveData(sample?.live);
  const video = useMemo(() => (sample?.live
    ? { frames: liveData?.frames ?? [], events: liveData?.events ?? [] } : sample?.video), [sample, liveData]);
  const following = !!sample?.live && follow;
  useEffect(() => {
    if (sample?.live && follow && video?.frames.length) setFrameIdx(video.frames.length - 1);
  }, [sample?.live, follow, video?.frames.length]); // eslint-disable-line react-hooks/exhaustive-deps
  const frame = video?.frames[frameIdx];

  const { board, skeletons, problems } = useMemo(() => {
    const board = parse(text);
    const { skeletons, warnings } = toSkeletons(board, { sketchy });
    return { board, skeletons, problems: [...board.errors, ...warnings].sort((a, b) => a.line - b.line) };
  }, [text, sketchy]);

  useEffect(() => {
    if (!api) return;
    let elements;
    try {
      elements = convertToExcalidrawElements(skeletons, { regenerateIds: false });
    } catch (e) {
      console.error(e);
      return;
    }
    api.updateScene({ elements });
    if (fitNext.current) {  // keep the camera still while a video plays
      api.scrollToContent(elements, { fitToContent: true });
      fitNext.current = false;
    }
  }, [api, skeletons, fontEpoch]);

  // video playback: one processed frame per second
  useEffect(() => {
    if (!playing || !video) return;
    const id = setInterval(() => {
      setFrameIdx((i) => {
        if (i + 1 >= video.frames.length) {
          setPlaying(false);
          return i;
        }
        return i + 1;
      });
    }, 1000);
    return () => clearInterval(id);
  }, [playing, video]);

  useEffect(() => {
    if (!frame) return;
    let live = true;
    frame.board().then((b) => {
      if (!live) return;
      // refit the camera when the scene is replaced, or when scrubbing by hand
      if (frame.action.includes("KEY") || (!playing && !following)) fitNext.current = true;
      setText(b);
    });
    return () => { live = false; };
  }, [frame]); // eslint-disable-line react-hooks/exhaustive-deps

  const pick = (i: number, v?: Version) => {
    const s = all[i];
    const ver = v && s.versions[v] !== undefined ? v : firstVersion(s);
    fitNext.current = true;
    setIndex(i);
    setVersion(ver);
    setFrameIdx(0);
    setPlaying(false);
    setFollow(true);
    setText(s.video || s.live ? "" : s.versions[ver] ?? "");
  };

  // following a live session: everything so far (speech can be ahead of the last processed frame)
  const atLive = following && video !== undefined && frameIdx >= video.frames.length - 1;
  const shownEvents = video ? video.events.filter((e) => atLive || (frame && e.t <= frame.t + 1e-6)) : [];
  const logRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    logRef.current?.scrollTo({ top: logRef.current.scrollHeight });
  }, [shownEvents.length]);

  return (
    <div className="app">
      <header>
        <strong>replicator</strong>
        <select value={index} onChange={(e) => pick(Number(e.target.value))}>
          {all.map((s, i) => (
            <option key={s.name} value={i}>{s.live ? `● ${s.name}` : s.video ? `▶ ${s.name}` : s.name}</option>
          ))}
        </select>
        {video ? (
          <div className="player">
            <button onClick={() => { if (frameIdx + 1 >= video.frames.length) setFrameIdx(0); setPlaying(!playing); }}>
              {playing ? "❚❚" : "▶"}
            </button>
            <input type="range" min={0} max={Math.max(video.frames.length - 1, 0)} value={frameIdx}
              onChange={(e) => {
                const i = Number(e.target.value);
                setPlaying(false);
                setFollow(i >= video.frames.length - 1);
                setFrameIdx(i);
              }} />
            <span className="time">{frame ? `${frame.t.toFixed(0)}s · ${frame.action}` : sample?.live ? "waiting for frames…" : ""}</span>
            {sample?.live && liveData?.recording && <span className="live-badge">● REC</span>}
          </div>
        ) : (
          <div className="seg">
            {(["converted", "truth"] as Version[]).map((v) => (
              <button key={v} className={v === version ? "on" : ""} disabled={sample?.versions[v] === undefined}
                onClick={() => pick(index, v)}>
                {v === "truth" ? "expected" : v}
              </button>
            ))}
          </div>
        )}
        <label>
          <input type="checkbox" checked={sketchy} onChange={(e) => setSketchy(e.target.checked)} /> sketchy
        </label>
        {stale && (
          <button className="stale" onClick={() => location.reload()}>new results · reload</button>
        )}
        <span className="stats">
          {board.w && board.h ? `${board.w}×${board.h} · ` : ""}
          {skeletons.length} elements · {text.length} chars
          {frame?.ms ? ` · ${frame.ms} ms` : ""}
        </span>
      </header>
      <main className={sample?.live ? "call" : ""}>
        <section className="left">
          <div className="source">
            {(frame?.image ?? sample?.image) ? (
              <img src={frame?.image ?? sample?.image} alt={sample.name} />
            ) : (
              <p className="empty">no source image</p>
            )}
          </div>
          {video ? (
            <div className="events" ref={logRef}>
              {shownEvents.length === 0 && <p className="empty">no events yet</p>}
              {shownEvents.map((e, i) => (
                <div key={i} className={"event" + (i === shownEvents.length - 1 ? " latest" : "") +
                  (/^@\S+ SAY /.test(e.head) ? " say" + (/ SAY me /.test(e.head) ? " me" : "") : "")}>
                  <div className="head">{e.head}</div>
                  {e.body && <pre>{e.head.includes("KEY") ? `(full snapshot, ${e.body.split("\n").length} lines)` : e.body}</pre>}
                </div>
              ))}
            </div>
          ) : (
            <div className="editor">
              <textarea value={text} onChange={(e) => setText(e.target.value)} spellCheck={false} />
              {problems.length > 0 && (
                <ul className="problems">
                  {problems.map((p, i) => (
                    <li key={i}>line {p.line}: {p.message}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </section>
        <section className="canvas" ref={canvasRef}>
          {sample?.live && <span className="pane-title">replica · what's on screen</span>}
          <Excalidraw excalidrawAPI={setApi} viewModeEnabled />
        </section>
        {sample?.live && (
          <section className="canvas wb">
            <span className="pane-title">whiteboard · you + agent</span>
            <Whiteboard session={sample.live} sketchy={sketchy} />
          </section>
        )}
      </main>
    </div>
  );
}
