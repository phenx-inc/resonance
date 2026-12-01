import CoreAudio
import Foundation
import ResonanceDSP

private let system = AudioObjectID(kAudioObjectSystemObject)

struct AudioFailure: LocalizedError {
    let errorDescription: String?
    init(_ message: String) { errorDescription = message }
}

func check(_ status: OSStatus, _ operation: String) throws {
    guard status == noErr else { throw AudioFailure("\(operation) failed (Core Audio \(status)).") }
}

func address(_ selector: AudioObjectPropertySelector,
             _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) -> AudioObjectPropertyAddress {
    AudioObjectPropertyAddress(mSelector: selector, mScope: scope, mElement: kAudioObjectPropertyElementMain)
}

func value<T>(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector, _ initial: T) throws -> T {
    var property = address(selector)
    var result = initial
    var size = UInt32(MemoryLayout<T>.size)
    let status = withUnsafeMutablePointer(to: &result) {
        AudioObjectGetPropertyData(id, &property, 0, nil, &size, $0)
    }
    try check(status, "Read audio property \(selector)")
    return result
}

func string(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector) throws -> String {
    var property = address(selector)
    var result: Unmanaged<CFString>?
    var size = UInt32(MemoryLayout.size(ofValue: result))
    try check(AudioObjectGetPropertyData(id, &property, 0, nil, &size, &result), "Read audio identifier")
    guard let result else { throw AudioFailure("Missing audio identifier.") }
    return result.takeRetainedValue() as String
}

func objects(_ id: AudioObjectID, _ selector: AudioObjectPropertySelector,
             _ scope: AudioObjectPropertyScope = kAudioObjectPropertyScopeGlobal) throws -> [AudioObjectID] {
    var property = address(selector, scope)
    var size: UInt32 = 0
    try check(AudioObjectGetPropertyDataSize(id, &property, 0, nil, &size), "Read audio object list size")
    if size == 0 { return [] }
    let stride = MemoryLayout<AudioObjectID>.stride
    var result = [AudioObjectID](repeating: 0, count: Int(size) / stride)
    let status = result.withUnsafeMutableBufferPointer {
        AudioObjectGetPropertyData(id, &property, 0, nil, &size, $0.baseAddress!)
    }
    try check(status, "Read audio object list")
    return Array(result.prefix(Int(size) / stride))
}

struct Output {
    let id: AudioObjectID
    let uid: String
    let name: String
    let sampleRate: Double
    let channels: UInt32

    var json: [String: Any] { ["uid": uid, "name": name, "sampleRate": sampleRate, "channels": channels] }
}

func formats(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) throws -> [AudioStreamBasicDescription] {
    try objects(id, kAudioDevicePropertyStreams, scope).map {
        try value($0, kAudioStreamPropertyVirtualFormat, AudioStreamBasicDescription())
    }
}

func channelConfiguration(_ id: AudioObjectID, _ scope: AudioObjectPropertyScope) throws -> [UInt32] {
    var property = address(kAudioDevicePropertyStreamConfiguration, scope)
    var size: UInt32 = 0
    try check(AudioObjectGetPropertyDataSize(id, &property, 0, nil, &size), "Read channel configuration size")
    if size == 0 { return [] }
    let storage = UnsafeMutableRawPointer.allocate(
        byteCount: max(Int(size), MemoryLayout<AudioBufferList>.size),
        alignment: MemoryLayout<AudioBufferList>.alignment
    )
    defer { storage.deallocate() }
    try check(AudioObjectGetPropertyData(id, &property, 0, nil, &size, storage), "Read channel configuration")
    return UnsafeMutableAudioBufferListPointer(storage.assumingMemoryBound(to: AudioBufferList.self))
        .map(\.mNumberChannels)
}

func preferredStereoPair(_ id: AudioObjectID, channels: UInt32) -> (UInt32, UInt32) {
    var property = address(kAudioDevicePropertyPreferredChannelsForStereo, kAudioObjectPropertyScopeOutput)
    var pair: [UInt32] = [0, 0]
    var size = UInt32(2 * MemoryLayout<UInt32>.size)
    let status = pair.withUnsafeMutableBufferPointer { pair in
        AudioObjectGetPropertyData(id, &property, 0, nil, &size, pair.baseAddress!)
    }
    if status == noErr, pair[0] != pair[1], pair.allSatisfy({ (1...channels).contains($0) }) {
        return (pair[0] - 1, pair[1] - 1)
    }
    return (0, 1)
}

func bufferChannels(_ format: AudioStreamBasicDescription) -> [UInt32] {
    let channels = format.mChannelsPerFrame
    if channels == 0 { return [] }
    return format.mFormatFlags & kAudioFormatFlagIsNonInterleaved != 0
        ? Array(repeating: 1, count: Int(channels)) : [channels]
}

func pcmPair(
    _ formats: [AudioStreamBasicDescription], channels wanted: (UInt32, UInt32),
    widths expected: [UInt32], sampleRate: Double, label: String, bufferOffset: UInt32 = 0
) throws -> ResonancePCMPair {
    var bufferWidths: [UInt32] = []
    var first: UInt32 = 0
    var left: ResonancePCMChannel?
    var right: ResonancePCMChannel?

    for format in formats {
        let channels = format.mChannelsPerFrame
        guard channels > 0 else { continue }
        let flags = format.mFormatFlags
        let planar = flags & kAudioFormatFlagIsNonInterleaved != 0
        let width = planar ? UInt32(1) : channels

        func channel(_ index: UInt32) throws -> ResonancePCMChannel? {
            guard index >= first, index - first < channels else { return nil }
            let floating = flags & kAudioFormatFlagIsFloat != 0
            let bits = format.mBitsPerChannel
            let bytes = format.mBytesPerFrame / width
            let supported = floating ? ((bits == 32 && bytes == 4) || (bits == 64 && bytes == 8)) :
                (flags & kAudioFormatFlagIsSignedInteger != 0 &&
                 [16, 24, 32].contains(bits) && bytes <= 4 && bits <= bytes * 8)
            guard format.mFormatID == kAudioFormatLinearPCM,
                flags & kAudioFormatFlagIsBigEndian == 0,
                format.mFramesPerPacket == 1, format.mBytesPerFrame % width == 0,
                abs(format.mSampleRate - sampleRate) < 0.5, supported
            else {
                let encoding = floating ? "float" : "integer"
                throw AudioFailure("\(label) reports \(format.mSampleRate) Hz, \(channels)-channel \(bits)-bit \(encoding). The route needs PCM at \(Int(sampleRate)) Hz.")
            }
            let offset = index - first
            return ResonancePCMChannel(
                buffer_index: bufferOffset + UInt32(bufferWidths.count) + (planar ? offset : 0),
                channel_index: planar ? 0 : offset,
                channels_in_buffer: width,
                bytes_per_sample: bytes, bits_per_sample: bits,
                floating_point: floating, high_aligned: flags & kAudioFormatFlagIsAlignedHigh != 0
            )
        }

        if let match = try channel(wanted.0) { left = match }
        if let match = try channel(wanted.1) { right = match }
        bufferWidths.append(contentsOf: bufferChannels(format))
        first += channels
    }
    guard expected == bufferWidths, let left, let right else {
        throw AudioFailure("Could not map \(label) to its audio buffers (Core Audio \(expected), stream formats \(bufferWidths)).")
    }
    return ResonancePCMPair(left: left, right: right, buffer_count: bufferOffset + UInt32(expected.count))
}

func containsTap(_ aggregate: AudioObjectID, uid: String) -> Bool {
    var property = address(kAudioAggregateDevicePropertyTapList)
    var list: Unmanaged<CFArray>?
    var size = UInt32(MemoryLayout.size(ofValue: list))
    guard AudioObjectGetPropertyData(aggregate, &property, 0, nil, &size, &list) == noErr,
        let list else { return false }
    return (list.takeRetainedValue() as NSArray).contains(uid)
}

func processToExclude() -> AudioObjectID? {
    var property = address(kAudioHardwarePropertyTranslatePIDToProcessObject)
    var pid = getpid()
    var process: AudioObjectID = 0
    var size = UInt32(MemoryLayout.size(ofValue: process))
    let status = AudioObjectGetPropertyData(system, &property, UInt32(MemoryLayout<pid_t>.size),
                                           &pid, &size, &process)
    return status == noErr && process != kAudioObjectUnknown ? process : nil
}

func systemTap(output: Output, pair: (UInt32, UInt32), excluded: [AudioObjectID])
throws -> (CATapDescription, (UInt32, UInt32)) {
    var first: UInt32 = 0
    for (index, stream) in try formats(output.id, kAudioObjectPropertyScopeOutput).enumerated() {
        let end = first + stream.mChannelsPerFrame
        if pair.0 >= first && pair.0 < end && pair.1 >= first && pair.1 < end {
            // A device-scoped tap reports the selected hardware stream’s native format and rate.
            return (CATapDescription(excludingProcesses: excluded, deviceUID: output.uid, stream: UInt(index)),
                    (pair.0 - first, pair.1 - first))
        }
        first = end
    }
    return (CATapDescription(stereoGlobalTapButExcludeProcesses: excluded), (0, 1))
}

struct RouteBuffers {
    let capture: ResonancePCMPair
    let playback: ResonancePCMPair
    let physicalInputStreams: UInt32
}

func routeBuffers(
    _ aggregate: AudioObjectID, tap: AudioObjectID, tapUID: String, output: Output,
    capturePair: (UInt32, UInt32), playbackPair: (UInt32, UInt32)
) throws -> RouteBuffers {
    let inputScope = kAudioObjectPropertyScopeInput
    let outputScope = kAudioObjectPropertyScopeOutput
    let hardwareInputWidths = try? channelConfiguration(output.id, inputScope)
    let hardwareInputStreams = try? objects(output.id, kAudioDevicePropertyStreams, inputScope)
    let hardwareWidths = hardwareInputWidths ?? []
    let hardwareStreams = hardwareInputStreams ?? []
    let outputOnly = hardwareWidths.isEmpty && hardwareStreams.isEmpty &&
        (hardwareInputWidths != nil || hardwareInputStreams != nil)
    let deadline = ProcessInfo.processInfo.systemUptime + 3
    repeat {
        do {
            guard try value(aggregate, kAudioDevicePropertyDeviceIsAlive, UInt32(0)) != 0 else {
                throw AudioFailure("Core Audio has not finished preparing \(output.name)’s route.")
            }

            // In the aggregate, physical inputs precede the tap. The callback never reads those inputs.
            var inputWidths = (try? channelConfiguration(aggregate, inputScope)) ?? []
            let tapFormat = try value(tap, kAudioTapPropertyFormat, AudioStreamBasicDescription())
            if inputWidths.isEmpty, outputOnly, containsTap(aggregate, uid: tapUID) {
                // Some drivers expose the capture buffer layout only once the IOProc starts.
                // For an output-only device the tap metadata is enough to validate that buffer at runtime.
                inputWidths = bufferChannels(tapFormat)
            }
            guard inputWidths.starts(with: hardwareWidths), inputWidths.count > hardwareWidths.count,
                hardwareWidths.isEmpty == hardwareStreams.isEmpty,
                outputOnly || (!hardwareWidths.isEmpty && !hardwareStreams.isEmpty)
            else { throw AudioFailure("Core Audio has not exposed a separate capture buffer for \(output.name).") }
            let inputFormats = (try? formats(aggregate, inputScope)) ?? []
            let exposed = inputFormats.count == hardwareStreams.count + 1 ? inputFormats.last : nil
            let captureFormat = exposed.flatMap { $0.mBytesPerFrame > 0 && $0.mSampleRate > 0 ? $0 : nil } ?? tapFormat
            let capture = try pcmPair([captureFormat], channels: capturePair,
                widths: Array(inputWidths.dropFirst(hardwareWidths.count)), sampleRate: output.sampleRate,
                label: "\(output.name) system tap", bufferOffset: UInt32(hardwareWidths.count))
            let playback = try pcmPair(formats(aggregate, outputScope), channels: playbackPair,
                widths: channelConfiguration(aggregate, outputScope), sampleRate: output.sampleRate,
                label: "\(output.name) playback")
            return RouteBuffers(capture: capture, playback: playback, physicalInputStreams: UInt32(hardwareStreams.count))
        } catch {
            if ProcessInfo.processInfo.systemUptime >= deadline { throw error }
            Thread.sleep(forTimeInterval: 0.05)
        }
    } while true
}

struct OutputInventory {
    let outputs: [Output]
    let defaultUID: String?
    let diagnostic: String

    var json: [String: Any] {
        ["devices": outputs.map(\.json), "defaultUID": defaultUID as Any? ?? NSNull(), "diagnostic": diagnostic]
    }
}

func outputInventory() throws -> OutputInventory {
    let defaultID = defaultDevice()
    var devices = try objects(system, kAudioHardwarePropertyDevices)
    if defaultID != 0 && !devices.contains(defaultID) { devices.append(defaultID) }
    var detectedOutputs = 0
    var defaultNote = ""
    let outputs: [Output] = devices.compactMap { id in
        let scope = kAudioObjectPropertyScopeOutput
        let widths = (try? channelConfiguration(id, scope)) ??
            ((try? formats(id, scope)) ?? []).map(\.mChannelsPerFrame)
        let channels = widths.reduce(0, +)
        guard channels > 0 else { return nil }
        detectedOutputs += 1
        let name = (try? string(id, kAudioObjectPropertyName)) ?? "System output"
        guard channels >= 2 else {
            if id == defaultID { defaultNote = "\(name) currently exposes one output channel." }
            return nil
        }
        guard let rate = try? value(id, kAudioDevicePropertyNominalSampleRate, 0.0),
            rate.isFinite, (32_000...384_000).contains(rate) else {
            if id == defaultID { defaultNote = "\(name) is outside the supported 32–384 kHz range." }
            return nil
        }
        guard (try? value(id, kAudioDevicePropertyDeviceIsAlive, UInt32(1))) != 0,
            let uid = try? string(id, kAudioDevicePropertyDeviceUID) else { return nil }
        return Output(id: id, uid: uid, name: name, sampleRate: rate, channels: channels)
    }.sorted { $0.name.localizedStandardCompare($1.name) == .orderedAscending }

    let defaultUID = outputs.first { $0.id == defaultID }?.uid
    if defaultUID != nil { return OutputInventory(outputs: outputs, defaultUID: defaultUID, diagnostic: "") }
    if !outputs.isEmpty {
        let action = "Choose a stereo device from the Output menu."
        return OutputInventory(outputs: outputs, defaultUID: nil,
                               diagnostic: defaultNote.isEmpty ? action : "\(defaultNote) \(action)")
    }
    let note = detectedOutputs == 0 ? "macOS reported no audio output devices to Resonance." :
        "macOS reported \(detectedOutputs) audio output devices. Resonance needs at least two channels at 32–384 kHz."
    return OutputInventory(outputs: [], defaultUID: nil, diagnostic: defaultNote.isEmpty ? note : "\(defaultNote) \(note)")
}

func defaultDevice() -> AudioObjectID {
    (try? value(system, kAudioHardwarePropertyDefaultOutputDevice, AudioObjectID(0))) ?? 0
}

func setDefaultOutput(_ output: Output) throws {
    if defaultDevice() == output.id { return }
    var property = address(kAudioHardwarePropertyDefaultOutputDevice)
    var selected = output.id
    try check(AudioObjectSetPropertyData(system, &property, 0, nil,
                                        UInt32(MemoryLayout<AudioObjectID>.size), &selected),
              "Switch macOS output to \(output.name)")
    // The HAL assignment can be asynchronous. Confirm it before creating a new tap.
    let deadline = ProcessInfo.processInfo.systemUptime + 2
    while defaultDevice() != selected {
        if ProcessInfo.processInfo.systemUptime >= deadline {
            throw AudioFailure("macOS did not switch its output to \(output.name).")
        }
        Thread.sleep(forTimeInterval: 0.025)
    }
}

struct Section: Decodable {
    let b0: Double
    let b1: Double
    let b2: Double
    let a1: Double
    let a2: Double
    let channels: UInt32

    var native: ResonanceSection {
        ResonanceSection(b0: b0, b1: b1, b2: b2, a1: a1, a2: a2, channels: channels)
    }
}

struct Program: Decodable {
    let sections: [Section]
    let gain: Double
    let sampleRate: Double
    let space: Space?
    let fadeMs: Double?
}

struct Space: Decodable {
    struct Reflection: Decodable {
        let frames: UInt32
        let feedback: Double

        var native: ResonanceReflection { ResonanceReflection(frames: frames, feedback: feedback) }
    }

    let wet: Double
    let damping: Double
    let diffusionLeft: UInt32
    let diffusionRight: UInt32
    let reflections: [Reflection]

    func native() throws -> ResonanceSpace {
        guard reflections.count == 4 else { throw AudioFailure("Invalid Space reflections.") }
        return ResonanceSpace(wet: wet, damping: damping, diffusion_left: diffusionLeft,
                              diffusion_right: diffusionRight,
                              reflections: (reflections[0].native, reflections[1].native,
                                            reflections[2].native, reflections[3].native))
    }
}

struct Request: Decodable {
    let id: UInt64
    let command: String
    let uid: String?
    let program: Program?
}

final class Route {
    let output: Output
    let originalDefault: AudioObjectID
    let probe: Bool
    let dsp: OpaquePointer
    private var startedAt: TimeInterval = 0
    private var tap: AudioObjectID = 0
    private var aggregate: AudioObjectID = 0
    private var proc: AudioDeviceIOProcID?
    private var context: OpaquePointer?
    private var started = false
    private var analysisSamples = [Float](repeating: 0, count: Int(RESONANCE_ANALYSIS_FRAMES) * 2)
    private var lastBlocks: UInt32 = 0
    private var lastProgress = ProcessInfo.processInfo.systemUptime

    init(output: Output, probe: Bool, program: Program?) throws {
        self.output = output
        self.probe = probe
        self.originalDefault = defaultDevice()
        guard let dsp = resonance_create(UInt32(output.sampleRate * 0.35)) else {
            throw AudioFailure("Could not allocate the audio engine.")
        }
        self.dsp = dsp
        do {
            if let program { try configure(program, immediate: true) }
            try start()
        } catch {
            close()
            throw error
        }
    }

    private func start() throws {
        let excluded = processToExclude().map { [$0] } ?? []
        let playbackPair = preferredStereoPair(output.id, channels: output.channels)
        let (description, capturePair) = try systemTap(output: output, pair: playbackPair, excluded: excluded)
        if #available(macOS 26.0, *), let bundle = Bundle.main.bundleIdentifier {
            description.bundleIDs = [bundle]
        } else if !probe && excluded.isEmpty {
            throw AudioFailure("Core Audio could not exclude Resonance playback from capture.")
        }
        description.name = "Resonance"
        description.isPrivate = true
        description.isExclusive = true
        description.muteBehavior = probe ? .unmuted : .mutedWhenTapped
        try check(AudioHardwareCreateProcessTap(description, &tap), "Create system audio tap")

        let tapUID = try string(tap, kAudioTapPropertyUID)
        let options: [String: Any] = [
            kAudioAggregateDeviceNameKey: "Resonance Audio Route",
            kAudioAggregateDeviceUIDKey: UUID().uuidString,
            kAudioAggregateDeviceIsPrivateKey: true,
            kAudioAggregateDeviceIsStackedKey: false,
            kAudioAggregateDeviceMainSubDeviceKey: output.uid,
            kAudioAggregateDeviceSubDeviceListKey: [[kAudioSubDeviceUIDKey: output.uid]],
            kAudioAggregateDeviceTapListKey: [[
                kAudioSubTapUIDKey: tapUID,
                kAudioSubTapDriftCompensationKey: true,
                kAudioSubTapDriftCompensationQualityKey: kAudioAggregateDriftCompensationMaxQuality
            ]]
        ]
        try check(AudioHardwareCreateAggregateDevice(options as CFDictionary, &aggregate),
                  "Create private audio route")

        let buffers = try routeBuffers(aggregate, tap: tap, tapUID: tapUID, output: output,
                                       capturePair: capturePair, playbackPair: playbackPair)
        guard let context = resonance_route_create(dsp, probe, buffers.capture, buffers.playback) else {
            throw AudioFailure("Could not allocate the audio route.")
        }
        self.context = context
        try check(resonance_attach(aggregate, context, &proc), "Register audio callback")
        guard let proc else { throw AudioFailure("Core Audio did not register the audio callback.") }
        try check(resonance_disable_device_inputs(aggregate, proc, buffers.physicalInputStreams),
                  "Disable microphone and line-in streams")
        try check(AudioDeviceStart(aggregate, proc), "Start audio route")
        started = true
        startedAt = ProcessInfo.processInfo.systemUptime
        lastProgress = startedAt
    }

    func configure(_ program: Program, immediate: Bool = false) throws {
        guard program.sampleRate.isFinite, abs(program.sampleRate - output.sampleRate) < 0.5 else {
            throw AudioFailure("The output sample rate changed. Restart the audio route.")
        }
        var fadeFrames: UInt32 = 0
        if let fadeMs = program.fadeMs {
            guard fadeMs.isFinite, fadeMs >= 0, fadeMs <= 10_000 else {
                throw AudioFailure("Invalid audio transition duration.")
            }
            fadeFrames = UInt32(output.sampleRate * fadeMs / 1_000.0)
        }
        let sections = program.sections.map(\.native)
        let space = try program.space?.native()
        let accepted = sections.withUnsafeBufferPointer { sections in
            if let space {
                return withUnsafePointer(to: space) {
                    resonance_configure_fade(dsp, sections.baseAddress, sections.count, program.gain, $0, fadeFrames, immediate)
                }
            }
            return resonance_configure_fade(dsp, sections.baseAddress, sections.count, program.gain, nil, fadeFrames, immediate)
        }
        guard accepted else { throw AudioFailure("Audio update rejected. Check the filter and Space settings.") }
    }

    func analysis() -> [String: Any] {
        if probe { return ["samples": NSNull()] }
        let ready = analysisSamples.withUnsafeMutableBufferPointer { resonance_read_analysis(dsp, $0.baseAddress!) }
        if !ready { return ["samples": NSNull()] }
        let bytes = analysisSamples.withUnsafeBytes { Data($0).base64EncodedString() }
        return ["samples": bytes, "sampleRate": output.sampleRate]
    }

    func verify() throws -> ResonanceDSPStats {
        let stats = resonance_stats(dsp)
        let now = ProcessInfo.processInfo.systemUptime
        if stats.blocks != lastBlocks {
            lastBlocks = stats.blocks
            lastProgress = now
        }
        guard defaultDevice() == originalDefault,
            (try? value(output.id, kAudioDevicePropertyDeviceIsAlive, UInt32(1))) != 0,
            let rate = try? value(output.id, kAudioDevicePropertyNominalSampleRate, 0.0),
            abs(rate - output.sampleRate) < 0.5
        else { throw AudioFailure("Audio output changed. Resonance stopped routing.") }
        if (now - startedAt > 1 && stats.invalid_blocks > 4) || now - lastProgress > 4 {
            throw AudioFailure("Core Audio did not deliver a compatible stream. Original audio routing restored.")
        }
        if probe && now - startedAt > 120 {
            throw AudioFailure("No playback detected on \(output.name). Play a local track and try Enable EQ again.")
        }
        return stats
    }

    func close() {
        let stopped = !started || AudioDeviceStop(aggregate, proc) == noErr
        started = false
        if let proc {
            let detached = AudioDeviceDestroyIOProcID(aggregate, proc) == noErr
            // Let the OS tear down the private route if the callback may still be running.
            if !stopped && !detached { _exit(EXIT_FAILURE) }
            self.proc = nil
        }
        if aggregate != 0 { AudioHardwareDestroyAggregateDevice(aggregate); aggregate = 0 }
        if tap != 0 { AudioHardwareDestroyProcessTap(tap); tap = 0 }
        if let context { resonance_route_destroy(context); self.context = nil }
    }

    deinit {
        close()
        resonance_destroy(dsp)
    }
}

final class AudioService {
    private var route: Route?
    private var verifiedRoute: (uid: String, sampleRate: Double, defaultDevice: AudioObjectID)?

    private func output(_ uid: String?) throws -> Output {
        let inventory = try outputInventory()
        guard let selected = uid ?? inventory.defaultUID,
              let output = inventory.outputs.first(where: { $0.uid == selected }) else {
            throw AudioFailure(uid == nil ? inventory.diagnostic : "The selected audio device is unavailable.")
        }
        return output
    }

    func handle(_ request: Request) throws -> [String: Any] {
        switch request.command {
        case "devices":
            return try outputInventory().json
        case "analysis":
            return route?.analysis() ?? ["samples": NSNull()]
        case "selectOutput":
            guard let uid = request.uid else { throw AudioFailure("Choose an audio output.") }
            let selected = try output(uid)
            route = nil
            verifiedRoute = nil
            try setDefaultOutput(selected)
            return try outputInventory().json
        case "probe":
            route = nil
            verifiedRoute = nil
            route = try Route(output: output(request.uid), probe: true, program: nil)
            return ["mode": "probe"]
        case "start":
            let output = try output(request.uid)
            guard let verifiedRoute, verifiedRoute.uid == output.uid,
                verifiedRoute.defaultDevice == defaultDevice(),
                abs(verifiedRoute.sampleRate - output.sampleRate) < 0.5
            else { throw AudioFailure("Playback changed before EQ could start. Play audio through \(output.name) and try again.") }
            guard let program = request.program else { throw AudioFailure("Missing EQ program.") }
            route = nil
            route = try Route(output: output, probe: false, program: program)
            return ["mode": "active"]
        case "configure":
            guard let route, !route.probe, let program = request.program else {
                throw AudioFailure("The audio route is stopped.")
            }
            do {
                _ = try route.verify()
            } catch {
                self.route = nil
                verifiedRoute = nil
                throw error
            }
            try route.configure(program)
            return ["mode": "active"]
        case "stop":
            route = nil
            verifiedRoute = nil
            return ["mode": "off"]
        case "status":
            guard let current = route else { return ["mode": "off"] }
            do {
                let stats = try current.verify()
                if current.probe && stats.signal_blocks > 0 {
                    verifiedRoute = (current.output.uid, current.output.sampleRate, current.originalDefault)
                    route = nil
                    return ["mode": "ready"]
                }
                return [
                    "mode": current.probe ? "probe" : "active",
                    "blocks": stats.blocks,
                    "signalBlocks": stats.signal_blocks,
                    "clippedFrames": stats.clipped_frames
                ]
            } catch {
                route = nil
                verifiedRoute = nil
                throw error
            }
        default:
            throw AudioFailure("Unknown audio command.")
        }
    }
}

let service = AudioService()
let decoder = JSONDecoder()
// stdout carries only request/reply messages. EOF closes the private audio route.
while let line = readLine() {
    var id: UInt64 = 0
    let response: [String: Any]
    do {
        let request = try decoder.decode(Request.self, from: Data(line.utf8))
        id = request.id
        response = ["id": id, "result": try service.handle(request)]
    } catch {
        response = ["id": id, "error": error.localizedDescription]
    }
    if let data = try? JSONSerialization.data(withJSONObject: response) {
        print(String(decoding: data, as: UTF8.self))
        fflush(nil)
    }
}
