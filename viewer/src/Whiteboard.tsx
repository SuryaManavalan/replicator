// The collaborative whiteboard of a live session: an editable Excalidraw
// canvas synced with the dev server's whiteboard doc (server/whiteboard.ts).
// Remote changes (the agent's) are merged element by element, so an edit the
// human is making isn't overwritten; the human's edits go back as the same
// board-syntax ops the agent sends.

import { useEffect, useRef, useState } from "react";
import { Excalidraw, convertToExcalidrawElements, exportToBlob } from "@excalidraw/excalidraw";
import type { ExcalidrawImperativeAPI } from "@excalidraw/excalidraw/types";
import { parse } from "./board/parse";
import { toSkeletons } from "./board/toExcalidraw";
import { docId, elementLine } from "./board/fromExcalidraw";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type El = any;
interface Item { id: string; kind: "node" | "edge"; line: string; author: string }
interface LogEntry { v: number; t: number; author: string; op: string; id: string }
interface Doc { version: number; text: string; items: Item[]; log: LogEntry[] }
type Op = { op: "upsert"; line: string } | { op: "delete"; id: string };

/** Bound text gets a random id per conversion: make it `<container>:label`,
 * so a re-render doesn't replace the label someone is typing in. */
function stableLabels(els: El[]): El[] {
  const rename = new Map<string, string>();
  for (const e of els) if (e.type === "text" && e.containerId) rename.set(e.id, `${e.containerId}:label`);
  return els.map((e) => {
    if (rename.has(e.id)) return { ...e, id: rename.get(e.id) };
    if (e.boundElements?.some((b: El) => rename.has(b.id))) {
      return { ...e, boundElements: e.boundElements.map((b: El) => (rename.has(b.id) ? { ...b, id: rename.get(b.id) } : b)) };
    }
    return e;
  });
}

export function Whiteboard({ session, sketchy }: { session: string; sketchy: boolean }) {
  const [api, setApi] = useState<ExcalidrawImperativeAPI | null>(null);
  const [doc, setDoc] = useState<Doc>();
  const [status, setStatus] = useState("");
  const synced = useRef(new Map<string, number>()); // element id -> version last rendered or sent
  const lines = useRef(new Map<string, string>()); // doc id -> its statement
  const handDrawn = useRef(new Map<string, string>()); // local element id -> doc id it was saved as
  const fitted = useRef(false);
  const touched = useRef(false);  // once the human has used the board, never move their view
  const box = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = box.current;
    if (!el || !api) return;
    const ro = new ResizeObserver(() => {
      if (!touched.current) api.scrollToContent(undefined, { fitToContent: true });
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [api]);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  // Excalidraw changes elements by itself too (re-measuring text once fonts load,
  // re-wrapping labels): only changes right after the human used the board are theirs
  const intent = useRef(0);
  const human = () => Date.now() - intent.current < 4000;
  const snapTimer = useRef<ReturnType<typeof setTimeout>>();
  const lastSnap = useRef("");
  const docVersion = useRef(0);
  const url = `/live/${encodeURIComponent(session)}/whiteboard`;

  const load = async () => {
    const d: Doc | undefined = await fetch(url).then((r) => (r.ok ? r.json() : undefined)).catch(() => undefined);
    if (d) setDoc((old) => (old && old.version === d.version ? old : d));
  };

  useEffect(() => {
    synced.current = new Map();
    lines.current = new Map();
    handDrawn.current = new Map();
    fitted.current = false;
    setDoc(undefined);
    load();
    const id = setInterval(load, 1000);
    return () => clearInterval(id);
  }, [session]); // eslint-disable-line react-hooks/exhaustive-deps

  // a new doc version: merge it into the scene
  useEffect(() => {
    if (!api || !doc) return;
    const { skeletons } = toSkeletons(parse(doc.text), { sketchy });
    let rendered: El[];
    try {
      rendered = stableLabels(convertToExcalidrawElements(skeletons, { regenerateIds: false }) as El[]);
    } catch (e) {
      console.error(e);
      return;
    }
    lines.current = new Map(doc.items.map((i) => [i.id, i.line]));
    const current = api.getSceneElementsIncludingDeleted() as El[];
    const byId = new Map(current.map((e) => [e.id, e]));
    const renderedIds = new Set(rendered.map((e) => e.id));
    const dirty = (e: El) => human() && synced.current.get(e.id) !== e.version;
    const out: El[] = [];
    for (const r of rendered) {
      const mine = byId.get(r.id);
      if (mine && dirty(mine)) out.push(mine);  // the human's edit in flight wins locally
      else {
        out.push(r);
        synced.current.set(r.id, r.version);
      }
    }
    for (const c of current) {
      if (renderedIds.has(c.id) || c.isDeleted) continue;
      const saved = handDrawn.current.get(c.id);
      if (saved && renderedIds.has(saved)) continue;  // drawn by hand; now drawn from the doc
      if (synced.current.has(c.id) && !dirty(c)) continue;  // was on the board, removed remotely
      out.push(c);  // local only (freehand, unattached arrows) or not sent yet
    }
    api.updateScene({ elements: out });
    docVersion.current = doc.version;
    snapshot();
    if ((!fitted.current || !touched.current) && out.length) {
      api.scrollToContent(out, { fitToContent: true });  // keep the whole board in view until the human takes over
      fitted.current = true;
    }
  }, [api, doc, sketchy]);

  /** Upload what the board looks like, so an agent can look at it (whiteboard_view). */
  const snapshot = () => {
    clearTimeout(snapTimer.current);
    snapTimer.current = setTimeout(async () => {
      if (!api) return;
      const els = (api.getSceneElements() as El[]);
      const key = docVersion.current + ":" + els.map((e) => `${e.id}.${e.version}`).join(",");
      if (!els.length || key === lastSnap.current) return;
      lastSnap.current = key;
      try {
        const blob = await exportToBlob({
          elements: els, files: api.getFiles(), mimeType: "image/png", exportPadding: 16,
          appState: { exportBackground: true, viewBackgroundColor: "#ffffff" },
          getDimensions: (w: number, h: number) => { const k = Math.min(1.5, 1800 / Math.max(w, h)); return { width: w * k, height: h * k, scale: k }; },
        });
        await fetch(`${url}/snapshot?v=${docVersion.current}`, { method: "POST", body: blob });
      } catch (e) { console.warn("whiteboard snapshot failed", e); }
    }, 1200);
  };

  // a missed upload (page still loading, server restarting) is retried; unchanged boards aren't re-sent
  useEffect(() => {
    const id = setInterval(() => snapshot(), 5000);
    return () => clearInterval(id);
  });

  const flush = async () => {
    if (!api) return;
    const els = api.getSceneElementsIncludingDeleted() as El[];
    if (!human()) {  // not the human's doing: take Excalidraw's adjustments as the baseline
      for (const e of els) synced.current.set(e.id, e.version);
      snapshot();
      return;
    }
    const byId = new Map(els.map((e) => [e.id, e]));
    const ups: Op[] = [], dels: Op[] = [];
    const sent: El[] = [];
    const exportIds = new Set<string>();
    for (const e of els) {
      if (synced.current.get(e.id) === e.version) continue;
      if (e.type === "text" && e.containerId) {  // a label edit is an edit of its shape
        exportIds.add(e.containerId);
        sent.push(e);
        continue;
      }
      if (e.isDeleted) {
        const id = lines.current.has(e.id) ? e.id : handDrawn.current.get(e.id);
        if (id && lines.current.has(id)) dels.push({ op: "delete", id });
        sent.push(e);
        continue;
      }
      exportIds.add(e.id);
    }
    for (const id of exportIds) {
      const e = byId.get(id);
      if (!e) continue;
      sent.push(e);
      const line = elementLine(e, byId);
      const key = line && docId(line);
      if (!line || !key || lines.current.get(key) === line) continue;  // not shareable, or nothing changed
      if (key !== e.id) handDrawn.current.set(e.id, key);
      ups.push({ op: "upsert", line });
    }
    // shapes before the edges that reference them
    ups.sort((a, b) => Number(a.op === "upsert" && /^#[\w-]+ (->|<->|--) /.test(a.line)) -
      Number(b.op === "upsert" && /^#[\w-]+ (->|<->|--) /.test(b.line)));
    for (const e of sent) synced.current.set(e.id, e.version);
    const ops = [...ups, ...dels];
    snapshot();
    if (!ops.length) return;
    const res = await fetch(url, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ author: "human", ops }),
    }).then((r) => r.json()).catch((e) => ({ errors: [String(e)] }));
    setStatus(res.errors?.length ? `not saved: ${res.errors[0]}` : "");
    load();
  };

  const onChange = () => {
    clearTimeout(timer.current);
    timer.current = setTimeout(flush, 500);  // wait for a drag / typing to settle
  };

  const log = doc?.log.slice(-6).reverse() ?? [];
  return (
    <div className="whiteboard" ref={box}
      onPointerDownCapture={() => { touched.current = true; intent.current = Date.now(); }}
      onPointerMoveCapture={(e) => { if (e.buttons) intent.current = Date.now(); }}
      onKeyDownCapture={() => { intent.current = Date.now(); }}
      onPasteCapture={() => { intent.current = Date.now(); }}
      onWheel={() => (touched.current = true)}>
      <Excalidraw excalidrawAPI={setApi} onChange={onChange} />
      <div className="wb-log">
        <strong>whiteboard</strong> v{doc?.version ?? 0}
        {status && <span className="wb-error"> · {status}</span>}
        {log.map((l, i) => (
          <div key={i} className={"wb-entry " + l.author}>
            {l.author} {l.op === "delete" ? "−" : "+"} #{l.id}
          </div>
        ))}
      </div>
    </div>
  );
}
