// The viewer's dev server is the app's backend: it starts and stops capture
// sessions (so nobody runs scripts in a terminal), serves live sessions to the
// page, holds the shared whiteboards and relays the human's controls to the
// agent (control.json, read by the MCP server).
//
//   GET    /api/health                   capture tool built? python? building?
//   POST   /api/build                    build the capture tool (swift build)
//   GET    /api/targets                  windows + main display, with thumbnails
//   GET    /api/thumbs/FILE              a thumbnail
//   GET    /api/sessions                 sessions: title, status, agent presence, controls
//   POST   /api/sessions                 start one {target:{kind,id}, title, engine, mic, systemAudio, interval, whiteboardFrom}
//   POST   /api/sessions/NAME/stop       stop recording
//   PATCH  /api/sessions/NAME            {title}
//   DELETE /api/sessions/NAME            delete an ended session
//   POST   /api/sessions/NAME/control    {paused?, read_only?, message?}  (to the agent)
//   GET    /live/sessions, /live/NAME/FILE, GET|POST /live/NAME/whiteboard

import { spawn, type ChildProcess } from "node:child_process";
import {
  appendFileSync, createReadStream, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { tmpdir } from "node:os";
import { extname, resolve, sep } from "node:path";
import type { ViteDevServer } from "vite";
import { checkBoard } from "../src/board/layout";
import { parse } from "../src/board/parse";
import { render, Whiteboards } from "./whiteboard";

const repo = resolve(__dirname, "../..");
const live = resolve(repo, "samples/live");
const captureDir = resolve(repo, "capture");
const captureBin = resolve(captureDir, ".build/release/replicator-capture");
const thumbs = resolve(tmpdir(), "replicator-thumbs");
const NAME = /^[\w.-]+$/;

const TYPES: Record<string, string> = {
  ".json": "application/json", ".png": "image/png", ".log": "text/plain; charset=utf-8", ".wav": "audio/wav",
  ".board": "text/plain; charset=utf-8", ".jsonl": "text/plain; charset=utf-8", ".md": "text/markdown; charset=utf-8",
};

function readJson<T>(file: string, fallback: T): T {
  try { return JSON.parse(readFileSync(file, "utf8")) as T; } catch { return fallback; }
}

function writeJson(file: string, data: unknown) {
  writeFileSync(file, JSON.stringify(data, null, 1));
}

function alive(pid: unknown): boolean {
  if (typeof pid !== "number") return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

function python(): string[] | null {
  const venv = resolve(repo, "pipeline/.venv/bin/python");
  if (existsSync(venv)) return [venv];
  for (const uv of [process.env.UV, "/opt/homebrew/bin/uv", resolve(process.env.HOME ?? "", ".local/bin/uv"),
    resolve(process.env.HOME ?? "", ".local/uv-venv/bin/uv")]) {
    if (uv && existsSync(uv)) return [uv, "run", "python"];
  }
  return null;
}

function status(dir: string): "recording" | "ended" | "interrupted" | "starting" {
  const info = readJson<{ ended?: number | null; pid?: number }>(resolve(dir, "session.json"), {});
  if (!existsSync(resolve(dir, "session.json"))) return "starting";
  if (info.ended != null) return "ended";
  if (info.pid !== undefined) return alive(info.pid) ? "recording" : "interrupted";
  const f = resolve(dir, "frames.jsonl");
  return existsSync(f) && Date.now() - statSync(f).mtimeMs < 30_000 ? "recording" : "interrupted";
}

/** Session time of the last captured frame (how long an interrupted session really ran). */
function lastFrame(dir: string): number {
  try {
    const lines = readFileSync(resolve(dir, "frames.jsonl"), "utf8").trim().split("\n");
    return Number(JSON.parse(lines[lines.length - 1]).t) || 0;
  } catch { return 0; }
}

function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((ok, fail) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => { try { ok(s ? JSON.parse(s) : {}); } catch (e) { fail(e); } });
  });
}

function send(res: ServerResponse, code: number, data: unknown) {
  res.statusCode = code;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "no-store");
  res.end(JSON.stringify(data));
}

function stamp(): string {
  const d = new Date(), p = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

export function liveApi() {
  const boards = new Whiteboards(live);
  const children = new Map<string, { capture: ChildProcess; follow?: ChildProcess }>();
  let build: { proc: ChildProcess; log: string } | null = null;
  let lastBuildLog = "";

  const run = (cmd: string, args: string[], opts: { cwd?: string } = {}) =>
    new Promise<{ code: number; out: string; err: string }>((ok) => {
      const p = spawn(cmd, args, { cwd: opts.cwd });
      let out = "", err = "";
      p.stdout.on("data", (d) => (out += d));
      p.stderr.on("data", (d) => (err += d));
      p.on("error", (e) => ok({ code: -1, out, err: err + String(e) }));
      p.on("close", (code) => ok({ code: code ?? -1, out, err }));
    });

  function sessionInfo(name: string) {
    const dir = resolve(live, name);
    const info = readJson<Record<string, unknown>>(resolve(dir, "session.json"), {});
    const meta = readJson<{ title?: string }>(resolve(dir, "meta.json"), {});
    const agent = readJson<Record<string, unknown>>(resolve(dir, "agent.json"), {});
    const control = readJson<Record<string, unknown>>(resolve(dir, "control.json"), {});
    const st = status(dir);
    const start = Number(info.start_epoch ?? 0);
    const target = (info.target ?? {}) as Record<string, unknown>;
    return {
      name, status: st, start,
      title: meta.title ?? (info.title as string) ?? (target.app as string) ?? name,
      duration: info.ended != null ? Number(info.ended) : st === "interrupted" ? lastFrame(dir) : start ? Date.now() / 1000 - start : 0,
      target, engine: info.engine, speakers: info.speakers,
      agent: { client: agent.client, last_seen: agent.last_seen, last_tool: agent.last_tool, cursor: agent.cursor },
      control: { paused: !!control.paused, read_only: !!control.read_only },
    };
  }

  const routes = async (req: IncomingMessage, res: ServerResponse): Promise<boolean> => {
    const url = new URL(req.url ?? "/", "http://x");
    const path = decodeURIComponent(url.pathname);
    const m = req.method ?? "GET";

    if (path === "/api/health") {
      send(res, 200, {
        platform: process.platform, captureBuilt: existsSync(captureBin), building: !!build,
        buildLog: (build?.log ?? lastBuildLog).slice(-3000), python: !!python(),
        swift: existsSync("/usr/bin/swift") || existsSync("/Library/Developer/CommandLineTools/usr/bin/swift"),
      });
      return true;
    }
    if (path === "/api/build" && m === "POST") {
      if (!build) {
        const proc = spawn("swift", ["build", "-c", "release"], { cwd: captureDir });
        build = { proc, log: "" };
        const add = (d: Buffer) => { if (build) build.log += d.toString(); };
        proc.stdout.on("data", add);
        proc.stderr.on("data", add);
        proc.on("close", (code) => { lastBuildLog = (build?.log ?? "") + `\n(exit ${code})`; build = null; });
      }
      send(res, 202, { building: true });
      return true;
    }
    if (path === "/api/targets") {
      if (!existsSync(captureBin)) { send(res, 409, { error: "the capture tool isn't built yet" }); return true; }
      rmSync(thumbs, { recursive: true, force: true });
      const r = await run(captureBin, ["--list", "--json", "--thumbnails", thumbs]);
      if (r.code !== 0) {
        const denied = /declined|TCC|not authorized|-3801/i.test(r.err);
        send(res, 500, {
          error: denied
            ? "Screen recording isn't allowed. System Settings → Privacy & Security → Screen & System Audio Recording: turn on the app this viewer was started from (Terminal or VS Code), then restart it."
            : r.err.trim() || "listing windows failed",
          permission: denied,
        });
        return true;
      }
      const v = Date.now();
      const list = (JSON.parse(r.out) as Record<string, unknown>[]).map((t) => {
        const f = `${t.kind}-${t.id}.png`;
        return { ...t, thumb: existsSync(resolve(thumbs, f)) ? `/api/thumbs/${f}?v=${v}` : null };
      });
      send(res, 200, list);
      return true;
    }
    const th = path.match(/^\/api\/thumbs\/([\w.-]+\.png)$/);
    if (th) {
      const f = resolve(thumbs, th[1]);
      if (!existsSync(f)) { res.statusCode = 404; res.end(); return true; }
      res.setHeader("Content-Type", "image/png");
      createReadStream(f).pipe(res);
      return true;
    }
    if (path === "/api/sessions" && m === "GET") {
      const names = existsSync(live) ? readdirSync(live).filter((n) => NAME.test(n) && !n.startsWith(".") &&
        (existsSync(resolve(live, n, "session.json")) || children.has(n))) : [];
      send(res, 200, names.map(sessionInfo).sort((a, b) => b.start - a.start));
      return true;
    }
    if (path === "/api/sessions" && m === "POST") {
      const b = await body(req);
      const target = b.target as { kind?: string; id?: number } | undefined;
      if (!target || (target.kind !== "display" && target.kind !== "window")) { send(res, 400, { error: "target {kind, id}" }); return true; }
      if (!existsSync(captureBin)) { send(res, 409, { error: "build the capture tool first" }); return true; }
      const py = python();
      if (!py) { send(res, 409, { error: "the Python pipeline isn't set up: cd pipeline && uv sync" }); return true; }
      const name = stamp();
      const dir = resolve(live, name);
      mkdirSync(dir, { recursive: true });
      const args = ["--out", dir, ...(target.kind === "display" ? ["--display"] : ["--window", String(target.id)])];
      if (typeof b.title === "string" && b.title.trim()) args.push("--title", b.title.trim().slice(0, 120));
      if (typeof b.engine === "string" && ["apple", "none"].includes(b.engine)) args.push("--engine", b.engine);
      if (b.mic === false) args.push("--no-mic");
      if (b.systemAudio === false) args.push("--no-system-audio");
      if (typeof b.interval === "number" && b.interval >= 0.25 && b.interval <= 5) args.push("--interval", String(b.interval));
      if (typeof b.title === "string" && b.title.trim()) writeJson(resolve(dir, "meta.json"), { title: b.title.trim() });
      writeJson(resolve(dir, "control.json"), { paused: false, read_only: false, inbox: [] });
      if (typeof b.whiteboardFrom === "string" && NAME.test(b.whiteboardFrom) && existsSync(resolve(live, b.whiteboardFrom))) {
        boards.copy(b.whiteboardFrom, name);
      }
      const log = resolve(dir, "capture.log");
      const capture = spawn(captureBin, args, { cwd: repo });
      capture.stderr.on("data", (d) => appendFileSync(log, d));
      capture.stdout.on("data", (d) => appendFileSync(log, d));
      const entry: { capture: ChildProcess; follow?: ChildProcess } = { capture };
      children.set(name, entry);
      capture.on("close", () => {
        // the board stream finishes on its own once session.json says ended
        setTimeout(() => children.delete(name), 120_000);
      });
      // wait until it is really recording (permissions, speech model download), or failed
      const t0 = Date.now();
      while (!existsSync(resolve(dir, "session.json")) && capture.exitCode === null && Date.now() - t0 < 60_000) {
        await new Promise((r) => setTimeout(r, 200));
      }
      if (capture.exitCode !== null && !existsSync(resolve(dir, "session.json"))) {
        const err = existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").slice(-3).join("\n") : "capture failed";
        rmSync(dir, { recursive: true, force: true });
        children.delete(name);
        send(res, 500, { error: /declined|TCC|-3801/i.test(err)
          ? "Screen recording isn't allowed for the app this viewer runs in (System Settings → Privacy & Security → Screen & System Audio Recording)."
          : err });
        return true;
      }
      const follow = spawn(py[0], [...py.slice(1), "-m", "replicator.live", dir], { cwd: resolve(repo, "pipeline") });
      follow.stdout.on("data", () => {});
      follow.stderr.on("data", (d) => appendFileSync(resolve(dir, "live.log"), d));
      entry.follow = follow;
      send(res, 201, sessionInfo(name));
      return true;
    }
    const sm = path.match(/^\/api\/sessions\/([\w.-]+)(?:\/(stop|control))?$/);
    if (sm && NAME.test(sm[1])) {
      const [, name, action] = sm;
      const dir = resolve(live, name);
      if (!existsSync(dir)) { send(res, 404, { error: "no such session" }); return true; }
      if (action === "stop" && m === "POST") {
        appendFileSync(resolve(dir, "capture.log"), `[viewer] stop requested at ${new Date().toISOString()}\n`);
        const c = children.get(name)?.capture;
        const pid = c && c.exitCode === null ? c.pid : readJson<{ pid?: number }>(resolve(dir, "session.json"), {}).pid;
        if (pid && alive(pid)) process.kill(pid, "SIGINT");
        send(res, 200, { stopping: !!pid });
        return true;
      }
      if (action === "control" && m === "POST") {
        const b = await body(req);
        const file = resolve(dir, "control.json");
        const c = readJson<{ paused?: boolean; read_only?: boolean; inbox?: { id: string; t: number; text: string; epoch: number }[] }>(file, {});
        if (typeof b.paused === "boolean") c.paused = b.paused;
        if (typeof b.read_only === "boolean") c.read_only = b.read_only;
        if (typeof b.message === "string" && b.message.trim()) {
          const start = readJson<{ start_epoch?: number }>(resolve(dir, "session.json"), {}).start_epoch ?? Date.now() / 1000;
          c.inbox = [...(c.inbox ?? []), { id: `m${Date.now()}`, t: Math.max(0, Date.now() / 1000 - start), epoch: Date.now() / 1000, text: b.message.trim().slice(0, 2000) }];
        }
        writeJson(file, c);
        send(res, 200, c);
        return true;
      }
      if (!action && m === "PATCH") {
        const b = await body(req);
        if (typeof b.title === "string") writeJson(resolve(dir, "meta.json"), { ...readJson(resolve(dir, "meta.json"), {}), title: b.title.trim().slice(0, 120) });
        send(res, 200, sessionInfo(name));
        return true;
      }
      if (!action && m === "DELETE") {
        if (status(dir) === "recording") { send(res, 409, { error: "stop it first" }); return true; }
        rmSync(dir, { recursive: true, force: true });
        send(res, 200, { deleted: name });
        return true;
      }
    }

    // ---- live session files + whiteboards
    if (path === "/live/sessions") {
      const names = existsSync(live) ? readdirSync(live).filter((n) => existsSync(resolve(live, n, "session.json"))).sort() : [];
      send(res, 200, names);
      return true;
    }
    // the whiteboard as the human sees it: a PNG the viewer uploads after each change
    const snap = path.match(/^\/live\/([\w.-]+)\/whiteboard\/snapshot$/);
    if (snap && m === "POST" && existsSync(resolve(live, snap[1]))) {
      const chunks: Buffer[] = [];
      let size = 0;
      req.on("data", (c: Buffer) => { size += c.length; if (size < 20_000_000) chunks.push(c); });
      await new Promise((ok) => req.on("end", ok));
      const dir = resolve(live, snap[1]);
      writeFileSync(resolve(dir, ".whiteboard.png.tmp"), Buffer.concat(chunks));
      renameSync(resolve(dir, ".whiteboard.png.tmp"), resolve(dir, "whiteboard.png"));
      writeJson(resolve(dir, "whiteboard.png.json"), { version: Number(url.searchParams.get("v") ?? 0), epoch: Date.now() / 1000 });
      send(res, 200, { ok: true });
      return true;
    }
    const wb = path.match(/^\/live\/([\w.-]+)\/whiteboard$/);
    if (wb) {
      if (m === "GET") {
        const doc = boards.get(wb[1]);
        const text = render(doc);
        send(res, 200, { version: doc.version, text, items: doc.items, log: doc.log.slice(-200), issues: checkBoard(parse(text)) });
        return true;
      }
      if (m === "POST") {
        try {
          const { author, ops, guard_version } = await body(req) as { author?: unknown; ops?: unknown; guard_version?: unknown };
          if (typeof author !== "string" || !Array.isArray(ops)) throw new Error("expected {author, ops: [...]}");
          if (author !== "human") {  // the human's controls bind the agent here too, not only in the MCP server
            const c = readJson<{ paused?: boolean; read_only?: boolean }>(resolve(live, wb[1], "control.json"), {});
            if (c.paused || c.read_only) { send(res, 423, { error: c.paused ? "paused by the user" : "the whiteboard is read-only" }); return true; }
          }
          send(res, 200, boards.edit(wb[1], author.slice(0, 40), ops, typeof guard_version === "number" ? guard_version : undefined));
        } catch (e) {
          send(res, 400, { error: String(e instanceof Error ? e.message : e) });
        }
        return true;
      }
      send(res, 405, { error: "GET or POST" });
      return true;
    }
    if (path.startsWith("/live/")) {
      const file = resolve(live, "." + path.slice(5));
      if (!file.startsWith(live + sep)) { res.statusCode = 404; res.end(); return true; }
      if (!existsSync(file) || !statSync(file).isFile()) {
        // files a session gains over time: "nothing yet", not an error, so polling stays quiet
        res.statusCode = /\/(steps\.json|events\.log|agent-notes\.jsonl|control\.json|transcript\.jsonl|state\.board)$/.test(file) ? 204 : 404;
        res.end();
        return true;
      }
      res.setHeader("Cache-Control", "no-store");
      res.setHeader("Content-Type", TYPES[extname(file)] ?? "application/octet-stream");
      createReadStream(file).pipe(res);
      return true;
    }
    return false;
  };

  return {
    name: "live-api",
    configureServer(server: ViteDevServer) {
      server.middlewares.use((req, res, next) => {
        const p = req.url ?? "";
        if (!p.startsWith("/api/") && !p.startsWith("/live/")) return next();
        routes(req, res).then((handled) => { if (!handled) send(res, 404, { error: "not found" }); })
          .catch((e) => send(res, 500, { error: String(e) }));
      });
      // stopping the viewer stops its recordings cleanly (they'd keep running otherwise)
      const stopAll = () => {
        for (const { capture } of children.values()) if (capture.exitCode === null) capture.kill("SIGINT");
      };
      server.httpServer?.on("close", stopAll);
      process.once("SIGINT", stopAll);
      process.once("SIGTERM", stopAll);
    },
  };
}
