// Parse every sample .board and report errors. Usage: npm run check
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parse, type BoardNode } from "../src/board/parse";
import { checkBoard, labelArea, shapeFor, shapeLabel } from "../src/board/layout";

// not import.meta.dirname: that needs Node >= 20.11
const dir = join(dirname(fileURLToPath(import.meta.url)), "../../samples/synthetic");
let failed = false;
for (const f of readdirSync(dir).filter((f) => f.endsWith(".board")).sort()) {
  const b = parse(readFileSync(join(dir, f), "utf8"));
  const count = (ns: BoardNode[]): number => ns.reduce((s, n) => s + 1 + (n.type === "shape" ? count(n.children) : 0), 0);
  console.log(`${f}: ${count(b.items)} nodes, ${b.edges.length} edges, ${b.errors.length} errors`);
  for (const e of b.errors) console.log(`  line ${e.line}: ${e.message}`);
  if (b.errors.length) failed = true;
}

// the layout contract (src/board/layout.ts): what an agent is told is what renders
const expect = (ok: boolean, what: string) => { if (!ok) { console.log(`  FAIL layout: ${what}`); failed = true; } };
const one = (src: string) => parse(src).items[0] as Extract<BoardNode, { type: "shape" }>;
for (const k of ["rect", "ellipse", "diamond"]) {
  const a = labelArea(k, 200, 100), s = shapeFor(k, a.w, a.h);
  expect(Math.abs(s.w - 200) <= 1 && Math.abs(s.h - 100) <= 1, `shapeFor inverts labelArea for ${k}`);
}
const d = one('diamond #d "Check inventory levels" @0,0 120x60');
expect(shapeLabel(d, { w: 120, h: 60 }, false).size < 11, "a long label squeezes in a small diamond");
const bad = checkBoard(parse([
  'diamond #d "Check inventory levels" @0,0 120x60',
  'rect #a "A" @300,0 100x60', 'rect #b "B" @300,40 100x60',
  'frame #f "Section" @0,200 300x200', 'rect #c "C" @250,250 100x60',
  'rect #x "X" @0,500 80x40', 'rect #m "M" @150,500 80x40', 'rect #y "Y" @300,500 80x40',
  '#x -> #y', 'rect #p "P" @0,700 80x40', 'rect #q "Q" @140,700 80x40', '#p -> #q : "network address translation"',
].join("\n")));
const has = (p: string, id: string) => bad.some((i) => i.problem === p && i.message.includes(`#${id}`));
expect(has("squeezed", "d"), "squeezed text reported");
expect(has("overlap", "b"), "overlap reported");
expect(has("frame", "c"), "sticking out of a frame reported");
expect(bad.some((i) => i.problem === "edge" && /longer than the arrow/.test(i.message)), "edge label too long reported");
expect(bad.some((i) => i.problem === "edge" && /runs through #m/.test(i.message)), "edge through a shape reported");
const good = checkBoard(parse('frame #f "S" @0,40 480x300\nrect #a "API" @20,70 160x60\nrect #b "DB" @300,70 160x60\n#a -> #b : "SQL"\nnote #n "A short note." @20,160 440x60'));
expect(good.length === 0, `a clean board has no problems (got: ${good.map((i) => i.message).join("; ")})`);
console.log(failed ? "layout contract: FAILED" : "layout contract: ok");

process.exit(failed ? 1 : 0);
