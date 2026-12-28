// sck-recorder: record a window, a screen region or the main display with ScreenCaptureKit,
// Apple's current capture API. The screen-recorder MCP server runs it; it also works from Terminal.
//
//   sck-recorder --check     check Screen Recording permission (asks macOS if it's missing)
//   sck-recorder --list      windows as JSON, including ones on other Spaces (titles need the permission)
//   sck-recorder --out FILE.mp4 [--window-id N | --rect x,y,w,h] [--fps 30] [--cursor] [--stop-file PATH] [--parent-pid N]
//
// While recording it prints PID n, then STARTED once the file is being written. To stop: type q and Enter
// (or close stdin), create the --stop-file, send SIGINT, or end process --parent-pid. It prints DONE when the
// file is complete. If the capture stops by itself (window closed, screen locked) it prints an ERROR line,
// still finishes the file and prints DONE, then exits with code 1.
// Exit code 3 means no permission. Needs macOS 15 or later (SCRecordingOutput). Build: npm run build:helper
//
// The build also wraps it in dist/SCKRecorder.app. The server launches that app with `open`, so macOS treats
// it as an app of its own: it asks for Screen Recording by name, and the switch in System Settings applies.

import Foundation
import CoreGraphics
import CoreMedia
import AVFoundation
import ScreenCaptureKit
import AppKit

setvbuf(stdout, nil, _IOLBF, 0)

func fail(_ message: String, code: Int32 = 1) -> Never {
    FileHandle.standardError.write(Data((message + "\n").utf8))
    exit(code)
}

func value(_ name: String) -> String? {
    let args = CommandLine.arguments
    guard let i = args.firstIndex(of: name), i + 1 < args.count else { return nil }
    return args[i + 1]
}

func flag(_ name: String) -> Bool { CommandLine.arguments.contains(name) }

func describe(_ error: Error) -> String {
    let e = error as NSError
    return "\(e.domain) \(e.code): \(e.localizedDescription)"
}

final class Recorder: NSObject, SCStreamDelegate, SCStreamOutput, SCRecordingOutputDelegate {
    var stream: SCStream?
    var output: SCRecordingOutput?
    var finishWaiter: CheckedContinuation<Void, Never>?
    var finished = false
    var stopping = false

    // Frames also arrive here; the recording output is what writes the file.
    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {}

    func stream(_ stream: SCStream, didStopWithError error: Error) {
        guard !stopping else { return }
        // Report it, but still finish the file: exiting now would leave an MP4 with no index, which can't be played.
        FileHandle.standardError.write(Data("ERROR capture stopped: \(describe(error))\n".utf8))
        DispatchQueue.main.async { stopAndExit(code: 1) }
    }

    func recordingOutputDidStartRecording(_ recordingOutput: SCRecordingOutput) {
        // The server times marks from this moment, not from when it notices the line below.
        print("STARTED_AT \(Int(Date().timeIntervalSince1970 * 1000))")
        print("STARTED")
    }

    func recordingOutput(_ recordingOutput: SCRecordingOutput, didFailWithError error: Error) {
        fail("ERROR recording: \(describe(error))")
    }

    // finished and finishWaiter are only touched on the main queue, so the wake-up can't be lost.
    func recordingOutputDidFinishRecording(_ recordingOutput: SCRecordingOutput) {
        DispatchQueue.main.async {
            self.finished = true
            self.finishWaiter?.resume()
            self.finishWaiter = nil
        }
    }
}

let recorder = Recorder()
var stopTimer: DispatchSourceTimer?

func shareableContent() async -> SCShareableContent {
    do {
        return try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: false)
    } catch {
        _ = CGRequestScreenCaptureAccess()  // shows macOS's prompt for the program it holds responsible
        try? await Task.sleep(nanoseconds: 2_000_000_000)  // give the prompt time to appear before quitting
        fail("ERROR permission: \(describe(error))\nAllow Screen Recording for the program that started this one, " +
             "in System Settings > Privacy & Security > Screen & System Audio Recording.", code: 3)
    }
}

func stopAndExit(code: Int32 = 0) {
    if recorder.stopping { return }
    recorder.stopping = true
    Task {
        guard let stream = recorder.stream else { exit(code) }
        DispatchQueue.main.asyncAfter(deadline: .now() + 15) { fail("ERROR timed out finishing the file") }
        await withCheckedContinuation { (waiter: CheckedContinuation<Void, Never>) in
            DispatchQueue.main.async {
                if recorder.finished { waiter.resume(); return }
                recorder.finishWaiter = waiter
                Task {
                    // Removing the recording output finalizes the file; then stop the capture itself.
                    if let output = recorder.output { try? stream.removeRecordingOutput(output) }
                    try? await stream.stopCapture()
                }
            }
        }
        print("DONE")
        exit(code)
    }
}

signal(SIGINT, SIG_IGN)
let sigint = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
sigint.setEventHandler { stopAndExit() }
sigint.resume()
signal(SIGTERM, SIG_IGN)
let sigterm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
sigterm.setEventHandler { stopAndExit() }
sigterm.resume()

Task {
    if flag("--check") {
        let before = CGPreflightScreenCaptureAccess()
        let content = await shareableContent()
        print("{\"ok\":true,\"preflight\":\(before),\"displays\":\(content.displays.count),\"windows\":\(content.windows.count)}")
        exit(0)
    }

    let content = await shareableContent()

    if flag("--list") {
        var list: [[String: Any]] = []
        for w in content.windows where w.windowLayer == 0 && w.frame.width > 80 && w.frame.height > 80 {
            list.append([
                "id": Int(w.windowID),
                "app": w.owningApplication?.applicationName ?? "",
                "title": w.title ?? "",
                "x": Double(w.frame.origin.x), "y": Double(w.frame.origin.y),
                "w": Double(w.frame.width), "h": Double(w.frame.height),
                "onScreen": w.isOnScreen,
            ])
        }
        let data = try! JSONSerialization.data(withJSONObject: list)
        print(String(decoding: data, as: UTF8.self))
        exit(0)
    }

    guard let out = value("--out") else {
        fail("usage: sck-recorder --out FILE.mp4 [--window-id N | --rect x,y,w,h] [--fps 30] [--cursor]")
    }
    let fps = Int(value("--fps") ?? "30") ?? 30
    let config = SCStreamConfiguration()
    let filter: SCContentFilter
    var size: CGSize

    if let idText = value("--window-id"), let id = UInt32(idText) {
        guard let window = content.windows.first(where: { $0.windowID == id }) else { fail("ERROR no window with id \(id)") }
        // The window's own pixels: other windows on top of it don't end up in the video.
        filter = SCContentFilter(desktopIndependentWindow: window)
        size = filter.contentRect.size
    } else {
        let mainID = CGMainDisplayID()
        guard let display = content.displays.first(where: { $0.displayID == mainID }) ?? content.displays.first else {
            fail("ERROR no display")
        }
        filter = SCContentFilter(display: display, excludingWindows: [])
        size = filter.contentRect.size
        if let r = value("--rect") {
            let p = r.split(separator: ",").compactMap { Double($0) }
            guard p.count == 4 else { fail("ERROR --rect needs x,y,w,h") }
            config.sourceRect = CGRect(x: p[0], y: p[1], width: p[2], height: p[3])
            size = config.sourceRect.size
        }
    }
    let scale = CGFloat(filter.pointPixelScale)
    config.width = max(2, Int(size.width * scale) / 2 * 2)
    config.height = max(2, Int(size.height * scale) / 2 * 2)
    config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(fps))
    config.showsCursor = flag("--cursor")
    config.queueDepth = 6
    config.capturesAudio = false
    // In full screen, Chrome's toolbar is a separate child window. Captured along with the page, it makes the
    // content taller than the size worked out above, so everything is shrunk to fit and marks land off target.
    config.includeChildWindows = false

    let recordingConfig = SCRecordingOutputConfiguration()
    recordingConfig.outputURL = URL(fileURLWithPath: out)
    recordingConfig.outputFileType = .mp4
    recordingConfig.videoCodecType = .h264
    let output = SCRecordingOutput(configuration: recordingConfig, delegate: recorder)
    recorder.output = output

    let stream = SCStream(filter: filter, configuration: config, delegate: recorder)
    recorder.stream = stream
    do {
        try stream.addStreamOutput(recorder, type: .screen, sampleHandlerQueue: DispatchQueue(label: "frames"))
        try stream.addRecordingOutput(output)
        try await stream.startCapture()
    } catch {
        fail("ERROR start: \(describe(error))")
    }
    print("SIZE \(config.width)x\(config.height)")

    if let stopFile = value("--stop-file") {
        // Launched as an app with `open`: stdin isn't ours, so watch for the stop file instead,
        // and for the server going away without writing it (crash, SIGKILL), so a recording never runs on forever.
        let parent = value("--parent-pid").flatMap { pid_t($0) }
        let timer = DispatchSource.makeTimerSource(queue: .main)
        timer.schedule(deadline: .now() + .milliseconds(100), repeating: .milliseconds(100))
        timer.setEventHandler {
            let parentGone = parent.map { kill($0, 0) != 0 && errno == ESRCH } ?? false
            if parentGone || FileManager.default.fileExists(atPath: stopFile) { stopAndExit() }
        }
        timer.resume()
        stopTimer = timer
    } else {
        // Stop on q + Enter, or when stdin closes because the parent went away.
        DispatchQueue.global().async {
            while let line = readLine() {
                if line.trimmingCharacters(in: .whitespaces).lowercased().hasPrefix("q") { break }
            }
            stopAndExit()
        }
    }
}

print("PID \(getpid())")
// An app run loop (with no Dock icon or windows), so it also runs properly when launched as SCKRecorder.app.
let app = NSApplication.shared
app.setActivationPolicy(.prohibited)
app.run()
