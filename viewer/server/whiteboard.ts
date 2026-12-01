// Shared whiteboard for a live session: a list of board-syntax statements
// keyed by #id, edited by the human (viewer) and an agent through the same
// ops. Each element is merged on its own (last write wins), and every change
// is logged with its author. Lives in the dev server; saved as
// samples/live/NAME/whiteboard.json.
//
//   GET  /live/NAME/whiteboard          -> { version, text, items, log }
//   POST /live/NAME/whiteboard          <- { author, ops: [{op:"upsert", line} | {op:"delete", id}] }
//                                       -> { version, applied, errors }

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse } from "../src/board/parse";

export interface Item { id: string; kind: "node" | "edge"; line: string; author: string; v: number }
export interface LogEntry { v: number; t: number; author: string; op: "upsert" | "delete"; id: string; line?: string }
export interface Doc { version: number; w: number; h: number; items: Item[]; log: LogEntry[] }
export type Op = { op: "upsert"; line: string } | { op: "delete"; id: string };

const NODE_KINDS = new Set(["rect", "ellipse", "diamond", "note", "frame", "icon", "image"]);

export function emptyDoc(): Doc {
  return { version: 0, w: 1000, h: 700, items: [], log: [] };
}

export function render(doc: Doc): string {
  const nodes = doc.items.filter((i) => i.kind === "node").map((i) => i.line);
  const edges = doc.items.filter((i) => i.kind === "edge").map((i) => i.line);
  return [`board ${doc.w}x${doc.h}`, "", ...nodes, ...(edges.length ? ["", ...edges] : [])].join("\n") + "\n";
}

/** One statement -> what it is, or why it can't go on the whiteboard. */
export function classify(line: string): { id: string; kind: "node" | "edge"; refs: string[] } | { error: string } {
  const text = line.trim();
  if (!text || text.includes("\n")) return { error: "one statement per op" };
  const b = parse(text);
  if (b.errors.length) return { error: b.errors[0].message };
  if (b.edges.length === 1 && !b.items.length) {
    const e = b.edges[0];
    if (!("id" in e.src) || !("id" in e.dst)) return { error: "whiteboard edges connect #ids: #a -> #b" };
    const [a, z] = [e.src.id, e.dst.id];
    // one edge per pair and direction; undirected kinds don't care which end is which
    const id = e.kind === "<-" ? `${z}->${a}` : e.kind === "->" ? `${a}->${z}` : [a, z].sort().join(e.kind);
    return { id, kind: "edge", refs: [a, z] };
  }
  if (b.items.length === 1 && !b.edges.length) {
    const n = b.items[0];
    if (n.type === "text" || (n.type === "shape" && NODE_KINDS.has(n.kind))) {
      if (!n.id) return { error: 'give it an #id, e.g. rect #api "API" @100,100 200x80' };
      return { id: n.id, kind: "node", refs: [] };
    }
    return { error: `${n.type === "shape" ? n.kind : n.type} isn't supported on the whiteboard` };
  }
  return { error: "expected one shape, text or edge" };
}

/** `guard`: the doc version the author last read. Agent ops on elements the
 * human changed after that are refused, so the human's edits always win. */
export function apply(doc: Doc, author: string, ops: Op[], guard?: number): { applied: number; errors: string[] } {
  const errors: string[] = [];
  let applied = 0;
  const t = Date.now() / 1000;
  const humanSince = (id: string) =>
    guard !== undefined && doc.items.some((i) => i.id === id && i.author === "human" && i.v > guard);
  const stale = (id: string) => `#${id} was changed by the human after your last read: read the whiteboard again`;
  for (const op of ops) {
    if (op?.op === "delete") {
      if (humanSince(op.id)) { errors.push(stale(op.id)); continue; }
      const gone = doc.items.filter((i) => i.id === op.id || (i.kind === "edge" && edgeTouches(i, op.id)));
      if (!gone.length) { errors.push(`delete ${op.id}: no such element`); continue; }
      doc.items = doc.items.filter((i) => !gone.includes(i));
      doc.version++;
      for (const g of gone) doc.log.push({ v: doc.version, t, author, op: "delete", id: g.id });
      applied++;
      continue;
    }
    if (op?.op !== "upsert" || typeof op.line !== "string") {
      errors.push('ops are {"op": "upsert", "line": ...} or {"op": "delete", "id": ...}');
      continue;
    }
    const c = classify(op.line);
    if ("error" in c) { errors.push(`${op.line.trim()}: ${c.error}`); continue; }
    const known = new Set(doc.items.filter((i) => i.kind === "node").map((i) => i.id));
    const missing = c.refs.filter((r) => !known.has(r));
    if (missing.length) { errors.push(`${op.line.trim()}: no element ${missing.map((m) => "#" + m).join(", ")}`); continue; }
    const line = op.line.trim();
    if (humanSince(c.id)) { errors.push(stale(c.id)); continue; }
    const old = doc.items.find((i) => i.id === c.id);
    if (old?.kind && old.kind !== c.kind) { errors.push(`${line}: #${c.id} is already used by a ${old.kind}`); continue; }
    if (old && old.line === line) continue;  // nothing changed
    doc.version++;
    if (old) Object.assign(old, { line, author, v: doc.version });
    else doc.items.push({ id: c.id, kind: c.kind, line, author, v: doc.version });
    doc.log.push({ v: doc.version, t, author, op: "upsert", id: c.id, line });
    applied++;
  }
  return { applied, errors };
}

function edgeTouches(edge: Item, nodeId: string): boolean {
  const c = classify(edge.line);
  return !("error" in c) && c.refs.includes(nodeId);
}

/** Docs per session, loaded lazily and saved after every change. */
export class Whiteboards {
  private docs = new Map<string, Doc>();
  constructor(private root: string) {}

  private file(name: string) { return resolve(this.root, name, "whiteboard.json"); }

  /** Start a session's whiteboard as a copy of another one's (continuing a design over several calls). */
  copy(from: string, to: string) {
    const src = this.get(from);
    const doc: Doc = { ...emptyDoc(), w: src.w, h: src.h, items: src.items.map((i) => ({ ...i, v: 0 })) };
    doc.log.push({ v: 0, t: Date.now() / 1000, author: "system", op: "upsert", id: `copied from ${from}` });
    this.docs.set(to, doc);
    mkdirSync(resolve(this.root, to), { recursive: true });
    writeFileSync(this.file(to), JSON.stringify(doc, null, 1));
  }

  get(name: string): Doc {
    let doc = this.docs.get(name);
    if (!doc) {
      const f = this.file(name);
      doc = existsSync(f) ? (JSON.parse(readFileSync(f, "utf8")) as Doc) : emptyDoc();
      this.docs.set(name, doc);
    }
    return doc;
  }

  edit(name: string, author: string, ops: Op[], guard?: number) {
    const doc = this.get(name);
    const res = apply(doc, author, ops, guard);
    if (res.applied) {
      mkdirSync(resolve(this.root, name), { recursive: true });
      writeFileSync(this.file(name), JSON.stringify(doc, null, 1));
    }
    return { version: doc.version, ...res };
  }
}
