# capture (macOS)

Live capture of a call or any window: screen frames (ScreenCaptureKit), the
call's audio (system audio, "them") and your microphone (AVAudioEngine, "me"),
each transcribed on-device. `replicator.live` turns the session into the live
board stream, with what was said merged in as `SAY` events.

Requires macOS 26 (SpeechAnalyzer) and Swift 6 (Xcode or the Command Line Tools).

```sh
# easiest: the viewer (cd viewer && npm run dev) → New session; or from a terminal:
capture/live.sh                          # asks: a window, or 0 for the main display
capture/live.sh --app "Microsoft Teams"  # the largest Teams window
capture/live.sh --display --duration 600
```

Then watch it in the viewer (`cd viewer && npm run dev`) as `● live/<session>`:
the frame being processed, board events and speech as they arrive, the board.

`live.sh` builds the tool, records into `samples/live/<timestamp>/` and runs
`replicator.live` on it at the same time. They can also be run separately:

```sh
swift build -c release --package-path capture
capture/.build/release/replicator-capture --list            # what can be captured
capture/.build/release/replicator-capture --window 30300 --out samples/live/demo
cd pipeline && uv run python -m replicator.live ../samples/live/demo
```

## Options

| | |
|---|---|
| *(none)* | interactive: windows are listed, `0` = main display |
| `--app NAME` / `--window ID` / `--display` | choose without asking |
| `--interval S` | at most one frame every S s (default 0.5; only when the screen changed) |
| `--max-width PX` | downscale wider frames (default 1920: OCR cost grows with pixels) |
| `--duration S` | stop after S s (default: Ctrl-C) |
| `--engine apple\|whispercpp\|none` | transcription (default `apple`: SpeechAnalyzer, on-device) |
| `--whisper-model PATH` | ggml model for `--engine whispercpp` (`brew install whisper-cpp`) |
| `--locale ID` | speech language (default `en-US`) |
| `--no-mic`, `--no-system-audio` | record less |
| `--echo-cancel` | Apple voice processing on the mic (see below) |

## Session directory

| file | |
|---|---|
| `session.json` | target, start time (`start_epoch`), `ended` (duration, once stopped) |
| `capture/NNNNNN.png`, `frames.jsonl` | screen frames, `{t, file, w, h}` |
| `them.wav`, `me.wav` | 16 kHz mono, aligned to t = 0 (silence where nothing played) |
| `transcript.jsonl` | `{speaker, t0, t1, text, engine}` per finished utterance |
| `events.log`, `state.board`, `frames/`, `boards/`, `steps.json` | written by `replicator.live` |

All times are seconds since the session started, one clock for screen and both audio tracks.

## Notes

- **Permissions**: Screen & System Audio Recording and Microphone, granted to the app
  that runs the tool (your terminal or VS Code). macOS asks the first time.
- **System audio is display-wide** even when one window is captured: call apps
  often play audio from a helper process a window filter would miss.
- **Speakers vs headphones**: on speakers the mic hears the call too.
  `replicator.live` drops mic lines that echo a "them" line (same words, or the
  same time span and similar words). `--echo-cancel` removes the echo at the
  source instead, but it ducks the call's volume and wasn't verified with a
  live voice, so it's off by default. Headphones avoid the issue entirely.
- **Consent**: this records a call outside the call app's own recording notice:
  tell the other participants.
- **Other engines**: WhisperKit would be another `TranscriptionEngine`
  (Engines.swift). Its models come from Hugging Face, as do whisper.cpp's.

## Agent on the call (MCP)

`pipeline/replicator/mcp_server.py` is a dependency-free MCP server (stdio).
VS Code loads it from `.vscode/mcp.json`; in Copilot Chat (agent mode) send
`/live-whiteboard`, or just "connect to the live stream of the screen capture".
Claude Code: `claude mcp add replicator -- python3 pipeline/replicator/mcp_server.py`.

| tool | |
|---|---|
| `live_status` | the current call (recording / ended / interrupted), recent ones, the user's controls, what to do next |
| `live_stream` | what happened since the agent last looked: messages from the user, screen Δ, `SAY` lines; long-polls |
| `live_screen` | the screen now (`state.board`) |
| `whiteboard_read` / `whiteboard_edit` | the shared whiteboard (board syntax, `#id`s, `# by human/agent`) |
| `agent_note` | a note, question or end-of-call summary, shown in the session's Activity |

The agent never manages session names or cursors:

- **Which call**: tools default to the call being recorded, else the newest.
  Before any call starts, `live_stream` waits for one.
- **Drops**: the agent's cursor is kept in the session (`agent.json`). A
  restarted or reconnected agent calls `live_stream` and continues; if it missed
  a lot it gets a digest (everything said + the screen now) instead of raw deltas.
  The viewer shows its presence (connected / disconnected N min ago, and a
  resume prompt to paste).
- **End of call**: replies say so and ask for a summary. A later call (another
  day, same chat) is picked up by the next `live_stream`; naming an old
  session points to the new one. A new session can continue a previous whiteboard.
- **The human stays in charge**: from the viewer they can pause the agent, make
  the whiteboard read-only for it, or message it (delivered first on its next
  look). Agent edits to elements the human changed since the agent's last read
  are refused, so human edits always win.
- **Crashes**: sessions record the capture's pid; a dead capture shows as
  *interrupted*, and the board stream stops following it.

Per session: `agent.json` (presence, cursor; written by the MCP server),
`control.json` (pause, read-only, messages; written by the viewer),
`agent-notes.jsonl`, `whiteboard.json`. The whiteboard lives in the viewer's
dev server, which must be running. Shared from the canvas: shapes, text, and
arrows attached at both ends; freehand strokes and loose arrows stay local.
