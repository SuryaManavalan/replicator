// ScreenCaptureKit: the screen stream (a window, or a whole display) and a
// system-audio stream. System audio is captured display-wide even when one
// window is shown: a call app often plays audio from a helper process that a
// window filter wouldn't include. Our own process's audio is excluded.

import CoreMedia
import Foundation
import ScreenCaptureKit

enum Target {
    case display(SCDisplay)
    case window(SCWindow)

    var describe: [String: Any] {
        switch self {
        case .display(let d):
            return ["kind": "display", "id": d.displayID, "size": [d.width, d.height]]
        case .window(let w):
            return ["kind": "window", "id": w.windowID, "app": w.owningApplication?.applicationName ?? "",
                    "title": w.title ?? "", "size": [Int(w.frame.width), Int(w.frame.height)]]
        }
    }

    var label: String {
        switch self {
        case .display(let d): return "main display (\(d.width)x\(d.height))"
        case .window(let w): return windowLabel(w)
        }
    }
}

func windowLabel(_ w: SCWindow) -> String {
    let app = w.owningApplication?.applicationName ?? "?"
    let title = (w.title ?? "").isEmpty ? "" : " — \(w.title!)"
    return "\(app)\(title) (\(Int(w.frame.width))x\(Int(w.frame.height)))"
}

/// Windows worth offering: on screen, normal layer, not tiny, ours excluded.
func candidateWindows(_ content: SCShareableContent) -> [SCWindow] {
    let me = ProcessInfo.processInfo.processIdentifier
    return content.windows
        .filter { $0.isOnScreen && $0.windowLayer == 0 && $0.frame.width >= 200 && $0.frame.height >= 150 }
        .filter { $0.owningApplication != nil && $0.owningApplication!.processID != me }
        .sorted { ($0.owningApplication!.applicationName, $0.title ?? "") < ($1.owningApplication!.applicationName, $1.title ?? "") }
}

final class Capture: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private let session: Session
    private let frames: FrameWriter
    private let them: AudioTrack?
    private var screen: SCStream?
    private var audio: SCStream?
    private let videoQueue = DispatchQueue(label: "sck.video")
    private let audioQueue = DispatchQueue(label: "sck.audio")
    var onError: ((Error) -> Void)?

    init(session: Session, frames: FrameWriter, them: AudioTrack?) {
        self.session = session
        self.frames = frames
        self.them = them
    }

    func start(target: Target, display: SCDisplay, fps: Int, maxWidth: Int) async throws {
        let filter: SCContentFilter
        switch target {
        case .display(let d): filter = SCContentFilter(display: d, excludingApplications: [], exceptingWindows: [])
        case .window(let w): filter = SCContentFilter(desktopIndependentWindow: w)
        }
        let cfg = SCStreamConfiguration()
        let scale = Double(filter.pointPixelScale)
        var w = filter.contentRect.width * scale, h = filter.contentRect.height * scale
        if w > Double(maxWidth) { h = h * Double(maxWidth) / w; w = Double(maxWidth) }  // OCR cost grows with pixels
        cfg.width = Int(w) & ~1
        cfg.height = Int(h) & ~1
        cfg.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
        cfg.pixelFormat = kCVPixelFormatType_32BGRA
        cfg.showsCursor = false  // the pipeline would only have to ignore it
        cfg.queueDepth = 5
        let s = SCStream(filter: filter, configuration: cfg, delegate: self)
        try s.addStreamOutput(self, type: .screen, sampleHandlerQueue: videoQueue)
        try await s.startCapture()
        screen = s

        if them != nil {
            let acfg = SCStreamConfiguration()
            acfg.capturesAudio = true
            acfg.excludesCurrentProcessAudio = true
            acfg.sampleRate = 48_000
            acfg.channelCount = 1
            acfg.width = 2  // an audio-only stream still needs a (tiny, rare) video size
            acfg.height = 2
            acfg.minimumFrameInterval = CMTime(value: 1, timescale: 1)
            let a = SCStream(filter: SCContentFilter(display: display, excludingApplications: [], exceptingWindows: []),
                             configuration: acfg, delegate: self)
            try a.addStreamOutput(self, type: .audio, sampleHandlerQueue: audioQueue)
            try await a.startCapture()
            audio = a
        }
    }

    func stop() async {
        try? await screen?.stopCapture()
        try? await audio?.stopCapture()
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sample: CMSampleBuffer, of type: SCStreamOutputType) {
        guard sample.isValid else { return }
        let t = session.t(host: sample.presentationTimeStamp.seconds)
        switch type {
        case .screen:
            guard let info = (CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]])?.first,
                  let raw = info[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
                  let pixels = sample.imageBuffer else { return }
            frames.offer(pixels, t: t)
        case .audio:
            if let buf = pcmBuffer(from: sample) { them?.feed(buf, t: t) }
        default:
            break
        }
    }

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        onError?(error)
    }
}
