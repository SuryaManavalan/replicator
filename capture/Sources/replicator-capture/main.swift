// replicator-capture: record a window (or the main display) with system audio
// and microphone, transcribe both, and write a session directory that
// `python -m replicator.live` turns into a live board + transcript stream.
//
// Usage: replicator-capture [options]
//   (no target option)   pick a window, or 0 for the main display, from a list
//   --list [--json] [--thumbnails DIR]   list capturable windows (JSON + PNG thumbnails for UIs)
//   --title TEXT         session title (default: what is captured)
//   --display            capture the main display
//   --app NAME           capture the largest window of an app (e.g. "Microsoft Teams")
//   --window ID          capture a window by id (see --list)
//   --out DIR            session directory (default: <repo>/samples/live/<timestamp>)
//   --interval S         at most one frame every S seconds (default 0.5)
//   --max-width PX       downscale frames wider than this (default 1920)
//   --duration S         stop after S seconds (default: until Ctrl-C)
//   --engine E           apple (default) | whispercpp | none
//   --locale ID          speech language (default en-US)
//   --whisper-bin PATH   whisper-cli (default: from PATH)
//   --whisper-model PATH ggml model for whisper.cpp
//   --no-mic             don't record the microphone
//   --no-system-audio    don't record system audio
//   --echo-cancel        remove the speakers' sound from the mic (Apple voice processing; off by
//                        default: on speakers, replicator.live drops mic lines that echo the call)

import AVFoundation
import Foundation
import ImageIO
import ScreenCaptureKit
import UniformTypeIdentifiers

struct Options {
    var list = false, display = false, mic = true, systemAudio = true, echoCancel = false
    var app: String?, windowID: UInt32?, out: String?
    var interval = 0.5, maxWidth = 1920, duration: Double?
    var engine = "apple", locale = "en-US"
    var whisperBin: String?, whisperModel: String?
    var json = false, thumbnails: String?, title: String?

    static func parse(_ args: [String]) throws -> Options {
        var o = Options()
        var it = args.makeIterator()
        func value(_ flag: String) throws -> String {
            guard let v = it.next() else { throw CaptureError("\(flag) needs a value") }
            return v
        }
        while let a = it.next() {
            switch a {
            case "--list": o.list = true
            case "--json": o.json = true
            case "--thumbnails": o.thumbnails = try value(a)
            case "--title": o.title = try value(a)
            case "--display": o.display = true
            case "--app": o.app = try value(a)
            case "--window": o.windowID = UInt32(try value(a))
            case "--out": o.out = try value(a)
            case "--interval": o.interval = Double(try value(a)) ?? o.interval
            case "--max-width": o.maxWidth = Int(try value(a)) ?? o.maxWidth
            case "--duration": o.duration = Double(try value(a))
            case "--engine": o.engine = try value(a)
            case "--locale": o.locale = try value(a)
            case "--whisper-bin": o.whisperBin = try value(a)
            case "--whisper-model": o.whisperModel = try value(a)
            case "--no-mic": o.mic = false
            case "--no-system-audio": o.systemAudio = false
            case "--echo-cancel": o.echoCancel = true
            case "-h", "--help":
                print(usage)
                exit(0)
            default: throw CaptureError("unknown option \(a)\n\(usage)")
            }
        }
        guard ["apple", "whispercpp", "none"].contains(o.engine) else { throw CaptureError("--engine: apple | whispercpp | none") }
        return o
    }
}

let usage = """
usage: replicator-capture [--list | --display | --app NAME | --window ID] [--out DIR] [--interval S]
                          [--duration S] [--engine apple|whispercpp|none] [--locale ID] [--no-mic] [--no-system-audio]
                          [--echo-cancel]
"""

func which(_ name: String) -> String? {
    for dir in (ProcessInfo.processInfo.environment["PATH"] ?? "").split(separator: ":") + ["/opt/homebrew/bin", "/usr/local/bin"] {
        let p = "\(dir)/\(name)"
        if FileManager.default.isExecutableFile(atPath: p) { return p }
    }
    return nil
}

/// <repo>/samples/live, found by walking up from the current directory.
func defaultOut() -> URL {
    let stamp = { () -> String in
        let f = DateFormatter()
        f.dateFormat = "yyyyMMdd-HHmmss"
        return f.string(from: Date())
    }()
    var dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath)
    for _ in 0..<6 {
        if FileManager.default.fileExists(atPath: dir.appendingPathComponent("syntax/SPEC.md").path) {
            return dir.appendingPathComponent("samples/live/\(stamp)")
        }
        dir.deleteLastPathComponent()
    }
    return URL(fileURLWithPath: "replicator-live/\(stamp)")
}

func chooseTarget(_ o: Options, _ content: SCShareableContent, main: SCDisplay) throws -> Target {
    let windows = candidateWindows(content)
    if o.display { return .display(main) }
    if let id = o.windowID {
        guard let w = content.windows.first(where: { $0.windowID == id }) else { throw CaptureError("no window \(id) (see --list)") }
        return .window(w)
    }
    if let app = o.app {
        let matches = windows.filter { ($0.owningApplication?.applicationName ?? "").localizedCaseInsensitiveContains(app) }
        guard let w = matches.max(by: { $0.frame.width * $0.frame.height < $1.frame.width * $1.frame.height }) else {
            throw CaptureError("no on-screen window of an app matching \"\(app)\" (see --list)")
        }
        return .window(w)
    }
    // interactive: a window by default, or 0 for the whole main display
    guard isatty(STDIN_FILENO) != 0 else {
        throw CaptureError("choose what to capture: --app NAME, --window ID or --display (no terminal to ask in)")
    }
    print("What should replicator capture?")
    print(String(format: "  %2d) %@", 0, "Main display (\(main.width)x\(main.height))"))
    for (i, w) in windows.enumerated() { print(String(format: "  %2d) %@", i + 1, windowLabel(w))) }
    while true {
        print("window number [1-\(windows.count)], or 0 for the main display: ", terminator: "")
        guard let line = readLine() else { throw CaptureError("no choice made") }
        if let n = Int(line.trimmingCharacters(in: .whitespaces)) {
            if n == 0 { return .display(main) }
            if (1...windows.count).contains(n) { return .window(windows[n - 1]) }
        }
    }
}

func log(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }

func makeEngine(_ o: Options, session: Session, speaker: String) async throws -> TranscriptionEngine {
    switch o.engine {
    case "apple":
        return try await AppleSpeechEngine.make(session: session, speaker: speaker, locale: Locale(identifier: o.locale))
    case "whispercpp":
        guard let bin = o.whisperBin ?? which("whisper-cli") else { throw CaptureError("whisper-cli not found (brew install whisper-cpp)") }
        guard let model = o.whisperModel else { throw CaptureError("--engine whispercpp needs --whisper-model PATH") }
        return try WhisperCppEngine(session: session, speaker: speaker, binary: bin, model: model)
    default:
        return NoEngine()
    }
}

func run() async throws {
    let o = try Options.parse(Array(CommandLine.arguments.dropFirst()))
    let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
    guard let main = content.displays.first(where: { $0.displayID == CGMainDisplayID() }) ?? content.displays.first else {
        throw CaptureError("no display found")
    }
    if o.list && o.json {
        // for the viewer's picker: targets as JSON, with thumbnails if asked
        var out: [[String: Any]] = [["kind": "display", "id": main.displayID, "app": "Entire screen",
                                     "title": "Main display", "size": [main.width, main.height]]]
        for w in candidateWindows(content) {
            out.append(["kind": "window", "id": w.windowID, "app": w.owningApplication?.applicationName ?? "",
                        "bundle": w.owningApplication?.bundleIdentifier ?? "", "title": w.title ?? "",
                        "size": [Int(w.frame.width), Int(w.frame.height)]])
        }
        if let dir = o.thumbnails {
            try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
            let windows = Dictionary(uniqueKeysWithValues: candidateWindows(content).map { ($0.windowID, $0) })
            for item in out {
                let filter: SCContentFilter
                if item["kind"] as? String == "display" {
                    filter = SCContentFilter(display: main, excludingApplications: [], exceptingWindows: [])
                } else if let w = windows[item["id"] as! UInt32] {
                    filter = SCContentFilter(desktopIndependentWindow: w)
                } else { continue }
                let cfg = SCStreamConfiguration()
                let r = filter.contentRect
                cfg.width = 480
                cfg.height = max(2, Int(480 * r.height / max(r.width, 1)))
                cfg.showsCursor = false
                guard let img = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) else { continue }
                let url = URL(fileURLWithPath: dir).appendingPathComponent("\(item["kind"]!)-\(item["id"]!).png")
                if let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) {
                    CGImageDestinationAddImage(dest, img, nil)
                    CGImageDestinationFinalize(dest)
                }
            }
        }
        let data = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
        print(String(data: data, encoding: .utf8)!)
        return
    }
    if o.list {
        print(String(format: "%8@  %@", "display", "main display (\(main.width)x\(main.height))  → --display"))
        for w in candidateWindows(content) { print(String(format: "%8d  %@", w.windowID, windowLabel(w))) }
        return
    }
    let target = try chooseTarget(o, content, main: main)
    let dir = o.out.map { URL(fileURLWithPath: $0) } ?? defaultOut()
    let session = try Session(dir: dir, info: [
        "target": target.describe, "title": o.title ?? target.label, "interval": o.interval, "engine": o.engine, "locale": o.locale,
        "speakers": (o.systemAudio ? ["them"] : []) + (o.mic ? ["me"] : []),
        "pid": Int(ProcessInfo.processInfo.processIdentifier),
    ])
    log("capturing \(target.label)\n  -> \(dir.path)")

    let frames = FrameWriter(session: session, interval: o.interval)
    let them = o.systemAudio ? try AudioTrack(speaker: "them", session: session,
                                              engine: try await makeEngine(o, session: session, speaker: "them")) : nil
    let me = o.mic ? try AudioTrack(speaker: "me", session: session,
                                    engine: try await makeEngine(o, session: session, speaker: "me")) : nil
    let capture = Capture(session: session, frames: frames, them: them)
    let mic = Microphone()

    let stopped = AsyncStream<String>.makeStream()
    capture.onError = { stopped.continuation.yield("capture stopped: \($0.localizedDescription)") }
    signal(SIGINT, SIG_IGN)
    signal(SIGTERM, SIG_IGN)
    let sources = [SIGINT, SIGTERM].map { sig -> DispatchSourceSignal in
        let s = DispatchSource.makeSignalSource(signal: sig, queue: .main)
        s.setEventHandler { stopped.continuation.yield("stopping") }
        s.resume()
        return s
    }
    if let d = o.duration {
        DispatchQueue.main.asyncAfter(deadline: .now() + d) { stopped.continuation.yield("duration reached") }
    }

    frames.start()
    try await capture.start(target: target, display: main, fps: max(2, Int((2 / o.interval).rounded())), maxWidth: o.maxWidth)
    if let me {
        do { try mic.start(session: session, track: me, echoCancel: o.echoCancel) } catch { log("microphone off: \(error)") }
    }
    log("recording — Ctrl-C to stop" + (o.duration.map { " (or after \($0)s)" } ?? ""))

    var reason = "stopping"
    for await r in stopped.stream {
        reason = r
        break
    }
    withExtendedLifetime(sources) {}  // the optimizer would otherwise free the signal sources while we wait
    log(reason + "…")
    let duration = session.now
    await capture.stop()
    mic.stop()
    frames.stop()
    await them?.finish()
    await me?.finish()
    session.finish(duration: duration)
    log(String(format: "done: %.1fs, %d frames, transcript in %@", duration, frames.written,
               dir.appendingPathComponent("transcript.jsonl").path))
}

do {
    try await run()
} catch {
    log("error: \(error)")
    exit(1)
}
