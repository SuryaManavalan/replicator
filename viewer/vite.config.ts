import { defineConfig, type ViteDevServer } from "vite";
import react from "@vitejs/plugin-react";
import { createReadStream, existsSync, readdirSync, statSync, watch } from "node:fs";
import { extname, resolve, sep } from "node:path";

const samples = resolve(__dirname, "../samples");
const live = resolve(samples, "live");

/** Live capture sessions (samples/live/NAME, written while recording) are
 * served as plain files the page polls: /live/sessions lists them,
 * /live/NAME/<file> serves a file. Never cached: they change every second. */
function liveSessions() {
  const types: Record<string, string> = {
    ".json": "application/json", ".png": "image/png", ".log": "text/plain; charset=utf-8",
    ".board": "text/plain; charset=utf-8", ".jsonl": "text/plain; charset=utf-8",
  };
  return {
    name: "live-sessions",
    configureServer(server: ViteDevServer) {
      server.middlewares.use("/live", (req, res) => {
        const path = decodeURIComponent((req.url ?? "/").split("?")[0]);
        res.setHeader("Cache-Control", "no-store");
        if (path === "/sessions") {
          const names = existsSync(live)
            ? readdirSync(live).filter((n) => existsSync(resolve(live, n, "session.json"))).sort()
            : [];
          res.setHeader("Content-Type", "application/json");
          res.end(JSON.stringify(names));
          return;
        }
        const file = resolve(live, "." + path);
        if (!file.startsWith(live + sep) || !existsSync(file) || !statSync(file).isFile()) {
          res.statusCode = 404;
          res.end();
          return;
        }
        res.setHeader("Content-Type", types[extname(file)] ?? "application/octet-stream");
        createReadStream(file).pipe(res);
      });
    },
  };
}

/** samples/ is outside the viewer root, so Vite doesn't watch it. Watch it
 * ourselves, but only for *finished* outputs (a video's steps.json is written
 * once at the end of its run; still boards), and debounce: a pipeline run
 * writes frames every second and must not trigger a reload storm. The page
 * is told and shows a reload button; it never reloads by itself. */
function watchSamples() {
  return {
    name: "watch-samples",
    configureServer(server: ViteDevServer) {
      let timer: NodeJS.Timeout | undefined;
      watch(samples, { recursive: true }, (_event, file) => {
        if (!file || file.startsWith("live" + sep)) return; // live sessions are polled, not reloaded
        // Vite caches every imported file as a module; samples/ is outside its
        // own watcher, so drop the stale copy of anything that changed.
        for (const mod of server.moduleGraph.getModulesByFile(resolve(samples, file)) ?? []) {
          server.moduleGraph.invalidateModule(mod);
        }
        const finished = /steps\.json$/.test(file) || (/\.board$/.test(file) && !/\/boards\//.test(file));
        if (!finished) return;
        clearTimeout(timer);
        timer = setTimeout(() => {
          // Never reload under the user: mark App stale (so a reload picks up
          // new files) and tell the page, which offers a reload button.
          const mod = server.moduleGraph.getModuleById(resolve(__dirname, "src/App.tsx"));
          if (mod) server.moduleGraph.invalidateModule(mod);
          server.ws.send({ type: "custom", event: "samples-changed" });
        }, 3000);
      });
    },
  };
}

export default defineConfig({
  plugins: [react(), watchSamples(), liveSessions()], // marks the sample list stale; the page picks it up on reload
  define: { "process.env.IS_PREACT": JSON.stringify("false") },
  server: {
    fs: { allow: [".."] }, // samples/ lives outside viewer/
    watch: { ignored: [samples + "/**"] },
  },
});
