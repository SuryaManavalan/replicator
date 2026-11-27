// The layout contract: how board text is sized and wrapped, and how much room
// each kind of shape gives its label. The renderer (toExcalidraw) and the
// layout check (checkBoard, which the agent sees) both use this file, so what
// an agent is told about the board is what the human sees.
//
// Widths are Excalifont (Excalidraw's hand-drawn font) measured per
// character; it is the wider of the two fonts we render with, so text that
// fits here also fits in the clean style.

import type { Board, BoardNode, EdgeNode, ShapeNode } from "./parse";

export const LINE_HEIGHT = 1.25;
export const MIN_READABLE = 11;  // below this the check warns: text is squeezed
const MIN_FONT = 6;
const PAD = 5;  // Excalidraw's padding around text bound to a shape

// em widths, measured from Excalifont at 100px
const W: Record<string, number> = {
  " ": .4, "!": .31, '"': .37, "#": .78, "$": .72, "%": .93, "&": .72, "'": .22, "(": .44, ")": .4, "*": .53, "+": .55,
  ",": .26, "-": .41, ".": .27, "/": .56, ":": .26, ";": .3, "<": .55, "=": .55, ">": .55, "?": .47, "@": .83,
  "0": .66, "1": .43, "2": .7, "3": .61, "4": .59, "5": .62, "6": .64, "7": .56, "8": .64, "9": .63,
  A: .68, B: .76, C: .63, D: .78, E: .71, F: .66, G: .78, H: .57, I: .55, J: .57, K: .61, L: .54, M: .77, N: .63,
  O: .77, P: .7, Q: .77, R: .74, S: .62, T: .86, U: .73, V: .59, W: .79, X: .63, Y: .56, Z: .83,
  "[": .47, "\\": .59, "]": .5, "^": .51, _: .67, "`": .6,
  a: .58, b: .56, c: .5, d: .61, e: .54, f: .5, g: .56, h: .57, i: .24, j: .33, k: .53, l: .23, m: .66, n: .53,
  o: .6, p: .54, q: .54, r: .41, s: .54, t: .55, u: .55, v: .53, w: .69, x: .59, y: .53, z: .57,
  "{": .5, "|": .3, "}": .54, "~": .67,
};

export function textWidth(s: string, size: number): number {
  let w = 0;
  for (const ch of s) w += W[ch] ?? (ch.charCodeAt(0) > 0x2e7f ? 1 : 0.65);  // CJK/emoji ~1em
  return w * size;
}

/** Greedy word wrap to `width`; explicit \n kept; over-long words broken. */
export function wrap(text: string, size: number, width: number): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(/ +/)) {
      const cand = line ? `${line} ${word}` : word;
      if (textWidth(cand, size) <= width) { line = cand; continue; }
      if (line) out.push(line);
      line = "";
      let w = word;
      while (textWidth(w, size) > width && w.length > 1) {  // a word wider than the box
        let k = w.length - 1;
        while (k > 1 && textWidth(w.slice(0, k), size) > width) k--;
        out.push(w.slice(0, k));
        w = w.slice(k);
      }
      line = w;
    }
    out.push(line);
  }
  return out;
}

export interface Fit { size: number; lines: string[]; w: number; h: number; fits: boolean }

/** Largest font size <= max at which `text`, wrapped to `width`, fits in `height`. */
export function fit(text: string, width: number, height: number, max: number, min = MIN_FONT): Fit {
  let best: Fit | undefined;
  for (let size = Math.floor(max); size >= min; size--) {
    const lines = wrap(text, size, Math.max(width, 1));
    const w = Math.max(...lines.map((l) => textWidth(l, size)));
    const h = lines.length * size * LINE_HEIGHT;
    best = { size, lines, w, h, fits: h <= height + 0.5 && w <= width + 0.5 };
    if (best.fits) return best;
  }
  return best ?? { size: min, lines: [text], w: textWidth(text, min), h: min * LINE_HEIGHT, fits: false };
}

/** The room a shape gives its label (Excalidraw's own rule for bound text). */
export function labelArea(kind: string, w: number, h: number): { w: number; h: number } {
  if (kind === "ellipse") return { w: Math.round((w / 2) * Math.SQRT2) - 2 * PAD, h: Math.round((h / 2) * Math.SQRT2) - 2 * PAD };
  if (kind === "diamond") return { w: Math.round(w / 2) - 2 * PAD, h: Math.round(h / 2) - 2 * PAD };
  return { w: w - 2 * PAD, h: h - 2 * PAD };
}

/** Shape size whose label area is `w`x`h` (the inverse of labelArea). */
export function shapeFor(kind: string, w: number, h: number): { w: number; h: number } {
  const p = 2 * PAD;
  if (kind === "ellipse") return { w: Math.ceil(((w + p) / Math.SQRT2) * 2), h: Math.ceil(((h + p) / Math.SQRT2) * 2) };
  if (kind === "diamond") return { w: Math.ceil(2 * (w + p)), h: Math.ceil(2 * (h + p)) };
  return { w: Math.ceil(w + p), h: Math.ceil(h + p) };
}

export const SIZES = { label: 20, container: 20, note: 16, edge: 14, text: 48 };
export const FRAME_TITLE = 24;  // a frame's title sits in this strip above its top edge

export function fixedSize(style: Record<string, string | true>): number | undefined {
  const n = Number(style.size);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

/** How a shape's label is laid out. */
export function shapeLabel(n: ShapeNode, b: { w: number; h: number }, isContainer: boolean): Fit & { area: { w: number; h: number } } {
  const area = n.kind === "note" ? { w: b.w - 4 * PAD, h: b.h - 4 * PAD } : isContainer
    ? { w: b.w - 2 * PAD, h: SIZES.container * LINE_HEIGHT * 3 } : labelArea(n.kind, b.w, b.h);
  const fixed = fixedSize(n.style);
  const max = fixed ?? (n.kind === "note" ? SIZES.note : isContainer ? SIZES.container : SIZES.label);
  const f = fit(n.label ?? "", area.w, area.h, max, fixed ?? MIN_FONT);
  return { ...f, area };
}

/** How free text is laid out: it fits its box. Its height says how big it is
 * (converted screens: height / lines), up to 48; [size=N] fixes the size. */
export function textLayout(text: string, b: { w: number; h: number }, style: Record<string, string | true>, explicitWidth: boolean): Fit {
  const fixed = fixedSize(style);
  const max = fixed ?? Math.min(SIZES.text, b.h / (text.split("\n").length * LINE_HEIGHT));
  if (!explicitWidth) {
    const lines = text.split("\n");
    return { size: max, lines, w: Math.max(...lines.map((l) => textWidth(l, max))), h: lines.length * max * LINE_HEIGHT, fits: true };
  }
  return fit(text, b.w, fixed ? Infinity : b.h, max, fixed ?? MIN_FONT);
}

// ------------------------------------------------------------------ check

export interface Issue { id: string; line: number; problem: "overflow" | "squeezed" | "overlap" | "outside" | "frame" | "edge"; message: string }
type Box = { x: number; y: number; w: number; h: number };

const area = (b: Box) => b.w * b.h;
const inter = (a: Box, b: Box) => Math.max(0, Math.min(a.x + a.w, b.x + b.w) - Math.max(a.x, b.x)) * Math.max(0, Math.min(a.y + a.h, b.y + b.h) - Math.max(a.y, b.y));
const inside = (a: Box, b: Box, tol = 2) => a.x >= b.x - tol && a.y >= b.y - tol && a.x + a.w <= b.x + b.w + tol && a.y + a.h <= b.y + b.h + tol;
const r = Math.round;
const box = (b: Box) => `@${r(b.x)},${r(b.y)} ${r(b.w)}x${r(b.h)}`;

export function borderPoint(kind: string, b: Box, dx: number, dy: number): [number, number] {
  const cx = b.x + b.w / 2, cy = b.y + b.h / 2, hw = b.w / 2, hh = b.h / 2;
  let t: number;
  if (kind === "ellipse") t = 1 / Math.hypot(dx / hw, dy / hh);
  else if (kind === "diamond") t = 1 / (Math.abs(dx) / hw + Math.abs(dy) / hh);
  else t = Math.min(dx ? hw / Math.abs(dx) : Infinity, dy ? hh / Math.abs(dy) : Infinity);
  return [cx + dx * t, cy + dy * t];
}

/** Does segment p->q pass through box b (shrunk by `m`)? */
function crosses(p: [number, number], q: [number, number], b: Box, m = 4): boolean {
  const x0 = b.x + m, y0 = b.y + m, x1 = b.x + b.w - m, y1 = b.y + b.h - m;
  if (x1 <= x0 || y1 <= y0) return false;
  let t0 = 0, t1 = 1;
  const dx = q[0] - p[0], dy = q[1] - p[1];
  for (const [pp, qq] of [[-dx, p[0] - x0], [dx, x1 - p[0]], [-dy, p[1] - y0], [dy, y1 - p[1]]]) {
    if (pp === 0) { if (qq < 0) return false; continue; }
    const t = qq / pp;
    if (pp < 0) t0 = Math.max(t0, t); else t1 = Math.min(t1, t);
    if (t0 > t1) return false;
  }
  return true;
}

const ref = (n: BoardNode) => ("id" in n && n.id ? `#${n.id}` : n.type === "text" ? JSON.stringify(n.text.slice(0, 24)) : n.type === "shape" && n.label ? JSON.stringify(n.label.slice(0, 24)) : `line ${n.line}`);

/** Layout problems a reader would see: text that doesn't fit or gets tiny,
 * elements overlapping or off the board, edges whose label doesn't fit or that
 * run through other shapes. Each message says what would fix it. */
export function checkBoard(board: Board, width = board.w ?? 1000): Issue[] {
  const issues: Issue[] = [];
  const nodes: { n: BoardNode; b: Box }[] = [];
  const walk = (ns: BoardNode[]) => {
    for (const n of ns) {
      if (n.geom?.w && n.geom.h) nodes.push({ n, b: { x: n.geom.x, y: n.geom.y, w: n.geom.w, h: n.geom.h } });
      if (n.type === "shape") walk(n.children);
    }
  };
  walk(board.items);
  const idOf = (n: BoardNode) => ("id" in n && n.id) || "";
  const add = (n: BoardNode, problem: Issue["problem"], message: string) => issues.push({ id: idOf(n), line: n.line, problem, message: `${ref(n)}: ${message}` });

  for (const { n, b } of nodes) {
    if (b.x < -1 || b.y < -1 || b.x + b.w > width + 1) add(n, "outside", `${box(b)} is outside the board (0..${width} wide; it may grow downward)`);
    let f: Fit | undefined, kind = "", target = 0;
    if (n.type === "text") {
      f = textLayout(n.text, b, n.style, true);
      kind = "text"; target = fixedSize(n.style) ?? 14;
    } else if (n.type === "shape" && n.label && !["group", "icons", "icon", "image", "frame"].includes(n.kind)) {
      f = shapeLabel(n, b, n.children.length > 0);
      kind = n.kind; target = fixedSize(n.style) ?? (n.kind === "note" ? 14 : 16);
    }
    if (f) {
      const text = n.type === "text" ? n.text : (n as ShapeNode).label!;
      const at = Math.max(target, MIN_READABLE);
      // the size that holds the text at a readable font, keeping the width
      let need: { w: number; h: number };
      if (n.type === "text") {
        need = { w: r(b.w), h: Math.ceil(fit(text, b.w, Infinity, at, at).h) };
      } else {
        const room = (f as Fit & { area: { w: number; h: number } }).area;
        const lines = fit(text, room.w, Infinity, at, at).h;
        const h = kind === "note" ? lines + 4 * PAD : shapeFor(kind, room.w, lines).h;
        need = { w: r(b.w), h: Math.max(r(b.h), Math.ceil(h)) };
      }
      const hint = kind === "ellipse" || kind === "diamond"
        ? ` A ${kind} only has room for text in its middle (${kind === "ellipse" ? "71%" : "half"} of its width and height): make it bigger, shorten the text, or use a rect.` : "";
      if (!f.fits) add(n, "overflow", `text doesn't fit in ${box(b)}${fixedSize(n.style) ? ` at size=${fixedSize(n.style)}` : ""}: at ${at}px it needs about ${need.w}x${need.h}.${hint}`);
      else if (f.size < MIN_READABLE) add(n, "squeezed", `text is squeezed to ${f.size}px to fit ${box(b)}; at ${at}px it needs about ${need.w}x${need.h}.${hint}`);
    }
  }

  // a frame's title is drawn in the strip just above it
  for (const F of nodes) {
    if (!(F.n.type === "shape" && F.n.kind === "frame")) continue;
    const title: Box = { x: F.b.x, y: F.b.y - FRAME_TITLE, w: Math.min(F.b.w, textWidth(F.n.label ?? "", 14) + 8), h: FRAME_TITLE };
    for (const o of nodes) {
      if (o === F || inside(o.b, F.b)) continue;
      if (inter(o.b, title) > 4) add(o.n, "overlap", `${box(o.b)} covers the title of frame ${ref(F.n)} (drawn in the ${FRAME_TITLE}px above it, @${r(title.x)},${r(title.y)} ${r(title.w)}x${FRAME_TITLE})`);
    }
  }

  // overlaps: partial overlap of two elements (one inside the other is fine: a note on a frame, text on a box)
  const solid = nodes.filter(({ n }) => !(n.type === "shape" && (n.kind === "group")));
  for (let i = 0; i < solid.length; i++) {
    for (let j = i + 1; j < solid.length; j++) {
      const A = solid[i], B = solid[j];
      const ov = inter(A.b, B.b);
      if (!ov || inside(A.b, B.b) || inside(B.b, A.b)) continue;
      const frameA = A.n.type === "shape" && A.n.kind === "frame", frameB = B.n.type === "shape" && B.n.kind === "frame";
      if (frameA !== frameB) {
        const [f, o] = frameA ? [A, B] : [B, A];
        add(o.n, "frame", `sticks out of frame ${ref(f.n)} ${box(f.b)}: put it fully inside or fully outside`);
      } else if (ov > 0.02 * Math.min(area(A.b), area(B.b)) + 4) {
        add(B.n, "overlap", `${box(B.b)} overlaps ${ref(A.n)} ${box(A.b)}`);
      }
    }
  }

  // edges
  const byId = new Map<string, { n: ShapeNode | BoardNode; b: Box }>();
  const byLabel = new Map<string, { n: ShapeNode | BoardNode; b: Box }>();
  for (const x of nodes) {
    if ("id" in x.n && x.n.id) byId.set(x.n.id, x);
    if (x.n.type === "shape" && x.n.label) byLabel.set(x.n.label, x);
  }
  const end = (e: EdgeNode, k: "src" | "dst") => { const R = e[k]; return "id" in R ? byId.get(R.id) : byLabel.get(R.label); };
  const kindOf = (n: BoardNode) => (n.type === "shape" ? n.kind : "rect");
  for (const e of board.edges) {
    const a = end(e, "src"), z = end(e, "dst");
    if (!a || !z) continue;
    const dx = z.b.x + z.b.w / 2 - (a.b.x + a.b.w / 2), dy = z.b.y + z.b.h / 2 - (a.b.y + a.b.h / 2);
    if (!dx && !dy) continue;
    const p = borderPoint(kindOf(a.n), a.b, dx, dy), q = borderPoint(kindOf(z.n), z.b, -dx, -dy);
    const len = Math.hypot(q[0] - p[0], q[1] - p[1]);
    const name = `${ref(a.n)} ${e.kind} ${ref(z.n)}`;
    const push = (message: string) => issues.push({ id: "", line: e.line, problem: "edge", message: `${name}: ${message}` });
    if ((q[0] - p[0]) * dx + (q[1] - p[1]) * dy <= 0 || len < 8) push("the two ends touch or overlap: no room for an arrow");
    else if (e.label && textWidth(e.label, SIZES.edge) > len - 16) {
      push(`label ${JSON.stringify(e.label)} (~${r(textWidth(e.label, SIZES.edge))}px) is longer than the arrow (${r(len)}px): move the ends apart or shorten the label`);
    }
    const through = nodes.filter((x) => x !== a && x !== z && !(x.n.type === "shape" && (x.n.kind === "frame" || x.n.kind === "group")) &&
      !inside(a.b, x.b) && !inside(z.b, x.b) && crosses(p, q, x.b));
    if (through.length) push(`runs through ${through.slice(0, 3).map((x) => ref(x.n)).join(", ")}${through.length > 3 ? "…" : ""} (edges are straight, centre to centre)`);
  }
  return issues;
}
