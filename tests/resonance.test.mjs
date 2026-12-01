import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { compile, estimatedLoudnessDb, filter, filterResponse, flat, references, response } from "../build/desktop/eq.js";
import { Controller } from "../build/desktop/controller.js";
import { callControl, openControl } from "../build/desktop/control.js";
import { AudioBackend, AudioCheckInterrupted } from "../build/desktop/audio.js";
import { analysisFrames, createSignalAnalyzer, spectrumBands, spectrumFrequency } from "../build/desktop/signal-data.js";
import { decodeSpotifyPlayback, SpotifyMonitor } from "../build/desktop/spotify.js";
import { applySpace } from "../build/desktop/space-dsp.js";

const band = filter("peak", 1_000, 1, 1);

test("live signal analysis measures stereo peaks and locates a tone in the spectrum", () => {
  const rate = 48_000;
  const tone = 750;
  const input = new Float32Array(analysisFrames * 2);
  for (let i = 0; i < analysisFrames; i++) {
    const phase = 2 * Math.PI * i * tone / rate;
    input[i * 2] = .8 * Math.sin(phase);
    input[i * 2 + 1] = -.4 * Math.sin(phase);
  }
  const analyze = createSignalAnalyzer();
  const frame = analyze(input, rate);
  assert.equal(frame.spectrum.length, spectrumBands);
  assert.ok(Math.abs(frame.peak[0] - .8) < 1e-6 && Math.abs(frame.peak[1] - .4) < 1e-6);
  assert.ok(Math.abs(frame.rms[0] - .8 / Math.SQRT2) < 1e-6);
  const strongest = frame.spectrum.indexOf(Math.max(...frame.spectrum));
  const center = spectrumFrequency((strongest + .5) / spectrumBands, frame.upperHz);
  assert.ok(Math.abs(center - tone) / tone < .15);
  assert.equal(analyze(input, 32_000).upperHz, 16_000);
  assert.ok(analyze(new Float32Array(input.length), rate).spectrum.every(value => value === 0));
});

test("the macOS audio backend prefers an executable bundled helper and falls back to the dev build",
  { skip: process.platform !== "darwin" }, async t => {
    const directory = await mkdtemp(join(tmpdir(), "resonance-helper-"));
    t.after(() => rm(directory, { recursive: true, force: true }));
    const resources = join(directory, "Resonance.app", "Contents", "Resources");
    const desktop = join(directory, "build", "desktop");
    const packaged = join(resources, "Resonance Audio.app", "Contents", "MacOS", "ResonanceAudio");
    const development = join(desktop, "..", "ResonanceAudio");
    async function helper(path, source, mode) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "#!/bin/sh\nread request\nprintf '%s\\n' '{\"id\":1,\"result\":\"" + source + "\"}'\n",
        { mode });
    }
    assert.equal(new AudioBackend(resources, desktop).available, false);
    await helper(development, "development", 0o700);
    await helper(packaged, "bundled", 0o600);

    const devBuild = new AudioBackend(resources, desktop);
    try { assert.equal(await devBuild.request("devices"), "development"); }
    finally { await devBuild.close(); }

    await chmod(packaged, 0o700);
    const bundle = new AudioBackend(resources, desktop);
    try { assert.equal(await bundle.request("devices"), "bundled"); }
    finally { await bundle.close(); }
  });

test("stereo biquad response and automatic headroom at standard rates", () => {
  for (const sampleRate of [44_100, 48_000, 96_000]) {
    const preset = { ...flat("General"), filters: [{ ...band, gain_db: 6, channels: "left" }] };
    const result = compile(preset, sampleRate);
    assert.ok(Math.abs(result.preamp + 7) < .001);
    assert.ok(result.headroom >= 1);
    const [left, right] = response(result.program, 1_000);
    assert.ok(Math.abs(left - right - 6) < 1e-8);
    const [boost, dry] = filterResponse(result.program, 1_000);
    assert.ok(Math.abs(boost - 6) < 1e-8);
    assert.ok(Math.abs(dry) < 1e-8);
    const bypass = compile(preset, sampleRate, true);
    assert.deepEqual(response(bypass.program, 1_000), [0, 0]);
    for (const reference of references) assert.ok(compile(reference, sampleRate).headroom >= 1);
  }
});

test("proposal validation rejects out-of-range gains and preserves automatic headroom on strong stacks", () => {
  const preset = flat("General");
  assert.throws(() => compile(preset, 48_000, false, [{ ...band, gain_db: 12.01 }]), /Band 1 gain/);
  assert.throws(() => compile(preset, 48_000, false, [{ ...band, gain_db: -18.01 }]), /Band 1 gain/);
  assert.throws(() => compile(preset, 48_000, false, [{ ...band, q: Infinity }]), /Band 1 Q/);
  const strong = compile(preset, 48_000, false, [{ ...band, gain_db: 8 }, { ...band, gain_db: 8 }]);
  assert.ok(strong.headroom >= 1);
  assert.ok(Math.abs(strong.preamp + 17) < .01);
});

test("Space preserves dry onset and gives Grand Hall a longer stereo tail than Chamber", () => {
  const preset = flat("General");
  const rate = 48_000;
  assert.equal(compile(preset, rate).program.space, undefined);
  const hall = { ...preset, space: { room: "grand_hall", amount: 100 } };
  assert.equal(compile(hall, rate, true).program.space, undefined);
  assert.throws(() => compile({ ...hall, space: { room: "off", amount: 25 } }, rate), /Space amount/);
  const tail = (room) => {
    const { program } = compile({ ...hall, space: { ...hall.space, room } }, rate);
    const left = new Float32Array(rate * 2);
    const right = new Float32Array(left.length);
    left[0] = program.gain;
    applySpace(program.space, left, right);
    assert.equal(left[0], Math.fround(program.gain));
    assert.equal(right[0], 0);
    assert.ok(right.some(sample => sample !== 0));
    return right.subarray(rate).reduce((energy, sample) => energy + sample ** 2, 0);
  };
  assert.ok(tail("grand_hall") > 100 * tail("chamber"));
});

test("Space previews stack onto the active EQ, compare dry, and survive saving and reload", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-space-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "presets.json");
  const controller = new Controller({ available: false }, file);
  await controller.load();
  controller.setMcpAvailable(true);
  const current = () => controller.agent("get_current_eq", {});
  const args = { expected_revision: current().revision, rationale: "Try a Grand Hall" };
  const apply = id => controller.agent("apply_eq", { expected_revision: args.expected_revision, proposal_id: id, mode: "preview" });
  const eq = controller.agent("propose_track_eq", { ...args, filters: [band] });
  await apply(eq.proposal_id);
  const hall = { room: "grand_hall", amount: 28 };
  const preview = controller.agent("propose_space", { ...args, ...hall });
  assert.deepEqual(current().activeSpace, { room: "off", amount: 0 });
  await apply(preview.proposal_id);
  assert.deepEqual(current().activeDelta, [band]);
  assert.deepEqual(current().activeSpace, hall);
  await controller.action("setPreviewEnabled", { previewId: preview.proposal_id, enabled: false });
  assert.deepEqual(current().activeDelta, []);
  assert.deepEqual(current().activeSpace, { room: "off", amount: 0 });
  const saved = await controller.action("savePreset", { name: "Grand Hall", previewId: preview.proposal_id });
  assert.deepEqual(saved.baseline.space, hall);
  assert.deepEqual(saved.baseline.filters, [band]);
  const restored = new Controller({ available: false }, file);
  await restored.load();
  assert.deepEqual(restored.snapshot().baseline.space, hall);
});

test("switching references keeps the recommendation and replays a compatible EQ and Space preview", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-preserve-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = { uid: "dac", name: "Test DAC", sampleRate: 48_000, channels: 2 };
  let audible;
  const controller = new Controller({ available: true, async request(command, uid, program) {
    if (command === "devices") return { devices: [output], defaultUID: output.uid };
    if (command === "probe") return { mode: "ready" };
    if (command === "start" || command === "configure") { audible = program; return { mode: "active" }; }
    throw new Error(command);
  } }, join(directory, "presets.json"));
  await controller.load();
  controller.setMcpAvailable(true);
  await controller.tick();
  await controller.tick();
  const crowded = await controller.action("importPreset", { ...flat("General"), filters: Array(24).fill(band) });
  await controller.action("selectPreset", "flat");
  const hall = { room: "grand_hall", amount: 28 };
  await controller.chatPreview({ filters: [{ type: band.type, frequency_hz: band.frequency_hz, gain_db: band.gain_db, q: band.q }],
    space: hall, rationale: "Keep the bass and hall" }, controller.chatAudio(false).stamp, false);
  const before = controller.snapshot();
  const staged = controller.agent("propose_space", { ...hall, expected_revision: before.revision, rationale: "A staged change" });
  const switched = await controller.action("selectPreset", "edition-xs-v2");
  assert.notEqual(switched.revision, before.revision);
  assert.equal(switched.preview.id, before.preview.id);
  assert.equal(switched.preview.enabled, true);
  assert.equal(switched.preview.rationale, before.preview.rationale);
  const rawSwitched = compile({ ...switched.baseline, space: hall }, output.sampleRate, false, [band]).program;
  assert.deepEqual(audible.sections, rawSwitched.sections);
  assert.deepEqual(audible.space, rawSwitched.space);
  const baselineLoudness = estimatedLoudnessDb(compile(switched.baseline, output.sampleRate).program);
  assert.ok(Math.abs(estimatedLoudnessDb(audible) - Math.min(baselineLoudness, estimatedLoudnessDb(rawSwitched))) < 1e-6);
  assert.throws(() => controller.agent("apply_eq", { mode: "preview", proposal_id: staged.proposal_id,
    expected_revision: switched.revision }), /stale/);

  const full = await controller.action("selectPreset", crowded.baseline.id);
  assert.equal(full.preview.id, before.preview.id);
  assert.equal(full.preview.enabled, false);
  assert.match(full.preview.unavailableReason, /24 active bands/);
  assert.deepEqual(audible, compile(full.baseline, output.sampleRate).program);
  await assert.rejects(controller.action("setPreviewEnabled", { previewId: full.preview.id, enabled: true }), /24 active bands/);
  const compatible = await controller.action("selectPreset", "flat");
  assert.equal(compatible.preview.id, before.preview.id);
  assert.equal(compatible.preview.unavailableReason, undefined);
  assert.equal(compatible.preview.enabled, false);
  await controller.action("setPreviewEnabled", { previewId: compatible.preview.id, enabled: true });
  assert.deepEqual(audible, compile({ ...compatible.baseline, space: hall }, output.sampleRate, false, [band]).program);

  await controller.agent("recommend_preset", { preset_id: "edition-xs-v2", expected_revision: compatible.revision, rationale: "A named recommendation" });
  const namedProgram = audible;
  const named = (await controller.action("selectPreset", "edition-xs-v1")).preview;
  assert.equal(named.preset.id, "edition-xs-v2");
  assert.deepEqual(audible, namedProgram);
});

test("presets persist and validated MCP previews apply immediately in the current context", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "presets.json");
  const controller = new Controller({ available: false }, file);
  await controller.load();
  assert.throws(() => controller.agent("get_current_eq", {}), /Enable MCP/);
  controller.setMcpAvailable(true);
  assert.equal(controller.snapshot().agentAccess, true);
  assert.ok(controller.snapshot().presets.some(preset => preset.name === "Status Pro X · Cinematic Reference"));
  assert.ok(controller.snapshot().presets.some(preset => preset.name === "AirPods Pro 3 · Flat"));
  const edition = await controller.action("selectPreset", "edition-xs-v2");
  assert.equal(edition.profile, "Edition XS");
  assert.equal(edition.baseline.name, "Edition XS · Cinematic Reference V2");
  const initial = controller.snapshot();
  await controller.action("edit", { ...initial.working, preamp_db: -9 });
  const edited = await controller.action("savePreset", "Evening");
  assert.equal(edited.baseline.name, "Evening");
  const restored = new Controller({ available: false }, file);
  await restored.load();
  assert.deepEqual(restored.snapshot().baseline, edited.baseline);
  const { revision } = controller.agent("get_current_eq", {});
  assert.deepEqual(controller.agent("get_output_device", {}), { output: null, routing: "off", revision });
  assert.equal(controller.agent("list_presets", {}).selected, edited.baseline.id);
  assert.throws(() => controller.agent("get_now_playing", {}), /Unknown MCP tool/);
  const { proposal_id } = controller.agent("propose_track_eq", {
    expected_revision: revision, rationale: "Slight vocal presence increase", filters: [band],
  });
  assert.equal(controller.snapshot().preview, null);
  const apply = { proposal_id, expected_revision: revision, mode: "preview" };
  assert.throws(() => controller.agent("apply_eq", { ...apply, expected_revision: "old" }), /stale/);
  assert.deepEqual(await controller.agent("apply_eq", apply), { status: "preview_applied" });
  assert.deepEqual(await controller.agent("apply_eq", apply), { status: "preview_applied" });
  assert.deepEqual(controller.snapshot().preview.filters, [band]);
  await controller.action("setPreviewEnabled", { previewId: proposal_id, enabled: false });
  assert.deepEqual(controller.agent("get_current_eq", {}).activeDelta, []);
  assert.deepEqual(await controller.agent("apply_eq", apply), { status: "preview_paused" });
  assert.equal(controller.snapshot().preview.enabled, false);
  assert.deepEqual(await controller.agent("cancel_preview", { proposal_id, expected_revision: revision }),
    { status: "preview_ended" });
  assert.equal(controller.snapshot().preview, null);
  const second = controller.agent("propose_track_eq", {
    expected_revision: revision, rationale: "Slight presence increase for a second preview", filters: [band],
  });
  await controller.agent("apply_eq", { proposal_id: second.proposal_id, expected_revision: revision, mode: "preview" });
  await controller.action("agentAccess", false);
  assert.equal(controller.snapshot().preview, null);
  await controller.action("agentAccess", true);
  assert.throws(() => controller.agent("propose_track_eq", {
    expected_revision: revision, rationale: "Old context", filters: [band],
  }), /context changed/);
});

test("shared song context and a named recommendation stay temporary until the listener saves", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-listening-context-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "presets.json");
  const output = { uid: "dac", name: "Test DAC", sampleRate: 44_100, channels: 2 };
  let audible;
  let failConfigure = false;
  const audio = {
    available: true,
    async request(command, uid, program) {
      switch (command) {
        case "devices": return { devices: [output], defaultUID: output.uid };
        case "probe": return { mode: "probe" };
        case "status": return { mode: "ready" };
        case "start":
        case "configure":
          if (failConfigure) throw new Error("Audio backend rejected the preview.");
          assert.equal(uid, output.uid);
          audible = program;
          return { mode: "active" };
        default: throw new Error("Unexpected command " + command);
      }
    },
  };
  const controller = new Controller(audio, file);
  await controller.load();
  await assert.rejects(controller.action("shareSong", { title: "Evening Song" }), /Enable MCP/);
  controller.setMcpAvailable(true);
  await controller.tick();
  await controller.tick();
  const chosen = await controller.action("savePreset", "Evening");
  const settings = await readFile(file, "utf8");
  const reference = audible;
  const before = controller.agent("get_listening_context", {});
  assert.equal(before.song, null);
  assert.equal(before.preferredPresets[0].id, chosen.baseline.id);
  await controller.action("shareSong", { title: " Evening Song ", artist: "Example Artist" });
  const context = controller.agent("get_listening_context", {});
  assert.deepEqual(context.song, { title: "Evening Song", artist: "Example Artist" });
  assert.equal(context.referencePreset.name, "Evening");
  const recommendation = { preset_id: "edition-xs-v2", rationale: "Try the Edition XS tuning" };
  assert.throws(() => controller.agent("recommend_preset", { ...recommendation, expected_revision: before.revision }),
    /context changed/);
  const args = { ...recommendation, expected_revision: context.revision };
  failConfigure = true;
  await assert.rejects(controller.agent("recommend_preset", args), /Audio backend rejected/);
  assert.equal(controller.snapshot().preview, null);
  assert.equal(audible, reference);
  failConfigure = false;
  const first = await controller.agent("recommend_preset", args);
  assert.equal(first.status, "preview_applied");
  const { previewPreset } = controller.agent("get_current_eq", {});
  assert.equal(previewPreset.id, args.preset_id);
  const previewProgram = compile(previewPreset, output.sampleRate).program;
  assert.deepEqual(audible, previewProgram);
  const toggle = { previewId: first.proposal_id, enabled: false };
  failConfigure = true;
  await assert.rejects(controller.action("setPreviewEnabled", toggle), /Audio backend rejected/);
  assert.equal(controller.snapshot().preview.enabled, true);
  assert.deepEqual(audible, previewProgram);
  failConfigure = false;
  const paused = await controller.action("setPreviewEnabled", toggle);
  assert.equal(paused.preview.id, first.proposal_id);
  assert.equal(paused.preview.enabled, false);
  assert.equal(controller.agent("get_current_eq", {}).previewPreset, null);
  assert.deepEqual(audible.sections, reference.sections);
  // While comparing Working audio vs AI preview, loudness matching attenuates the louder arm so A/B switching is level-matched.
  assert.ok(Math.abs(estimatedLoudnessDb(audible) - estimatedLoudnessDb(previewProgram)) < 1e-6);
  await controller.action("matchPreviewLoudness", false);
  assert.deepEqual(audible, reference);
  await controller.action("matchPreviewLoudness", true);
  await controller.action("setPreviewEnabled", { ...toggle, enabled: true });
  assert.deepEqual(audible, previewProgram);
  assert.equal(await readFile(file, "utf8"), settings);
  await controller.action("dismiss", first.proposal_id);
  assert.deepEqual(audible, reference);
  await assert.rejects(controller.action("setPreviewEnabled", toggle), /preview changed/);
  await assert.rejects(controller.action("savePreset", { name: "Track preview", previewId: first.proposal_id }),
    /preview changed/);

  const second = await controller.agent("recommend_preset", args);
  const saved = await controller.action("savePreset", { name: "Track preview", previewId: second.proposal_id });
  assert.equal(saved.preview, null);
  assert.equal(saved.profile, "Edition XS");
  assert.deepEqual(saved.baseline.filters, previewPreset.filters);
  assert.deepEqual(audible, previewProgram);
  assert.ok(saved.presets.some(preset => preset.id === chosen.baseline.id));
  assert.ok(saved.presets.some(preset => preset.id === previewPreset.id));
  const reloaded = new Controller(audio, file);
  await reloaded.load();
  assert.deepEqual(reloaded.snapshot().baseline, saved.baseline);
  assert.equal(reloaded.snapshot().sharedSong, null);
  assert.doesNotMatch(await readFile(file, "utf8"), /Evening Song|Example Artist/);
  await controller.action("agentAccess", false);
  assert.equal(controller.snapshot().sharedSong, null);
});

test("manually saving an adjustment preview keeps its audible filters", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-save-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new Controller({ available: false }, join(directory, "presets.json"));
  await controller.load();
  controller.setMcpAvailable(true);
  const { working } = controller.snapshot();
  const reference = await controller.action("edit", { ...working, filters: Array(24).fill({ ...band, enabled: false }) });
  const { proposal_id } = controller.agent("propose_track_eq", {
    expected_revision: reference.revision, rationale: "Slight vocal presence increase", filters: [band],
  });
  await controller.agent("apply_eq", { proposal_id, expected_revision: reference.revision, mode: "preview" });
  const preview = controller.snapshot();
  await controller.action("setPreviewEnabled", { previewId: proposal_id, enabled: false });
  const saved = await controller.action("savePreset", { name: "Vocal presence", previewId: proposal_id });
  assert.deepEqual(saved.baseline.filters, [band]);
  assert.deepEqual(saved.curve.map(point => point.active), preview.curve.map(point => point.active));
  assert.equal(saved.preamp, preview.preamp);
});

test("Spotify playback only publishes a canonical track link and requested display fields", () => {
  const id = "4uLU6hMCjMI75M1A2tKUQC";
  const record = {
    state: "playing", uri: "spotify:track:" + id, title: "Example Song",
    artist: "Example Artist", album: "Example Album", extra: "ignored",
  };
  assert.deepEqual(decodeSpotifyPlayback(JSON.stringify(record)), {
    state: "playing", title: record.title, artist: record.artist, album: record.album,
    url: "https://open.spotify.com/track/" + id,
  });
  assert.deepEqual(decodeSpotifyPlayback(JSON.stringify({ ...record, state: "paused" })), { state: "paused" });
  for (const uri of ["spotify:local:Artist:Album:Track:2", "https://open.spotify.com.invalid/track/" + id]) {
    assert.deepEqual(decodeSpotifyPlayback(JSON.stringify({ ...record, uri })), { state: "unavailable" });
  }
});

test("turning off Spotify clears its state and ignores a pending track response", async () => {
  const deferred = Promise.withResolvers();
  let requested;
  const monitor = new SpotifyMonitor(signal => { requested = signal; return deferred.promise; });
  await monitor.poll();
  assert.equal(requested, undefined);
  monitor.setEnabled(true);
  const pending = monitor.poll();
  assert.equal(monitor.snapshot.state, "checking");
  monitor.setEnabled(false);
  assert.equal(requested.aborted, true);
  deferred.resolve({ state: "playing", title: "Stale response" });
  await pending;
  assert.deepEqual(monitor.snapshot, { state: "off" });
});

test("Spotify transport validates commands and replaces a stale Now Playing poll", async () => {
  const old = Promise.withResolvers();
  const requests = [];
  const monitor = new SpotifyMonitor((signal, command) => {
    requests.push({ signal, command });
    return command ? Promise.resolve({ state: "paused" }) : old.promise;
  });
  await assert.rejects(monitor.transport("toggle"), /Show Spotify/);
  monitor.setEnabled(true);
  const pending = monitor.poll();
  await assert.rejects(monitor.transport("unknown"), /Unknown Spotify/);
  await monitor.transport("toggle");
  assert.equal(requests[0].signal.aborted, true);
  await monitor.transport("previous");
  await monitor.transport("next");
  assert.deepEqual(requests.map(request => request.command), [undefined, "toggle", "previous", "next"]);
  old.resolve({ state: "playing", title: "Stale" });
  await pending;
  assert.deepEqual(monitor.snapshot, { state: "paused" });
});

test("Spotify sharing defaults on, follows playback, and persists opt-outs", {
  skip: process.platform !== "darwin",
}, async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-spotify-sharing-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "presets.json");
  let playback = {
    state: "playing", title: "First track", artist: "Example artist", album: "Example album",
    url: "https://open.spotify.com/track/0000000000000000000000",
  };
  const spotify = new SpotifyMonitor(async () => playback);
  const controller = new Controller({ available: false }, file, spotify);
  await controller.load();
  const song = () => controller.agent("get_listening_context", {}).song;

  await assert.rejects(controller.action("spotifySharing", true), /Enable MCP/);
  controller.setMcpAvailable(true);
  assert.equal(controller.spotifyEnabled, true);
  assert.equal(controller.spotifySharingEnabled, true);
  spotify.setEnabled(true);
  await spotify.poll();
  assert.deepEqual(song(), { title: "First track", artist: "Example artist" });
  playback = { ...playback, title: "Second track" };
  await spotify.poll();
  assert.deepEqual(song(), { title: "Second track", artist: "Example artist" });

  await controller.action("shareSong", { title: "Fallback" });
  assert.equal(song().title, "Second track");
  const playing = playback;
  playback = { state: "paused" };
  await spotify.poll();
  assert.deepEqual(song(), { title: "Fallback", artist: "" });
  await controller.action("clearSong");
  assert.equal(song(), null);

  playback = playing;
  await spotify.poll();
  await controller.action("spotifySharing", false);
  assert.equal(song(), null);
  const reloaded = new Controller({ available: false }, file, spotify);
  await reloaded.load();
  reloaded.setMcpAvailable(true);
  assert.equal(reloaded.agent("get_listening_context", {}).song, null);
  await controller.action("spotifySharing", true);
  await controller.action("spotifyAccess", false);
  await assert.rejects(controller.action("spotifySharing", true), /Show Spotify/);
  await controller.action("spotifyAccess", true);
  assert.equal(song(), null);
  await controller.action("spotifySharing", true);
  await controller.action("agentAccess", false);
  assert.throws(song, /Enable MCP/);
  await reloaded.load();
  assert.throws(() => reloaded.agent("get_listening_context", {}), /Enable MCP/);
  await controller.action("agentAccess", true);
  assert.equal(song(), null);
});

test("a device change releases the route and invalidates outstanding proposals", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-route-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = { uid: "output-1", name: "Test DAC", sampleRate: 48_000 };
  let defaultUID = output.uid;
  const commands = [];
  const backend = {
    available: true,
    async request(command) {
      commands.push(command);
      switch (command) {
        case "devices": return { devices: [output], defaultUID };
        case "probe": return { mode: "probe" };
        case "status": return { mode: "ready" };
        case "start": return { mode: "active" };
        case "stop": return { mode: "off" };
        default: throw new Error("Unexpected command " + command);
      }
    },
  };
  const controller = new Controller(backend, join(directory, "presets.json"));
  await controller.load();
  await controller.action("enable");
  await controller.tick();
  await controller.tick();
  assert.equal(controller.snapshot().route.mode, "active");
  const revision = controller.snapshot().revision;
  defaultUID = null;
  await controller.tick();
  assert.equal(commands.at(-1), "stop");
  assert.equal(controller.snapshot().route.mode, "off");
  assert.notEqual(controller.snapshot().revision, revision);
});

test("an unavailable default output leaves detected stereo devices selectable", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-output-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dac = { uid: "dac", name: "Test DAC", sampleRate: 44_100, channels: 2 };
  const controller = new Controller({
    available: true,
    async request(command, uid) {
      assert.ok(command === "devices" || command === "selectOutput");
      return { devices: [dac], defaultUID: uid ?? null, diagnostic: uid ? "" : "The default output has one channel." };
    },
  }, join(directory, "presets.json"));
  await controller.load();
  assert.equal(controller.snapshot().device, null);
  assert.equal(controller.snapshot().outputDiagnostic, "The default output has one channel.");
  assert.deepEqual((await controller.action("selectOutput", dac.uid)).device, dac);
});

test("startup enables EQ automatically after the current output delivers audio", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-default-eq-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const dac = { uid: "dac", name: "Test DAC", sampleRate: 44_100, channels: 2 };
  const calls = [];
  let signal = false;
  const controller = new Controller({
    available: true,
    async request(command, uid) {
      calls.push([command, uid]);
      if (command === "devices") return { devices: [dac], defaultUID: dac.uid, diagnostic: "" };
      if (command === "probe") return { mode: "probe" };
      if (command === "status") return { mode: signal ? "ready" : "probe" };
      if (command === "start") return { mode: "active" };
      if (command === "stop") return { mode: "off" };
      throw new Error("Unexpected command " + command);
    },
  }, join(directory, "presets.json"));
  await controller.load();
  assert.equal(controller.snapshot().enablingEQ, true);
  await controller.tick();
  await controller.tick();
  assert.deepEqual(calls.slice(-3), [["probe", dac.uid], ["devices", undefined], ["status", undefined]]);
  signal = true;
  await controller.tick();
  assert.deepEqual(calls.at(-1), ["start", dac.uid]);
  assert.equal(controller.snapshot().route.mode, "active");
  await controller.action("stop");
  await controller.tick();
  assert.equal(controller.snapshot().route.mode, "off");
});

test("choosing an output switches macOS and automatically enables EQ from any route state", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-switch-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const a = { uid: "speakers", name: "Speakers", sampleRate: 48_000, channels: 2 };
  const b = { uid: "dac", name: "Test DAC", sampleRate: 44_100, channels: 2 };

  for (const priorMode of ["off", "probe", "active"]) {
    let defaultUID = a.uid;
    const calls = [];
    const controller = new Controller({
      available: true,
      async request(command, uid, program) {
        calls.push([command, uid]);
        switch (command) {
          case "selectOutput":
            defaultUID = uid;
            return { devices: [a, b], defaultUID, diagnostic: "" };
          case "devices":
            return { devices: [a, b], defaultUID, diagnostic: "" };
          case "probe":
            assert.equal(uid, defaultUID);
            return { mode: "probe" };
          case "status": return { mode: "ready" };
          case "start":
            assert.equal(uid, defaultUID);
            assert.equal(program.sampleRate, uid === b.uid ? b.sampleRate : a.sampleRate);
            return { mode: "active" };
          case "stop": return { mode: "off" };
          default: throw new Error("Unexpected command " + command);
        }
      },
    }, join(directory, "presets.json"));
    await controller.load();
    if (priorMode !== "off") {
      await controller.action("enable");
      await controller.tick();
    }
    if (priorMode === "active") await controller.tick();
    assert.equal(controller.snapshot().route.mode, priorMode);

    const switched = await controller.action("selectOutput", b.uid);
    assert.deepEqual(calls.at(-1), ["selectOutput", b.uid]);
    assert.equal(calls.some(([command]) => command === "stop"), priorMode !== "off");
    assert.equal(switched.device.uid, b.uid);
    assert.equal(switched.enablingEQ, true);
    await controller.tick();
    assert.deepEqual(calls.at(-1), ["probe", b.uid]);
    await controller.tick();
    assert.deepEqual(calls.at(-1), ["start", b.uid]);
    assert.equal(controller.snapshot().route.mode, "active");
    assert.equal(controller.snapshot().enablingEQ, false);
  }
});

test("switching outputs can interrupt an unanswered audio check and recheck the new output", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-interrupt-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const devices = [
    { uid: "first", name: "First", sampleRate: 48_000, channels: 2 },
    { uid: "second", name: "Second", sampleRate: 44_100, channels: 2 },
  ];
  const waiting = Promise.withResolvers();
  const firstProbe = Promise.withResolvers();
  let defaultUID = "first";
  const controller = new Controller({
    available: true,
    interruptProbe() {
      firstProbe.reject(new AudioCheckInterrupted("Output changed."));
      return true;
    },
    async request(command, uid) {
      if (command === "probe" && uid === "first") {
        waiting.resolve();
        return firstProbe.promise;
      }
      if (command === "selectOutput") defaultUID = uid;
      if (command === "devices" || command === "selectOutput") return { devices, defaultUID, diagnostic: "" };
      if (command === "probe" && uid === "second") return { mode: "probe" };
      throw new Error("Unexpected command " + command);
    },
  }, join(directory, "presets.json"));
  await controller.load();
  await controller.action("enable");
  const checking = controller.run(() => controller.tick());
  await waiting.promise;
  const interrupted = controller.interruptProbeForOutput("second");
  assert.equal(interrupted, true);
  await checking;
  const switched = await controller.run(() => controller.action("selectOutput", "second"));
  assert.equal(switched.enablingEQ, true);
  await controller.tick();
  assert.equal(controller.snapshot().route.mode, "probe");
});

async function invokeMcp(socket) {
  const child = spawn(process.execPath, ["build/desktop/mcp.js"], {
    stdio: ["pipe", "pipe", "inherit"], env: { ...process.env, RESONANCE_SOCKET: socket },
  });
  const output = [];
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", data => output.push(data));
  child.stdin.end([
    { id: 1, method: "initialize", params: { protocolVersion: "2025-11-25" } },
    { method: "notifications/initialized" },
    { id: 2, method: "tools/list" },
    { id: 3, method: "tools/call", params: { name: "get_current_eq" } },
  ].map(request => JSON.stringify({ jsonrpc: "2.0", ...request })).join("\n") + "\n");
  const [status] = await once(child, "close");
  assert.equal(status, 0);
  return output.join("").trim().split("\n").map(JSON.parse);
}

test("MCP stdio negotiates the protocol, lists tools and reports connection errors", async () => {
  const [init, list, result] = await invokeMcp("");
  assert.equal(init.result.protocolVersion, "2025-11-25");
  assert.equal(list.result.tools.length, 11);
  assert.ok(list.result.tools.some(tool => tool.name === "get_listening_context" && tool.annotations.readOnlyHint));
  assert.ok(list.result.tools.some(tool => tool.name === "recommend_preset"));
  assert.ok(list.result.tools.some(tool => tool.name === "propose_full_eq"));
  assert.ok(list.result.tools.some(tool => tool.name === "propose_space"));
  assert.equal(result.result.isError, true);
});

test("MCP propose_full_eq, full preset curves, and custom FR import work end-to-end", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-full-mcp-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "presets.json");
  const controller = new Controller({ available: false }, file);
  await controller.load();
  controller.setMcpAvailable(true);
  await controller.action("selectPreset", "edition-xs-v2");

  // Import a custom Squiglink-style FR file for Edition XS.
  const frText = [
    "# Frequency(Hz)\tSPL(dB)",
    "20\t76.0", "32\t77.0", "63\t79.0", "125\t80.0", "250\t80.5",
    "500\t80.0", "1000\t80.0", "1850\t76.5", "3000\t81.5", "4000\t80.5",
    "6500\t83.0", "8000\t82.5", "12000\t81.0", "16000\t79.0",
  ].join("\n");
  const imported = await controller.action("importSignature", { text: frText, source: "edition-xs-squig.txt" });
  assert.equal(imported.headphoneSignature.source, "edition-xs-squig.txt");
  assert.equal(imported.headphoneSignature.bandDeviationsDb["1000Hz"], 0);
  assert.ok(imported.headphoneSignature.bandDeviationsDb["32Hz"] < -2);

  const ctx = controller.agent("get_listening_context", {});
  assert.equal(ctx.headphoneSignature.source, "edition-xs-squig.txt");
  assert.ok(ctx.availablePresets.some(p => p.id === "edition-xs-v1" && p.filters.length === 7 && p.netCurveDb));

  const staged = controller.agent("propose_full_eq", {
    expected_revision: ctx.revision,
    rationale: "Full replacement EQ",
    filters: [
      { ...filter("low_shelf", 60, 4.5, .71) },
      { ...filter("peak", 6500, -3.5, 2.5) },
    ],
  });
  assert.ok(staged.netCurveDb["63Hz"] > 1.5);
  await controller.agent("apply_eq", { proposal_id: staged.proposal_id, expected_revision: ctx.revision, mode: "preview" });
  const eq = controller.agent("get_current_eq", {});
  assert.equal(eq.previewMode, "full");
  assert.equal(eq.activeDelta.length, 2);

  // Verify persistence of custom FR curve across reload.
  const reloaded = new Controller({ available: false }, file);
  await reloaded.load();
  assert.equal(reloaded.snapshot().headphoneSignature.source, "edition-xs-squig.txt");
});

test("MCP stdio forwards a tool call through the local socket", { skip: process.platform === "win32" }, async t => {
  const directory = await mkdtemp(join(tmpdir(), "rs-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const socket = join(directory, "control.sock");
  let server;
  try {
    server = await openControl(socket, async request => request);
  } catch (error) {
    if (error.code !== "EPERM" || error.syscall !== "listen") throw error;
    t.skip("The host sandbox forbids Unix-domain socket listeners.");
    return;
  }
  t.after(() => new Promise(resolve => server.close(resolve)));
  assert.deepEqual(await callControl(socket, { test: true }), { test: true });
  const [, , result] = await invokeMcp(socket);
  assert.deepEqual(JSON.parse(result.result.content[0].text), { name: "get_current_eq", arguments: {} });
  assert.deepEqual(result.result.structuredContent, { name: "get_current_eq", arguments: {} });
});
