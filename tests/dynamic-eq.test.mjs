import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { compile, filter, flat } from "../build/desktop/eq.js";
import { analysisFrames, createSignalAnalyzer } from "../build/desktop/signal-data.js";
import { SpectralTracker } from "../build/desktop/spectral-tracker.js";
import { DynamicEQManager, signatureShift } from "../build/desktop/dynamic-eq.js";
import { Controller } from "../build/desktop/controller.js";
import { Chat } from "../build/desktop/chat.js";
import { ChatProvider } from "../build/desktop/chat-provider.js";

function synthTone(frequencies, rate = 48_000) {
  const samples = new Float32Array(analysisFrames * 2);
  for (let i = 0; i < analysisFrames; i++) {
    let value = 0;
    for (const [hz, amp] of frequencies) value += amp * Math.sin(2 * Math.PI * i * hz / rate);
    samples[i * 2] = value;
    samples[i * 2 + 1] = value;
  }
  return samples;
}

test("SpectralTracker aggregates pre-EQ bands, ignores silence, and detects energy trends", () => {
  const analyze = createSignalAnalyzer();
  const tracker = new SpectralTracker(24_000);
  const flatProg = compile(flat("Edition XS"), 48_000).program;
  const bassFrame = analyze(synthTone([[90, .4], [1200, .1]]), 48_000);
  const loudFrame = analyze(synthTone([[90, .8], [1200, .2]]), 48_000);
  const silence = analyze(new Float32Array(analysisFrames * 2), 48_000);

  let now = 1_000;
  for (let i = 0; i < 40; i++) {
    tracker.observe(bassFrame, flatProg, now);
    now += 200;
  }
  for (let i = 0; i < 15; i++) {
    tracker.observe(loudFrame, flatProg, now);
    now += 200;
  }
  tracker.observe(silence, flatProg, now);

  const summary = tracker.summarize(20_000, now);
  assert.ok(summary);
  assert.ok(summary.audibleSeconds > 9);
  assert.ok(summary.bandsRelativeDb.midBass > summary.bandsRelativeDb.brilliance + 10);
  assert.equal(summary.energyTrend, "building");
  assert.ok(summary.spectralTiltDbPerOctave < -2);

  // Verify EQ de-embedding: if the active EQ boosts 90 Hz by +4 dB and output reflects that,
  // pre-EQ estimation compensates instead of double-counting the EQ boost.
  const boosted = compile({ ...flat("Edition XS"), filters: [filter("peak", 90, 4, 1)] }, 48_000).program;
  const trackerBoosted = new SpectralTracker(24_000);
  const boostedOut = analyze(synthTone([[90, .4 * 10 ** (4 / 20)], [1200, .1]]), 48_000);
  for (let i = 0; i < 10; i++) trackerBoosted.observe(boostedOut, boosted, i * 200);
  const trackerFlat = new SpectralTracker(24_000);
  for (let i = 0; i < 10; i++) trackerFlat.observe(bassFrame, flatProg, i * 200);
  const diff = Math.abs(
    trackerBoosted.summarize(10_000, 2000).bandsRelativeDb.midBass -
    trackerFlat.summarize(10_000, 2000).bandsRelativeDb.midBass,
  );
  assert.ok(diff < 1.5, `Expected pre-EQ de-embedding within 1.5 dB, got ${diff}`);
});

test("DynamicEQManager adapts on cadence using spectral data, sends feathered fadeMs, and cleans up on disable", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-dynamic-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const programs = [];
  const device = { uid: "dac", name: "ZEN DAC 3", sampleRate: 48_000, channels: 2 };
  const controller = new Controller({
    available: true,
    async request(command, _uid, program) {
      if (command === "devices") return { devices: [device], defaultUID: device.uid };
      if (command === "probe") return { mode: "ready" };
      if (command === "start" || command === "configure") {
        programs.push(program);
        return { mode: "active", blocks: 100, signalBlocks: 100 };
      }
      if (command === "status") return { mode: "active", blocks: 100, signalBlocks: 100 };
      if (command === "stop") return { mode: "off" };
      throw new Error(command);
    },
  }, join(directory, "presets.json"));
  await controller.load();
  await controller.tick();
  await controller.tick();
  await controller.action("selectPreset", "edition-xs-v2");

  // Feed 6 seconds of live audio signal into controller.
  const analyze = createSignalAnalyzer();
  const brightPassage = analyze(synthTone([[80, .15], [6500, .5]]), 48_000);
  let tNow = performance.now() - 6_000;
  for (let i = 0; i < 30; i++) {
    controller.observeSignal(brightPassage, tNow);
    tNow += 200;
  }

  // Verify liveSpectrum is also exposed to normal chat read_current_audio.
  const chatRead = controller.chatAudio(false);
  assert.ok(chatRead.data.liveSpectrum);
  assert.ok(chatRead.data.liveSpectrum.audibleSeconds >= 4);

  const requests = [];
  const api = new ChatProvider(async (endpoint, request) => {
    if (endpoint.endsWith("/models")) return Response.json({ data: [{ id: "gpt-6.2-sol" }] });
    requests.push(JSON.parse(request.body));
    return Response.json(requests.length % 2 === 1 ? {
      status: "completed",
      usage: { input_tokens: 1000, input_tokens_details: { cached_tokens: 400 }, output_tokens: 120 },
      output: [{
        type: "function_call",
        call_id: "dyn-1",
        name: "set_dynamic_eq",
        arguments: JSON.stringify({
          hold: false,
          summary: "Softening bright 6.5 kHz climax",
          filters: [
            { type: "peak", frequency_hz: 6500, gain_db: -2.0, q: 2.0 },
            { type: "low_shelf", frequency_hz: 70, gain_db: 1.5, q: .71 },
          ],
        }),
      }],
    } : {
      status: "completed",
      usage: { input_tokens: 1150, input_tokens_details: { cached_tokens: 900 }, output_tokens: 20 },
      output: [{ type: "message", content: [{ type: "output_text", text: "Applied." }] }],
    });
  });
  const chat = new Chat(join(directory, "chat.json"), {
    encrypt: async k => "enc:" + k,
    decrypt: async () => "test-key",
  }, {
    read: async share => controller.chatAudio(share),
    preview: (input, stamp, share) => controller.chatPreview(input, stamp, share),
  }, api);
  await chat.configure({ provider: "openai", key: "test-key", model: "gpt-6.2-sol" });

  const updates = [];
  const manager = new DynamicEQManager({
    canRun: () => controller.dynamicAvailability(),
    configured: () => chat.isConfigured(),
    readContext: windowMs => controller.dynamicContext(windowMs, false),
    adapt: (ctx, signal) => chat.adaptDynamic(ctx, signal),
    apply: (decision, fadeMs) => controller.applyDynamicPreview(decision, fadeMs),
    clearDynamicPreview: () => controller.clearDynamicPreview(),
    onState: state => updates.push(state),
  });
  t.after(() => manager.stop());

  await manager.configure({ enabled: true, sensitivity: "balanced", fadeMs: 2800 });
  await manager.stepNow();

  assert.equal(manager.state().phase, "feathering");
  assert.equal(manager.state().stepCount, 1);
  assert.equal(manager.state().lastBandCount, 2);
  assert.ok(manager.state().liveSpectral);
  assert.equal(manager.state().usage.inputTokens, 2150);
  assert.equal(manager.state().usage.cachedInputTokens, 1300);
  assert.equal(manager.state().usage.outputTokens, 140);
  assert.ok(manager.state().usage.costUsd > 0);
  assert.match(manager.state().lastNote, /6\.5 kHz/);
  const sent = programs.at(-1);
  assert.equal(sent.fadeMs, 2800);
  const snap = controller.snapshot();
  assert.equal(snap.preview.dynamic, true);
  assert.equal(snap.transitionMs, 2800);
  assert.equal(snap.preview.filters.length, 2);
  // Confirm spectral data was sent to the LLM.
  const sentContext = JSON.parse(requests[0].input[0].content);
  assert.ok(sentContext.spectral.bandsRelativeDb.brilliance > sentContext.spectral.bandsRelativeDb.subBass);

  // Disabling clears the dynamic preview cleanly.
  await manager.configure({ enabled: false });
  assert.equal(controller.snapshot().preview, null);
  assert.equal(manager.state().phase, "off");
});

test("DynamicEQManager is event-driven: ignores steady passages & brief transients, triggers on sustained section shifts or song changes, and tracks cost", async t => {
  const baseSpectral = {
    windowSeconds: 4, audibleSeconds: 3.6, sampleCount: 20,
    avgRmsDb: -16, peakDb: -5, crestDb: 11, spectralTiltDbPerOctave: -3.2,
    energyTrend: "steady", stereoBalanceDb: 0,
    bandsRelativeDb: { subBass: 3, midBass: 4, lowMids: 1, mids: 0, upperMids: -1, presence: -2, brilliance: -2.5, air: -2.5 },
  };
  let currentSpectral = structuredClone(baseSpectral);
  let currentSong = { title: "Song A", artist: "Artist" };
  let llmCalls = 0;

  const manager = new DynamicEQManager({
    canRun: () => ({ ok: true, audible: true }),
    configured: () => true,
    readContext: () => ({
      profile: "Edition XS", reference: "Edition XS · V2", song: currentSong,
      headphoneSignature: null, workingNetCurveDb: {}, currentDynamicFilters: [],
      currentSpace: { room: "off", amount: 0 }, spectral: currentSpectral, spectralDeltaFromPrevious: null,
    }),
    adapt: async () => {
      llmCalls++;
      return {
        hold: true,
        summary: "Holding steady",
        filters: [],
        usage: { inputTokens: 800, cachedInputTokens: 200, outputTokens: 80, calls: 1, costUsd: 0.0018, estimated: false },
      };
    },
    apply: async () => {},
    clearDynamicPreview: async () => {},
    onState: () => {},
  });
  t.after(() => manager.stop());

  await manager.configure({ enabled: true, sensitivity: "balanced", fadeMs: 2800 });
  const t0 = 100_000;

  // Initial calibration fires once.
  await manager.tick(t0);
  assert.equal(llmCalls, 1);

  // Steady passage even 60s later -> NEVER polls the LLM!
  currentSpectral = {
    ...structuredClone(baseSpectral),
    bandsRelativeDb: { ...baseSpectral.bandsRelativeDb, midBass: 4.5, presence: -1.6 },
  };
  assert.equal(signatureShift(currentSpectral, baseSpectral, "balanced").changed, false);
  await manager.tick(t0 + 60_000);
  assert.equal(llmCalls, 1);
  assert.equal(manager.state().phase, "active");

  // Brief transient spike (+3 dB brilliance) for 0.5s, then back to normal -> debounced, NO LLM call!
  const brightSection = {
    ...structuredClone(baseSpectral),
    bandsRelativeDb: { ...baseSpectral.bandsRelativeDb, brilliance: 0.5 },
  };
  assert.equal(signatureShift(brightSection, baseSpectral, "balanced").changed, true);
  currentSpectral = brightSection;
  await manager.tick(t0 + 61_000);
  assert.equal(manager.state().phase, "confirming");
  assert.equal(llmCalls, 1);
  currentSpectral = structuredClone(baseSpectral);
  await manager.tick(t0 + 61_500);
  assert.equal(llmCalls, 1);
  assert.equal(manager.state().phase, "active");

  // Sustained musical section shift (>= 1.8s) -> triggers LLM automatically!
  currentSpectral = brightSection;
  await manager.tick(t0 + 65_000);
  assert.equal(manager.state().phase, "confirming");
  assert.equal(llmCalls, 1);
  await manager.tick(t0 + 67_000);
  assert.equal(llmCalls, 2);
  assert.match(manager.state().lastTrigger, /Brilliance/);

  // Song change fires immediately even if spectral shape matches!
  currentSong = { title: "Song B", artist: "Artist" };
  await manager.tick(t0 + 68_000);
  assert.equal(llmCalls, 3);
  assert.match(manager.state().lastTrigger, /New song/);

  // Cumulative session cost tracked accurately.
  assert.equal(manager.state().usage.calls, 3);
  assert.ok(Math.abs(manager.state().usage.costUsd - 0.0054) < 1e-9);
});
