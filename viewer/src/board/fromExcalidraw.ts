// Excalidraw elements -> board statements (for the shared whiteboard): the
// human's edits travel as the same ops the agent sends. Elements the board
// drew carry what the board said (customData): their kind (note, frame), their
// styles (size=…) and their unwrapped text survive a move or resize.

import { FILL, STROKE } from "./toExcalidraw";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type El = any;
type Style = Record<string, string | true>;

const KIND: Record<string, string> = { rectangle: "rect", ellipse: "ellipse", diamond: "diamond" };
const fillName = new Map(Object.entries(FILL).map(([k, v]) => [v.toLowerCase(), k]));
const strokeName = new Map(Object.entries(STROKE).map(([k, v]) => [v.toLowerCase(), k]));

const quote = (s: string) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
const r = (n: number) => Math.round(n);
const validId = (id: string) => /^[\w-]+$/.test(id);
const geom = (el: El) => `@${r(el.x)},${r(el.y)} ${r(el.width)}x${r(el.height)}`;

function style(el: El, kind: string): string {
  // fill/stroke/dash come from the canvas (the human may have changed them); the rest from the board
  const s: Style = { ...((el.customData?.style ?? {}) as Style) };
  delete s.fill; delete s.stroke; delete s.dashed; delete s.dotted;
  const bg = String(el.backgroundColor ?? "transparent").toLowerCase();
  const fill = bg === "transparent" ? undefined : fillName.get(bg) ?? bg;
  if (fill && !(kind === "note" && fill === "yellow")) s.fill = fill;
  const st = String(el.strokeColor ?? "#1e1e1e").toLowerCase();
  const defaultStroke = kind === "note" ? "#e8b200" : "#1e1e1e";
  if (st !== defaultStroke && st !== "#000000") s.stroke = strokeName.get(st) ?? st;
  if (el.strokeStyle === "dashed") s.dashed = true;
  if (el.strokeStyle === "dotted") s.dotted = true;
  const parts = Object.entries(s).filter(([k, v]) => v && !k.startsWith("_")).map(([k, v]) => (v === true ? k : `${k}=${v}`));
  return parts.length ? ` [${parts.join(" ")}]` : "";
}

/** The text a human sees, unwrapped back to what the board said if they didn't change it. */
function unwrap(shown: string, data: El, key: "label" | "text"): string {
  return data && data.wrapped === shown && typeof data[key] === "string" ? data[key] : shown;
}

function label(el: El, byId: Map<string, El>): string | undefined {
  const t = (el.boundElements ?? []).find((b: El) => b.type === "text");
  const txt = t && byId.get(t.id);
  const s = txt && !txt.isDeleted ? unwrap(String(txt.originalText ?? txt.text ?? ""), el.customData, "label") : "";
  return s.trim() ? s : undefined;
}

/** The board statement for one element, or null if it isn't one we can share
 * (freehand strokes, arrows not attached at both ends, images). Text inside a
 * shape belongs to the shape: export the container instead. */
export function elementLine(el: El, byId: Map<string, El>): string | null {
  if (el.isDeleted || !validId(el.id)) return null;
  if (el.type === "frame") {
    const name = String(el.name ?? "").trim();
    return `frame #${el.id}${name ? " " + quote(name) : ""} ${geom(el)}${style(el, "frame")}`;
  }
  if (KIND[el.type]) {
    const kind = el.type === "rectangle" && el.customData?.kind === "note" ? "note" : KIND[el.type];
    const l = label(el, byId);
    return `${kind} #${el.id}${l ? " " + quote(l) : ""} ${geom(el)}${style(el, kind)}`;
  }
  if (el.type === "text" && !el.containerId) {
    const text = unwrap(String(el.originalText ?? el.text ?? ""), el.customData, "text");
    if (!text.trim()) return null;
    const s = { ...((el.customData?.style ?? {}) as Style) };
    const parts = Object.entries(s).filter(([k, v]) => v && !k.startsWith("_")).map(([k, v]) => (v === true ? k : `${k}=${v}`));
    // a text keeps its board box (Excalidraw measures its own) unless it was resized, which changes its font size
    const d = el.customData;
    const g = d?.box && d.size === el.fontSize ? `@${r(el.x)},${r(el.y)} ${r(d.box.w)}x${r(d.box.h)}` : geom(el);
    return `#${el.id} ${quote(text)} ${g}${parts.length ? ` [${parts.join(" ")}]` : ""}`;
  }
  if (el.type === "arrow" || el.type === "line") {
    const a = el.startBinding?.elementId, z = el.endBinding?.elementId;
    if (!a || !z || a === z || !validId(a) || !validId(z)) return null;
    const head = !!el.endArrowhead, tail = !!el.startArrowhead;
    const [src, kind, dst] = head && tail ? [a, "<->", z] : head ? [a, "->", z] : tail ? [z, "->", a] : [a, "--", z];
    const l = label(el, byId);
    const dashed = el.strokeStyle === "dashed" ? " [dashed]" : "";
    return `#${src} ${kind} #${dst}${l ? " : " + quote(l) : ""}${dashed}`;
  }
  return null;
}

/** The whiteboard id an element's statement is stored under (edges by their ends). */
export function docId(line: string): string | null {
  const edge = line.match(/^#([\w-]+) (->|<->|--) #([\w-]+)/);
  if (edge) {
    const [, a, k, z] = edge;
    return k === "->" ? `${a}->${z}` : [a, z].sort().join(k);
  }
  const node = line.match(/^(?:[a-z]+ )?#([\w-]+)/);
  return node ? node[1] : null;
}
