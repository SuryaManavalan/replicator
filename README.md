# replicator

Screenshot → whiteboard. Turns screen content into a text **board syntax** that an LLM can read and our Excalidraw-based viewer can render.

- `syntax/SPEC.md` — the board syntax (v0, iterating).
- `pipeline/` — Python: screenshot → board converter (OCR + CV), video → live event stream, synthetic sample generator, scorers.
- `samples/synthetic/` — generated `NAME.png` + ground-truth `NAME.board` pairs (and `NAME.pred.board` converter output).
- `viewer/` — React + Excalidraw: source image, live-editable syntax, rendered board, video playback.
- `testdata/` — Playwright recorder for the web test set (see `testdata/README.md`).
- `docs/CHANGES.md` — the live-call work: what is macOS-specific, what isn't, and the session format other platforms would implement.
- `capture/` — macOS live capture: a window or the display, call audio + mic, on-device transcription (see `capture/README.md`).

## Run

```sh
cd pipeline
uv run python -m replicator.convert ../samples/synthetic/01-flow.png   # screenshot -> NAME.pred.board
uv run python -m replicator.evaluate -v                               # score the converter on synthetic scenes
uv run python -m unittest discover tests                              # unit tests
uv run python -m replicator.synth                                     # regenerate synthetic samples

# video -> live board stream (writes samples/video/NAME/: frames, boards, events.log)
uv run python -m replicator.synth_video            # synthetic test recordings
uv run python -m replicator.video ../samples/video/dashboard-live.mp4 --interval 1

# viewer
cd ../viewer && npm install && npm run dev
npm run check   # parse all samples

# live: capture a call/window and follow it in the viewer (macOS 26)
capture/live.sh
```

## Live sessions (the app)

`cd viewer && npm run dev`, open http://localhost:5173. Everything happens in
the browser: the home page sets up the capture tool, **New session** picks a
window (thumbnails; call apps first) or the entire screen, and the session
workspace shows the call, its transcript and screen changes, the replica, and a
whiteboard you share with an AI agent. Panes resize and toggle (keys 1-4),
**Export** gives the transcript, whiteboard (PNG / board text), events and audio.
**Connect an agent** explains how to bring in Copilot (or any MCP client); see
`capture/README.md` for how the agent side works.

Rendering synthetic scenes needs the DejaVu fonts (`apt install fonts-dejavu-core`,
`brew install --cask font-dejavu`, or point `REPLICATOR_FONT_DIR` at a folder with them).
