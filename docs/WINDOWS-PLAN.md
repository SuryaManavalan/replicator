# Plan: Windows capture, driven from WSL

Status: planned, not started.

Goal: record calls and windows on a Windows machine the way `capture/` does on
macOS, while the pipeline, the MCP server and the viewer keep running in WSL.
Everything outside `capture/` already works only through the session
directory (see `docs/CHANGES.md`), so the work is a new capture tool plus a
few changes where macOS is assumed.

## What the target machine has (checked)

- **Windows 11, WSL2 with interop on.** Windows programs (`powershell.exe`,
  `dotnet.exe`) run from WSL.
- **Networking is mirrored.** A browser on Windows opens the viewer at
  `localhost:5173`.
- **.NET 10 SDK on Windows** (`dotnet.exe`), callable from WSL. A Windows
  capture tool can be built with nothing new installed.
- **The GPU (RTX 4050 Laptop, 6 GB) is usable inside WSL** (`nvidia-smi`
  works there), so transcription can run on the GPU in WSL.
- **A Windows process can write into the WSL filesystem** through
  `\\wsl.localhost\<distro>\...` (from `wslpath -w`). 40 MB of files took
  under a second, far more than 2 frames a second needs. The session directory
  can stay at `samples/live/<name>/`.
- **SIGINT sent from WSL ends the Windows process**, but probably as a kill
  rather than a clean stop. The tool must finish its WAV headers and set
  `ended`, so a signal can't be the way to stop it.
- **WSL can't see the Windows screen or system audio.** WSLg's audio
  connection only reaches the microphone. So capture must be a Windows
  program that WSL launches.

## Design

### 1. `capture-win/`: a C# .NET 10 command-line tool

`replicator-capture.exe` accepts the same options and writes the same session
directory as the Swift tool: `--list --json --thumbnails DIR`,
`--window ID | --display`, `--out DIR`, `--title`, `--interval`,
`--max-width`, `--duration`, `--no-mic`, `--no-system-audio`.

| macOS (`capture/`) | Windows (`capture-win/`) |
|---|---|
| ScreenCaptureKit, one window or the display | Windows.Graphics.Capture (`GraphicsCaptureItem`, through CsWinRT); `IsBorderRequired = false` hides the yellow border |
| window list + thumbnails | `EnumWindows`, skipping cloaked windows (`DwmGetWindowAttribute(DWMWA_CLOAKED)`) and tool windows; one captured frame per window as its thumbnail |
| system audio ("them") | WASAPI loopback of the default output device. Could later use per-process loopback (`ActivateAudioInterfaceAsync` with `AUDIOCLIENT_ACTIVATION_TYPE_PROCESS_LOOPBACK`) to record only the call app, or everything except our own process |
| microphone ("me") | WASAPI capture of the default input device. Echo is still removed by `live.py` |
| one session clock | QueryPerformanceCounter timestamps; silence padding so `them.wav`, `me.wav` and frame `t` line up |
| frames only when changed, downscaled above `--max-width` | same |
| SpeechAnalyzer transcription | **not in the capture tool:** see 2 |

Only Windows needs "let desktop apps access your microphone" to be on; it has
no screen-recording permission prompt like macOS.

### 2. Transcription moves into WSL: `replicator.transcribe`

A follower, like `live.py`, that reads `them.wav` and `me.wav` while they grow
and writes `transcript.jsonl` (`{speaker, t0, t1, text, engine}`, unchanged).

- Engine: faster-whisper (CTranslate2, CUDA) or whisper.cpp with CUDA, model
  `large-v3-turbo` (fits in 6 GB).
- Use voice activity detection to cut utterances, then transcribe each one.
- Platform-independent: it can serve a future Linux tool too, and the macOS
  tool could use it with `--engine none`.
- Whisper is noticeably better than Windows' built-in
  `Windows.Media.SpeechRecognition`.
- The viewer server starts it next to `replicator.live` when the capture tool
  has no transcription of its own, so `session.json` should state that
  (e.g. `engine: "none"`).

### 3. Process liveness by heartbeat, not by pid

On Windows, the `pid` in `session.json` is a Windows process id, so
`os.kill(pid, 0)` (`live.py`, `mcp_server.py`) and `process.kill(pid, 0)`
(`viewer/server/api.ts`) can't check it from WSL. Instead:

- the capture tool writes `alive_at` (session seconds or epoch) to
  `session.json` (or a small `heartbeat` file) every second;
- a session is "interrupted" when `ended` is null and the heartbeat is more
  than ~5 s old;
- macOS keeps writing `pid` and gains the heartbeat too, so there is one
  rule on every platform.

This also fixes the issue noted in `docs/CHANGES.md` (on Windows, signal 0 is
`CTRL_C_EVENT`).

### 4. Stopping by a stop file

- The viewer's Stop writes `<session>/stop`. The tool checks for it
  (every ~250 ms), finishes the WAV headers, sets `ended` and exits.
- SIGINT stays as the fallback (and Ctrl-C when run by hand).
- Add the stop file to the session-directory contract in `docs/CHANGES.md`,
  so every capture tool supports it.

### 5. Viewer server (`viewer/server/api.ts`)

Choose the capture tool by platform. Under WSL (`/proc/version` contains
"microsoft"):

- `captureBin` is `capture-win/bin/.../replicator-capture.exe`;
- `/api/build` runs `dotnet.exe publish -c Release` in `capture-win/`;
- `--out` and `--thumbnails` paths go through `wslpath -w`; thumbnails can
  stay in a WSL temp directory;
- `/stop` writes the stop file;
- `/api/health` checks `dotnet.exe` and the built tool instead of Swift and
  the macOS version;
- the "New session" dialog's rules for hiding helper windows (Teams' sharing
  bar, etc.) need checking against Windows window titles.

Unchanged: `live.py`, the MCP server's tools, the whiteboard, the board
syntax, the viewer UI.

## Alternatives considered

- **ffmpeg.exe** (`ddagrab`/`gdigrab` + `dshow`): can capture the screen and
  the microphone, but not system audio without a virtual audio cable, and it
  can't list windows with thumbnails. Fine for a quick demo only.
- **Python on Windows** (Python 3.10 is installed; e.g. `windows-capture`,
  `pyaudiowpatch`): fastest to prototype, but a second Python environment to
  manage on Windows, and keeping screen and audio on one clock is harder.
- **Everything inside WSL:** not possible; WSL can't see Windows windows or
  system audio.

## Order of work

1. **Transcription in WSL + heartbeat** (items 2 and 3). Testable now by
   replaying the WAVs of an existing macOS session; no Windows code needed.
2. **`capture-win` screen**: window list with thumbnails, window/display
   capture, `capture/` + `frames.jsonl`, `session.json` with heartbeat, stop
   file.
3. **`capture-win` audio**: loopback + microphone on the session clock, with
   silence padding.
4. **Viewer server** changes (item 5), then a full test on a real
   Teams/Zoom call with an agent connected.

## Open questions

- Can Windows.Graphics.Capture capture a minimised window? (On macOS it can't
  either; the picker should say so.)
- Teams and Zoom may play audio from a helper process; check this before
  relying on per-process loopback.
- How long the WSL transcriber lags behind real time on the 4050 with
  `large-v3-turbo`, and whether a smaller model is needed while recording.
- Check that Windows Graphics Capture's dirty regions (`DirtyRegionMode`)
  are good enough to replace comparing frames to detect changes.
