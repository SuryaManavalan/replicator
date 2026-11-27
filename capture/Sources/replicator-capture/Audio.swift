// Audio: one track per speaker ("them" = system audio, "me" = microphone).
// Each track converts whatever arrives to the engine's format, keeps a WAV
// aligned to session time (gaps padded with silence) and feeds the engine.

import AVFoundation
import CoreMedia
import Foundation

final class AudioTrack: @unchecked Sendable {
    let speaker: String
    private let session: Session
    private let engine: TranscriptionEngine
    private let format: AVAudioFormat
    private let queue: DispatchQueue
    private var converter: AVAudioConverter?
    private var converterInput: AVAudioFormat?
    private var wav: AVAudioFile?
    private var written: AVAudioFramePosition = 0  // frames in the WAV
    private var nextStart: Double = 0  // session time where the last buffer fed to the engine ended
    private(set) var seconds: Double = 0

    init(speaker: String, session: Session, engine: TranscriptionEngine) throws {
        self.speaker = speaker
        self.session = session
        self.engine = engine
        self.format = engine.format
        self.queue = DispatchQueue(label: "audio.\(speaker)")
        let settings: [String: Any] = [
            AVFormatIDKey: kAudioFormatLinearPCM, AVSampleRateKey: format.sampleRate, AVNumberOfChannelsKey: 1,
            AVLinearPCMBitDepthKey: 16, AVLinearPCMIsFloatKey: false, AVLinearPCMIsBigEndianKey: false,
        ]
        wav = try AVAudioFile(forWriting: session.dir.appendingPathComponent("\(speaker).wav"), settings: settings,
                              commonFormat: format.commonFormat, interleaved: false)
    }

    /// `t`: session time of the buffer's first sample.
    func feed(_ input: AVAudioPCMBuffer, t: Double) {
        queue.async { self.process(input, t: t) }
    }

    func finish() async {
        queue.sync { wav = nil }  // closes the file
        await engine.finish()
    }

    private func process(_ input: AVAudioPCMBuffer, t: Double) {
        guard input.frameLength > 0 else { return }
        if converterInput != input.format {
            converter = AVAudioConverter(from: input.format, to: format)
            converterInput = input.format
        }
        guard let converter else { return }
        let ratio = format.sampleRate / input.format.sampleRate
        let capacity = AVAudioFrameCount(Double(input.frameLength) * ratio) + 64
        guard let out = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else { return }
        var supplied = false
        var error: NSError?
        converter.convert(to: out, error: &error) { _, status in
            if supplied {
                status.pointee = .noDataNow
                return nil
            }
            supplied = true
            status.pointee = .haveData
            return input
        }
        if error != nil || out.frameLength == 0 { return }

        // keep the WAV on the session clock: pad gaps (no audio playing) with silence
        let at = AVAudioFramePosition((t * format.sampleRate).rounded())
        if at > written + AVAudioFramePosition(0.05 * format.sampleRate) {
            writeSilence(Int(at - written))
        }
        try? wav?.write(from: out)
        written += AVAudioFramePosition(out.frameLength)
        seconds = Double(written) / format.sampleRate
        // The engine needs a strictly increasing timeline. Buffer timestamps
        // jitter by a few ms (the mic's especially): treat anything close to
        // where the last buffer ended as contiguous, and real gaps as gaps.
        let start = (t - nextStart > 0.05) ? t : nextStart
        nextStart = start + Double(out.frameLength) / format.sampleRate
        engine.feed(out, t: start)
    }

    private func writeSilence(_ frames: Int) {
        var left = frames
        while left > 0 {
            let n = min(left, 16_000)
            guard let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(n)) else { return }
            buf.frameLength = AVAudioFrameCount(n)  // zero-filled
            try? wav?.write(from: buf)
            written += AVAudioFramePosition(n)
            left -= n
        }
    }
}

/// A CMSampleBuffer from ScreenCaptureKit -> a PCM buffer we own.
func pcmBuffer(from sample: CMSampleBuffer) -> AVAudioPCMBuffer? {
    guard let desc = sample.formatDescription,
          let asbd = CMAudioFormatDescriptionGetStreamBasicDescription(desc),
          let format = AVAudioFormat(streamDescription: asbd) else { return nil }
    let frames = AVAudioFrameCount(CMSampleBufferGetNumSamples(sample))
    guard frames > 0, let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: frames) else { return nil }
    buf.frameLength = frames
    let status = CMSampleBufferCopyPCMDataIntoAudioBufferList(sample, at: 0, frameCount: Int32(frames),
                                                              into: buf.mutableAudioBufferList)
    return status == noErr ? buf : nil
}

/// Microphone via AVAudioEngine.
final class Microphone {
    private let engine = AVAudioEngine()

    func start(session: Session, track: AudioTrack, echoCancel: Bool) throws {
        let input = engine.inputNode
        // Voice processing = Apple's echo canceller: removes what the speakers
        // play (the other side of the call) from the mic, so it isn't
        // transcribed twice. Headphones make this unnecessary.
        if echoCancel {
            do {
                try input.setVoiceProcessingEnabled(true)
                // voice processing otherwise turns everything else down (the call itself)
                input.voiceProcessingOtherAudioDuckingConfiguration = .init(enableAdvancedDucking: false, duckingLevel: .min)
            } catch { log("echo cancellation unavailable: \(error)") }
        }
        let format = input.outputFormat(forBus: 0)
        guard format.sampleRate > 0 else { throw CaptureError("no microphone input available") }
        input.installTap(onBus: 0, bufferSize: 4096, format: format) { buffer, when in
            let host = when.isHostTimeValid ? hostSeconds(when.hostTime) : hostSeconds()
            // the tap reuses its buffer: copy before handing it to another queue
            guard let copy = AVAudioPCMBuffer(pcmFormat: buffer.format, frameCapacity: buffer.frameLength) else { return }
            copy.frameLength = buffer.frameLength
            let src = UnsafeMutableAudioBufferListPointer(buffer.mutableAudioBufferList)
            let dst = UnsafeMutableAudioBufferListPointer(copy.mutableAudioBufferList)
            for (s, d) in zip(src, dst) {
                if let sp = s.mData, let dp = d.mData { memcpy(dp, sp, Int(min(s.mDataByteSize, d.mDataByteSize))) }
            }
            track.feed(copy, t: session.t(host: host))
        }
        engine.prepare()
        try engine.start()
    }

    func stop() {
        engine.inputNode.removeTap(onBus: 0)
        engine.stop()
    }
}

struct CaptureError: Error, CustomStringConvertible {
    let description: String
    init(_ d: String) { description = d }
}
