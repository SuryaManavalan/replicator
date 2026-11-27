# capture (macOS)

Live capture of a call or any window: screen frames (ScreenCaptureKit), the
call's audio (system audio, "them") and your microphone (AVAudioEngine, "me"),
each transcribed on-device. `replicator.live` turns the session into the live
board stream, with what was said merged in as `SAY` events.

Requires macOS 26 (SpeechAnalyzer) and Swift 6 (Xcode or the Command Line Tools).

```sh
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

`pipeline/replicator/mcp_server.py` is a dependency-free MCP server (stdio) that
lets any agent follow a session and work on its shared whiteboard. VS Code
picks it up from `.vscode/mcp.json`. In Copilot Chat (agent mode), run the
`/live-whiteboard` prompt (`.github/prompts/`), or just ask "connect to the
live stream of the screen capture". Claude Code: `claude mcp add replicator --
python3 pipeline/replicator/mcp_server.py`.

| tool | |
|---|---|
| `live_sessions` | sessions, recording or ended |
| `live_stream` | events after `since` (board Δ + `SAY`), long-polls up to `wait` s |
| `live_screen` | what's on screen now (`state.board`) |
| `whiteboard_read` | the shared whiteboard, each element tagged `# by human/agent` |
| `whiteboard_edit` | upsert / delete elements (board syntax, every element has an `#id`) |

The whiteboard is the right-hand pane of a `● live/…` session in the viewer
(the viewer's dev server holds it, so it must be running; saved to
`samples/live/NAME/whiteboard.json`). You and the agent edit it at the same
time; elements merge one by one, last edit wins. Your shapes, text and arrows
attached at both ends are shared; freehand strokes and loose arrows stay local.
