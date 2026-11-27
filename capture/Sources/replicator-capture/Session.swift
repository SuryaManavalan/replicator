// Session output: everything lands in one directory, timestamped in seconds
// since the session started (one clock for screen, system audio and mic).
//
//   session.json        what is captured, when it started, when it ended
//   capture/NNNNNN.png  screen frames (only when the screen changed)
//   frames.jsonl        {"t", "file", "w", "h"} per frame
//   them.wav / me.wav   system audio / microphone, 16 kHz mono, aligned to t=0
//   transcript.jsonl    {"speaker", "t0", "t1", "text"} per finished utterance

import AVFoundation
import CoreImage
import Foundation
import ImageIO
import UniformTypeIdentifiers

/// Seconds on the host clock (the clock ScreenCaptureKit and AVAudioEngine stamp buffers with).
func hostSeconds(_ hostTime: UInt64 = mach_absolute_time()) -> Double {
    AVAudioTime.seconds(forHostTime: hostTime)
}

final class Session: @unchecked Sendable {
    let dir: URL
    let startHost: Double
    let startEpoch: Double
    private var info: [String: Any]
    private let queue = DispatchQueue(label: "session.io")
    private var handles: [String: FileHandle] = [:]

    init(dir: URL, info: [String: Any]) throws {
        self.dir = dir
        self.startHost = hostSeconds()
        self.startEpoch = Date().timeIntervalSince1970
        self.info = info
        try FileManager.default.createDirectory(at: dir.appendingPathComponent("capture"), withIntermediateDirectories: true)
        for name in ["frames.jsonl", "transcript.jsonl"] {
            FileManager.default.createFile(atPath: dir.appendingPathComponent(name).path, contents: nil)
        }
        self.info["start_epoch"] = startEpoch
        self.info["ended"] = NSNull()
        writeInfo()
    }

    /// Session time (s) of a host-clock time in seconds.
    func t(host: Double) -> Double { max(0, host - startHost) }
    var now: Double { t(host: hostSeconds()) }

    func append(_ file: String, _ object: [String: Any]) {
        queue.async {
            guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]) else { return }
            let h = self.handles[file] ?? {
                let h = try! FileHandle(forWritingTo: self.dir.appendingPathComponent(file))
                h.seekToEndOfFile()
                self.handles[file] = h
                return h
            }()
            h.write(data + Data("\n".utf8))
        }
    }

    func finish(duration: Double) {
        queue.sync {
            info["ended"] = duration
            for h in handles.values { try? h.close() }
            handles = [:]
        }
        writeInfo()
    }

    private func writeInfo() {
        let data = try! JSONSerialization.data(withJSONObject: info, options: [.prettyPrinted, .sortedKeys])
        try? data.write(to: dir.appendingPathComponent("session.json"), options: .atomic)
    }
}

/// Writes screen frames as PNGs, at most one per `interval`, and only when the screen changed.
final class FrameWriter: @unchecked Sendable {
    private let session: Session
    private let interval: Double
    private let queue = DispatchQueue(label: "frames.write")
    private let ci = CIContext(options: [.useSoftwareRenderer: false])
    private var lastWritten = -Double.infinity
    private var pending: (CVPixelBuffer, Double)?
    private var count = 0
    private var timer: DispatchSourceTimer?

    init(session: Session, interval: Double) {
        self.session = session
        self.interval = interval
    }

    func start() {
        let t = DispatchSource.makeTimerSource(queue: queue)
        t.schedule(deadline: .now() + interval, repeating: interval / 2)
        t.setEventHandler { [weak self] in self?.flush(force: false) }
        t.resume()
        timer = t
    }

    /// Called for every complete frame ScreenCaptureKit delivers.
    func offer(_ buffer: CVPixelBuffer, t: Double) {
        queue.async {
            self.pending = (buffer, t)
            if t - self.lastWritten >= self.interval { self.flush(force: true) }
        }
    }

    func stop() {
        queue.sync {
            timer?.cancel()
            flush(force: true)
        }
    }

    var written: Int { queue.sync { count } }

    private func flush(force: Bool) {
        guard let (buffer, t) = pending else { return }
        if !force && session.now - lastWritten < interval { return }
        pending = nil
        lastWritten = t
        let image = CIImage(cvPixelBuffer: buffer)
        guard let cg = ci.createCGImage(image, from: image.extent) else { return }
        count += 1
        let name = String(format: "capture/%06d.png", count)
        let url = session.dir.appendingPathComponent(name)
        // write to a temp name first so a reader never sees half a PNG
        let tmp = url.deletingLastPathComponent().appendingPathComponent(".tmp.png")
        guard let dest = CGImageDestinationCreateWithURL(tmp as CFURL, UTType.png.identifier as CFString, 1, nil) else { return }
        CGImageDestinationAddImage(dest, cg, nil)
        guard CGImageDestinationFinalize(dest) else { return }
        try? FileManager.default.removeItem(at: url)
        try? FileManager.default.moveItem(at: tmp, to: url)
        session.append("frames.jsonl", ["t": NSDecimalNumber(string: String(format: "%.3f", t)), "file": name,
                                        "w": cg.width, "h": cg.height])
    }
}
