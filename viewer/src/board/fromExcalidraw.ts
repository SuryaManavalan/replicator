// Excalidraw elements -> board statements (for the shared whiteboard): the
// human's edits travel as the same ops the agent sends.

import { FILL, STROKE } from "./toExcalidraw";

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type El = any;

const KIND: Record<string, string> = { rectangle: "rect", ellipse: "ellipse", diamond: "diamond" };
const fillName = new Map(Object.entries(FILL).map(([k, v]) => [v.toLowerCase(), k]));
const strokeName = new Map(Object.entries(STROKE).map(([k, v]) => [v.toLowerCase(), k]));

const quote = (s: string) => '"' + s.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n") + '"';
const r = (n: number) => Math.round(n);
const validId = (id: string) => /^[\w-]+$/.test(id);

function style(el: El): string {
  const parts: string[] = [];
  const bg = String(el.backgroundColor ?? "transparent").toLowerCase();
  if (bg !== "transparent") parts.push(`fill=${fillName.get(bg) ?? bg}`);
  const st = String(el.strokeColor ?? "#1e1e1e").toLowerCase();
  if (st !== "#1e1e1e" && st !== "#000000") parts.push(`stroke=${strokeName.get(st) ?? st}`);
  if (el.strokeStyle === "dashed") parts.push("dashed");
  if (el.strokeStyle === "dotted") parts.push("dotted");
  return parts.length ? ` [${parts.join(" ")}]` : "";
}

function label(el: El, byId: Map<string, El>): string | undefined {
  const t = (el.boundElements ?? []).find((b: El) => b.type === "text");
  const txt = t && byId.get(t.id);
  const s = txt && !txt.isDeleted ? String(txt.originalText ?? txt.text ?? "") : "";
  return s.trim() ? s : undefined;
}

/** The board statement for one element, or null if it isn't one we can share
 * (freehand strokes, arrows not attached at both ends, images). Text inside a
 * shape belongs to the shape: export the container instead. */
export function elementLine(el: El, byId: Map<string, El>): string | null {
  if (el.isDeleted || !validId(el.id)) return null;
  if (KIND[el.type]) {
    const l = label(el, byId);
    return `${KIND[el.type]} #${el.id}${l ? " " + quote(l) : ""} @${r(el.x)},${r(el.y)} ${r(el.width)}x${r(el.height)}${style(el)}`;
  }
  if (el.type === "text" && !el.containerId) {
    const text = String(el.originalText ?? el.text ?? "");
    if (!text.trim()) return null;
    return `#${el.id} ${quote(text)} @${r(el.x)},${r(el.y)} ${r(el.width)}x${r(el.height)}`;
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
