# Changes: live calls, a shared whiteboard, agents

This branch turns replicator from "convert a screenshot or a recording" into a
live tool: watch a call or a window, transcribe it, keep a structured replica of
what's on screen, and build a whiteboard from it together with an AI agent. It
also fixes bugs found while reviewing the existing pipeline.

Everything is split in two:

- **Platform-specific** code captures the screen and audio. Only macOS exists
  today (`capture/`).
- **Platform-independent** code is everything else: the board syntax, the
  pipeline, the agent server and the viewer. It never talks to the capture tool
  directly, only through the **session directory** (below). A Windows or Linux
  capture tool that writes the same directory works with all of it unchanged.

## The contract between them: the session directory

One directory per session, `samples/live/<name>/`. All times are seconds since
the session started, on one clock shared by the screen and both audio tracks.

| file | written by | content |
|---|---|---|
| `session.json` | capture | `start_epoch`, `target` `{kind: window\|display, id, app, title, size}`, `title`, `speakers` (`them`, `me`), `engine`, `pid` of the capture process, `ended` (duration, or `null` while recording) |
| `capture/NNNNNN.png`, `frames.jsonl` | capture | screen frames (only when the screen changed), one `{t, file, w, h}` line per frame |
| `them.wav`, `me.wav` | capture | 16 kHz mono: the call's audio and the microphone, padded with silence so they line up with `t` |
| `transcript.jsonl` | capture | one `{speaker, t0, t1, text, engine}` line per finished utterance |
| `frames/`, `boards/`, `steps.json`, `state.board`, `events.log` | `replicator.live` | processed frames, the board per frame, the current board, and the event stream (KEY / Δ / SAY) |
| `whiteboard.json`, `whiteboard.png` | viewer server | the shared whiteboard and a picture of it |
| `agent.json`, `agent-notes.jsonl` | MCP server | agent presence and cursor; its notes and summary |
| `control.json`, `meta.json` | viewer server | the human's controls for the agent (pause, read-only, messages); title |

A capture tool on another platform must:

- write `session.json` first, with `ended: null` and its `pid`, and set `ended`
  when it stops;
- append to `frames.jsonl` and `transcript.jsonl` one complete line at a time;
- stop cleanly on SIGINT (Ctrl-C);
- accept the same command-line options the viewer server passes:
  `--list --json --thumbnails DIR`, `--window ID | --display`, `--out DIR`,
  `--title`, `--interval`, `--engine`, `--no-mic`, `--no-system-audio`.

---

## Platform-specific: macOS capture (`capture/`)

A Swift command-line tool, `replicator-capture`. Needs macOS 26 and Swift 6.

- **Screen**: ScreenCaptureKit, either one window or the whole display.
  Frames are written at most every `--interval` seconds (default 0.5), and only
  when the screen changed. They are downscaled above `--max-width` (default
  1920), because OCR cost grows with the pixel count.
- **The call's audio ("them")**: ScreenCaptureKit system audio, always taken
  from the whole display, even when capturing one window, because call apps
  often play audio from a helper process. The tool's own audio is excluded.
- **Microphone ("me")**: AVAudioEngine. Apple's echo cancellation
  (`--echo-cancel`) is off by default: it turns the call's volume down. On
  speakers, echoes are removed later instead (see `replicator.live`).
- **Transcription**: SpeechAnalyzer + SpeechTranscriber, on-device, one
  instance per speaker (default). `--engine whispercpp` uses `whisper-cli`
  with a ggml model; `--engine none` records audio only. Engines share one
  interface (`TranscriptionEngine`), so WhisperKit could be added as another.
- **Picking what to capture**: run without options, it lists the windows and
  asks for one (`0` = main display). `--list --json --thumbnails DIR` gives
  the same list as JSON with PNG thumbnails, which the viewer's picker uses.
- **`capture/live.sh`**: one command that builds the tool, records, and runs
  `replicator.live` alongside. The viewer has made this optional.
- **Permissions**: Screen & System Audio Recording and Microphone, granted to
  the app that launches the tool (Terminal, or VS Code if it starts the viewer).

Fixed along the way:
- In the release build, Ctrl-C and the viewer's Stop button did nothing. The
  optimizer freed the signal handlers early.
- Microphone timestamps jitter, which made the speech engine reject audio.
  Buffers that are nearly contiguous are now treated as contiguous.

### macOS-specific parts outside `capture/`

- **`viewer/server/api.ts`**, the routes that drive the capture tool:
  - `/api/build` runs `swift build`;
  - `/api/targets` runs `--list --json`;
  - `POST /api/sessions` starts a recording;
  - `/stop` sends SIGINT;
  - `/api/health` reports the Swift and macOS status.

  On another OS these need that platform's tool and build step.
- **The New session dialog** recognises call apps by name (Teams, Zoom, Meet …)
  and hides Teams' sharing-indicator window. The names are the same on
  Windows; the helper-window rules may differ.

### Porting notes (Windows / Linux)

- Screen and window capture: Windows Graphics Capture on Windows;
  PipeWire / xdg-desktop-portal on Linux.
- The call's audio: WASAPI loopback on Windows; a PipeWire or PulseAudio
  monitor source on Linux.
- Transcription: whisper.cpp runs everywhere. The Swift engine interface shows
  the shape a new engine needs.
- **Process liveness**: both `live.py` and `mcp_server.py` call
  `os.kill(pid, 0)`. On Windows signal 0 is `CTRL_C_EVENT`, which would stop
  the capture instead of checking it. Replace it with a platform check there
  (e.g. `psutil.pid_exists`), and likewise `process.kill(pid, 0)` in `api.ts`.
- Stop: the viewer sends SIGINT. On Windows, use a stop file or a named event.

---

## Platform-independent

### Pipeline (`pipeline/replicator/`)

**Review fixes:**
- **`video.py`**: a change could be dropped from the stream. When the first
  frame had a glitch and the confirming frame showed something new, the
  confirming frame was committed, so the new change was never announced. The
  decision is now `confirm_change()`, which keeps one invariant: the committed
  board is exactly what consumers were told. The frame loop is now
  `run_frames(grab, duration, …)`, so video files and live sessions share it.
  The sample videos give the same events as before.
- **`diff.py`**:
  - code without line numbers no longer gets invented ones, and a changed line
    is reported as `~ old -> new`;
  - edges between unlabelled shapes are now reported, matched by label, or
    else by kind and position.
- **`synth.py`**: finds the DejaVu fonts on macOS and Linux, through
  matplotlib, or via `$REPLICATOR_FONT_DIR`. Before, `evaluate` crashed
  anywhere but Linux.

**Live sessions (`live.py`)**: follows a session directory while it's being
recorded:
- runs the board loop on its frames, skipping ahead rather than falling behind
  real time;
- merges speech into the event stream as `@mm:ss SAY them|me "…"`;
- removes mic lines that echo the call (same words at the same time, or a
  sentence the call audio split in two);
- stops when the capture ends, or when its process dies.

**Agent server (`mcp_server.py`)**: MCP over stdio, standard library only, so
Copilot, Claude Code or any MCP client can be the agent. There is no agent
backend of our own.

| tool | |
|---|---|
| `live_status` | the current call (recording / ended / interrupted), recent ones, the human's controls, what to do next |
| `live_stream` | what happened since the agent last looked: the human's messages first, screen changes, speech. Waits up to 55 s |
| `live_screen` | the screen now |
| `whiteboard_read` / `whiteboard_edit` | the shared whiteboard (each element marked by human or by agent), with its layout problems |
| `whiteboard_view` | a picture of the whiteboard as the human sees it, plus its layout problems |
| `agent_note` | a note, question or end-of-call summary, shown in the session's Activity |

How the agent's session lifecycle works:
- Tools default to the call being recorded. Before any call has started,
  `live_stream` waits for one; when a call ends, it says so and asks for a
  summary. A later call is picked up by the same chat.
- The agent's cursor is saved in the session folder, so an agent that drops
  out or restarts continues where it stopped. If it is far behind, it gets a
  digest instead of every change.
- Agent edits to elements the human changed after the agent last read the
  board are refused, so human edits always win. Pause and read-only are
  enforced both here and in the viewer server.

Set up for VS Code in `.vscode/mcp.json`. The `/live-whiteboard` prompt
(`.github/prompts/`) is the "follow the call and build the board" loop.

### Board syntax (`syntax/SPEC.md`, `viewer/src/board/`)

- New kinds: `note` (a sticky note for explanations) and `frame` (a titled
  section that holds what lies inside it). Text can carry an `#id`. `[size=N]`
  fixes a font size. Ids may start with a digit.
- New event: `SAY them|me "…"` in the live event stream.
- **The layout contract (`layout.ts`)** defines exactly how a board renders,
  using measured font widths:
  - text wraps and shrinks to fit its box, and nothing renders outside the box;
  - the room a label gets depends on the shape: an ellipse has about 71 % of
    its width and height, a diamond half;
  - edges are straight lines between the shapes' centres.

  The renderer uses this file, so shapes are no longer stretched to fit their
  text. That was the cause of the distorted diamonds and ellipses, and of
  boxes appearing away from where the agent put them.
  `checkBoard` lists what a reader would see wrong (squeezed or overflowing
  text, overlaps, frame problems, edge labels longer than their arrow, edges
  through shapes), each with a size that fixes it. The agent sees this list
  after every edit.
- `fromExcalidraw.ts` turns the human's canvas edits back into board
  statements, keeping kind, styles and the original unwrapped text.

### Viewer: the app (`viewer/`)

The whole workflow runs in the browser, so the terminal is no longer needed.
The parts that start a recording are macOS-only (above); the rest isn't.

- **Shell**:
  - a sidebar of live and recent sessions, with recording status and agent
    presence;
  - a home page with a setup checklist, including "Build it" for the capture
    tool;
  - links that survive a reload, and `N` for a new session.
- **New session**:
  - pick a window from thumbnails (call apps first, searchable) or the entire
    screen;
  - title, goal for the agent, and optionally continue an earlier whiteboard;
  - remembered audio and transcription options;
  - the list refreshes whenever you come back to the browser.
- **Session workspace**:
  - four panes (Screen, Activity, Replica, Whiteboard) that resize and hide
    (keys 1–4); the layout is remembered;
  - REC timer, Stop, rename, delete;
  - export: transcript (Markdown), whiteboard (PNG or board text), the event
    stream, audio.
- **Activity**: speech, screen changes, agent notes and messages to the agent,
  filterable and searchable. Runs of screen updates are folded into one row.
- **Agent panel**: shows whether an agent is connected or dropped (and how to
  connect or resume). From it you can pause the agent, make the whiteboard
  read-only for it, or send it a message.
- **Shared whiteboard**: board statements keyed by `#id`, merged one element at
  a time (the last edit wins), each change logged with its author. The viewer
  uploads a picture after each change for `whiteboard_view`.

  Fixed in it: Excalidraw's own automatic adjustments were saved as human
  edits, and switching sessions in one tab wrote one session's elements into
  the next.
- **Dev server (`viewer/server/`)**: session APIs (list, rename, delete),
  agent controls, whiteboards, live files.
- **Test library**: the earlier still and video viewer, moved to its own page.
- `npm run check` now works on Node 18, and also tests the layout contract.

---

## Tests

| | |
|---|---|
| `cd pipeline && uv run python -m unittest discover tests` | 23 tests: stream commit decisions, code/edge deltas, echo filtering, merging speech, agent lifecycle (resume, messages, end of call, next call, interruption, digest, pause, `whiteboard_view`) |
| `cd viewer && npm run check` | all sample boards parse, plus the layout contract |
| `cd pipeline && uv run python -m replicator.evaluate` | synthetic scenes: perfect on 8 of 9 (the spreadsheet scene scores 0.96) |
| `cd pipeline && uv run python -m replicator.webeval` | the 15 local web recordings: mean recall 0.94, precision 0.96 |

Checked end to end on macOS: a 13.5-minute session of a networking tutorial
with Copilot as the agent (131 transcribed lines, 130 whiteboard edits), plus
starting, stopping and interrupting sessions from the UI, and an agent
dropping out, resuming and moving on to a new call.

## Known limits

- **Echo**: on speakers the microphone hears the call. The filter removes
  nearly all of it (1 short line left in 13 minutes); headphones avoid it.
- **Recording consent**: recording a call this way skips the call app's own
  recording notice. Tell the other participants.
- **Whiteboard sync**: only shapes, text and arrows attached at both ends are
  shared. Freehand strokes stay local, though they do appear in the picture
  the agent sees.
- **The whiteboard needs the viewer running**: it lives in the viewer's dev
  server, and the agent's picture only updates while the session is open in a
  browser.
- **A one-off early stop**: once, a session started from the UI stopped about
  a second after it began, and it couldn't be reproduced. Each stop request is
  now logged in the session's `capture.log`.
