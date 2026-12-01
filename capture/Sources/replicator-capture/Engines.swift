// Transcription engines. Each takes 16 kHz-ish mono PCM stamped with session
// time and appends finished utterances to transcript.jsonl.
//
//   apple       SpeechAnalyzer + SpeechTranscriber (macOS 26, on-device, default)
//   whispercpp  whisper.cpp's `whisper-cli` on ~8 s chunks (needs a ggml model)
//   none        record audio only
// (WhisperKit would slot in here as another engine.)

import AVFoundation
import CoreMedia
import Foundation
import Speech

protocol TranscriptionEngine: AnyObject, Sendable {
    /// The PCM format feed() expects.
    var format: AVAudioFormat { get }
    func feed(_ buffer: AVAudioPCMBuffer, t: Double)
    /// Flush everything still being recognised.
    func finish() async
}

func emit(_ session: Session, speaker: String, t0: Double, t1: Double, text: String, engine: String) {
    let text = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let r = { (v: Double) in NSDecimalNumber(string: String(format: "%.2f", v)) }  // 6.65, not 6.6500000000000004
    session.append("transcript.jsonl", ["speaker": speaker, "t0": r(t0), "t1": r(t1), "text": text, "engine": engine])
    FileHandle.standardError.write(Data(String(format: "  [%6.1fs] %@: %@\n", t0, speaker, text).utf8))
}

// MARK: - SpeechAnalyzer

final class AppleSpeechEngine: TranscriptionEngine, @unchecked Sendable {
    let format: AVAudioFormat
    private let analyzer: SpeechAnalyzer
    private let input: AsyncStream<AnalyzerInput>.Continuation
    private var results: Task<Void, Never>?

    static func make(session: Session, speaker: String, locale: Locale) async throws -> AppleSpeechEngine {
        guard SpeechTranscriber.isAvailable else { throw CaptureError("SpeechTranscriber isn't available on this Mac") }
        guard let loc = await SpeechTranscriber.supportedLocale(equivalentTo: locale) else {
            throw CaptureError("no speech model for \(locale.identifier)")
        }
        let transcriber = SpeechTranscriber(locale: loc, transcriptionOptions: [], reportingOptions: [],
                                            attributeOptions: [.audioTimeRange])
        if let request = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
            FileHandle.standardError.write(Data("getting the \(loc.identifier) speech model (\(speaker))…\n".utf8))
            try await request.downloadAndInstall()
        }
        guard let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
            throw CaptureError("no audio format for the speech model")
        }
        return try await AppleSpeechEngine(session: session, speaker: speaker, transcriber: transcriber, format: format)
    }

    private init(session: Session, speaker: String, transcriber: SpeechTranscriber, format: AVAudioFormat) async throws {
        self.format = format
        analyzer = SpeechAnalyzer(modules: [transcriber])
        let (stream, cont) = AsyncStream<AnalyzerInput>.makeStream()
        input = cont
        results = Task {
            do {
                for try await r in transcriber.results where r.isFinal {
                    let t0 = r.range.start.seconds, t1 = r.range.end.seconds
                    emit(session, speaker: speaker, t0: t0.isFinite ? t0 : session.now,
                         t1: t1.isFinite ? t1 : session.now, text: String(r.text.characters), engine: "apple")
                }
            } catch {
                FileHandle.standardError.write(Data("transcriber (\(speaker)) stopped: \(error)\n".utf8))
            }
        }
        try await analyzer.start(inputSequence: stream)
    }

    func feed(_ buffer: AVAudioPCMBuffer, t: Double) {
        // the start time puts results on the session clock, and lets audio have gaps
        input.yield(AnalyzerInput(buffer: buffer, bufferStartTime: CMTime(seconds: t, preferredTimescale: 48_000)))
    }

    func finish() async {
        input.finish()
        try? await analyzer.finalizeAndFinishThroughEndOfInput()
        await results?.value
    }
}

// MARK: - whisper.cpp

final class WhisperCppEngine: TranscriptionEngine, @unchecked Sendable {
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
    private let session: Session
    private let speaker: String
    private let binary: String
    private let model: String
    private let chunk: Double
    private let queue: DispatchQueue
    private let work: DispatchQueue
    private let group = DispatchGroup()
    private var samples: [Float] = []
    private var chunkStart: Double?

    init(session: Session, speaker: String, binary: String, model: String, chunk: Double = 8) throws {
        guard FileManager.default.isExecutableFile(atPath: binary) else {
            throw CaptureError("whisper-cli not found at \(binary) (brew install whisper-cpp, or pass --whisper-bin)")
        }
        guard FileManager.default.fileExists(atPath: model) else {
            throw CaptureError("whisper model not found: \(model) (pass --whisper-model PATH.bin)")
        }
        self.session = session
        self.speaker = speaker
        self.binary = binary
        self.model = model
        self.chunk = chunk
        queue = DispatchQueue(label: "whisper.\(speaker)")
        work = DispatchQueue(label: "whisper.run.\(speaker)")
    }

    func feed(_ buffer: AVAudioPCMBuffer, t: Double) {
        guard let data = buffer.floatChannelData?[0] else { return }
        let new = Array(UnsafeBufferPointer(start: data, count: Int(buffer.frameLength)))
        queue.async {
            if self.chunkStart == nil { self.chunkStart = t }
            // a long silence (gap) closes the current chunk: its timestamps would drift otherwise
            if let s = self.chunkStart, t - (s + Double(self.samples.count) / 16_000) > 1.0 {
                self.flush()
                self.chunkStart = t
            }
            self.samples += new
            if Double(self.samples.count) / 16_000 >= self.chunk { self.flush() }
        }
    }

    func finish() async {
        queue.sync { flush() }
        await withCheckedContinuation { c in group.notify(queue: .global()) { c.resume() } }
    }

    private func flush() {
        guard let t0 = chunkStart, !samples.isEmpty else { return }
        let pcm = samples, t1 = t0 + Double(samples.count) / 16_000
        samples = []
        chunkStart = nil
        group.enter()
        work.async {
            defer { self.group.leave() }
            let url = FileManager.default.temporaryDirectory.appendingPathComponent("replicator-\(self.speaker)-\(UUID()).wav")
            defer { try? FileManager.default.removeItem(at: url) }
            guard let file = try? AVAudioFile(forWriting: url, settings: self.format.settings),
                  let buf = AVAudioPCMBuffer(pcmFormat: self.format, frameCapacity: AVAudioFrameCount(pcm.count)) else { return }
            buf.frameLength = AVAudioFrameCount(pcm.count)
            pcm.withUnsafeBufferPointer { buf.floatChannelData![0].update(from: $0.baseAddress!, count: pcm.count) }
            try? file.write(from: buf)
            let p = Process()
            p.executableURL = URL(fileURLWithPath: self.binary)
            p.arguments = ["-m", self.model, "-f", url.path, "-nt", "-np", "-l", "en"]
            let out = Pipe()
            p.standardOutput = out
            p.standardError = FileHandle.nullDevice
            guard (try? p.run()) != nil else { return }
            let text = String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? ""
            p.waitUntilExit()
            let cleaned = text.split(separator: "\n").map { $0.trimmingCharacters(in: .whitespaces) }
                .filter { !$0.isEmpty && !$0.hasPrefix("[") }.joined(separator: " ")
            emit(self.session, speaker: self.speaker, t0: t0, t1: t1, text: cleaned, engine: "whispercpp")
        }
    }
}

// MARK: - none

final class NoEngine: TranscriptionEngine, @unchecked Sendable {
    let format = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16_000, channels: 1, interleaved: false)!
    func feed(_ buffer: AVAudioPCMBuffer, t: Double) {}
    func finish() async {}
}
