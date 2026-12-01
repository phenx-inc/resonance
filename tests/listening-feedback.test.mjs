import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Chat } from "../build/desktop/chat.js";
import { ChatProvider } from "../build/desktop/chat-provider.js";
import { Controller } from "../build/desktop/controller.js";
import { PreviewListening } from "../build/desktop/listening-feedback.js";

test("the feedback clock counts audible playback, pauses, and asks once per tuning and track", () => {
  const listening = new PreviewListening();
  let now = 0, blocks = 0, signalBlocks = 0;
  const advance = (key, seconds, audible) => {
    for (let i = 0; i < seconds; i++) {
      now += 1_000;
      blocks += 100;
      if (audible) signalBlocks += 100;
      listening.observe(key, { blocks, signalBlocks }, now);
    }
  };
  const key = "first tuning and track";
  listening.observe(key, { blocks, signalBlocks }, now);
  advance(key, 25, true);
  advance(key, 120, false);
  assert.equal(listening.ready(key), undefined);
  listening.pause();
  now += 20_000;
  listening.observe(key, { blocks, signalBlocks }, now);
  advance(key, 64, true);
  assert.equal(listening.ready(key), undefined);
  advance(key, 1, true);
  const id = listening.ready(key);
  assert.ok(id);
  listening.finish(id);
  advance(key, 120, true);
  assert.equal(listening.ready(key), undefined);
  advance("other track", 90, true);
  assert.equal(listening.ready("other track"), undefined);
  advance("other track", 1, true);
  assert.ok(listening.ready("other track"));
  assert.notEqual(listening.ready("other track"), id);
});

test("a liked preview saves the audible song tuning and supplies it to future chat", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-feedback-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "chat-settings.json");
  const output = { uid: "test", name: "Test output", sampleRate: 48_000, channels: 2 };
  let blocks = 0, signalBlocks = 0, now = 0;
  const controller = new Controller({ available: true, async request(command) {
    if (command === "devices") return { devices: [output], defaultUID: output.uid };
    if (command === "probe") return { mode: "ready" };
    if (command === "start" || command === "configure" || command === "status") {
      return { mode: "active", blocks, signalBlocks };
    }
    throw new Error(command);
  } }, join(directory, "presets.json"));
  await controller.load();
  await controller.tick(now);
  await controller.tick(now);
  controller.setMcpAvailable(true);
  await controller.action("selectPreset", "edition-xs-v2");
  await controller.action("shareSong", { title: "The Test Song", artist: "Test Artist" });
  const filters = [{ type: "peak", frequency_hz: 2_500, gain_db: .6, q: 1 }];
  const space = { room: "grand_hall", amount: 32 };
  await controller.chatPreview({ rationale: "Test a hall and vocal boost", filters, space }, controller.chatAudio(true).stamp, true);
  await controller.tick(now);

  const advance = async (seconds, audible) => {
    for (let i = 0; i < seconds; i++) {
      now += 1_000;
      blocks += 100;
      if (audible) signalBlocks += 100;
      await controller.tick(now);
    }
  };
  await advance(89, true);
  await advance(20, false);
  assert.equal(controller.snapshot().feedbackPrompt, null);
  await advance(1, true);
  const listened = controller.snapshot();
  const { id, song } = listened.feedbackPrompt;
  assert.deepEqual(song, { title: "The Test Song", artist: "Test Artist" });

  const toggle = { previewId: listened.preview.id, enabled: false };
  await controller.action("setPreviewEnabled", toggle);
  assert.equal(controller.snapshot().feedbackPrompt, null);
  assert.throws(() => controller.likedTuning(id), /preview changed/);
  await controller.action("setPreviewEnabled", { ...toggle, enabled: true });
  const tuning = controller.likedTuning(id);
  assert.deepEqual(tuning.preset.space, space);
  assert.equal(tuning.preset.filters.length, listened.baseline.filters.length + 1);
  assert.deepEqual(tuning.preset.filters.at(-1), { ...filters[0], enabled: true, channels: "both" });
  assert.equal(tuning.effectivePreamp, listened.preamp);

  const keyStore = { encrypt: async () => "encrypted-fixture", decrypt: async () => "test-key" };
  const requests = [];
  const api = new ChatProvider(async (endpoint, request) => {
    if (endpoint.endsWith("/models")) return Response.json({ data: [{ id: "gpt-6.2-sol" }] });
    const data = JSON.parse(request.body);
    requests.push(data);
    return Response.json(data.input.at(-1).type === "function_call_output" ? {
      output: [{ type: "message", content: [{ type: "output_text", text: "You liked this tuning." }] }],
    } : { output: [{ type: "function_call", call_id: "read", name: "read_current_audio", arguments: "{}" }] });
  });
  const audio = {
    read: async share => controller.chatAudio(share),
    preview: (input, stamp, share) => controller.chatPreview(input, stamp, share),
  };
  await writeFile(file, JSON.stringify({ schema: 1, provider: "openai", memory: "Keep cymbals gentle.",
    accounts: { openai: { model: "", models: [] }, claude: { model: "", models: [] } } }));
  const chat = new Chat(file, keyStore, audio, api);
  await chat.load();
  assert.deepEqual(chat.settings().likedTunings, []);
  await chat.configure({ provider: "openai", key: "test-key" });
  await chat.likeTuning(tuning);
  controller.finishFeedback(id);
  assert.equal(controller.snapshot().feedbackPrompt, null);
  assert.throws(() => controller.likedTuning(id), /preview changed/);
  assert.match(await readFile(file, "utf8"), /The Test Song/);

  const reopened = new Chat(file, keyStore, audio, api);
  await reopened.load();
  assert.deepEqual(reopened.settings().likedTunings, [tuning]);
  assert.equal(reopened.settings().memory, "Keep cymbals gentle.");
  await reopened.ask({ message: "What have I liked for this track?", web: false, nowPlaying: true }, () => {});
  assert.match(requests[0].instructions, /Recently liked tunings.*grand_hall/);
  const context = JSON.parse(requests[1].input.at(-1).output);
  assert.deepEqual(context.likedTuningsForThisSong[0].space, space);
  await reopened.ask({ message: "What kind of tuning do I like?", web: false, nowPlaying: false }, () => {});
  assert.doesNotMatch(requests[2].instructions, /Test Song|Test Artist/);
  assert.equal(JSON.parse(requests[3].input.at(-1).output).likedTuningsForThisSong, undefined);
  await reopened.clearLikedTunings();
  assert.deepEqual(reopened.settings().likedTunings, []);
  assert.equal(reopened.settings().memory, "Keep cymbals gentle.");
});

test("rejected previews are recorded and General liked tunings still match active headphone profiles", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-feedback-reject-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "chat-settings.json");
  const output = { uid: "test", name: "Test output", sampleRate: 48_000, channels: 2 };
  let blocks = 0, signalBlocks = 0, now = 0;
  const controller = new Controller({ available: true, async request(command) {
    if (command === "devices") return { devices: [output], defaultUID: output.uid };
    if (command === "probe") return { mode: "ready" };
    if (command === "start" || command === "configure" || command === "status") {
      return { mode: "active", blocks, signalBlocks };
    }
    throw new Error(command);
  } }, join(directory, "presets.json"));
  await controller.load();
  await controller.tick(now);
  await controller.tick(now);
  controller.setMcpAvailable(true);
  await controller.action("shareSong", { title: "时候", artist: "Sue" });

  // Like a tuning while on Flat (General profile).
  await controller.chatPreview({
    rationale: "Warm bass from flat",
    filters: [{ type: "low_shelf", frequency_hz: 100, gain_db: 2, q: .7 }],
  }, controller.chatAudio(true).stamp, true);
  await controller.tick(now);
  for (let i = 0; i < 91; i++) {
    now += 1_000;
    blocks += 100;
    signalBlocks += 100;
    await controller.tick(now);
  }
  const likedPrompt = controller.snapshot().feedbackPrompt;
  const liked = controller.likedTuning(likedPrompt.id);
  controller.finishFeedback(likedPrompt.id);

  // Switch to Edition XS and reject a bright preview.
  await controller.action("selectPreset", "edition-xs-v2");
  await controller.chatPreview({
    rationale: "Try brighter treble",
    eq_mode: "replace",
    filters: [{ type: "high_shelf", frequency_hz: 8000, gain_db: 3, q: .7 }],
  }, controller.chatAudio(true).stamp, true);
  await controller.tick(now);
  for (let i = 0; i < 91; i++) {
    now += 1_000;
    blocks += 100;
    signalBlocks += 100;
    await controller.tick(now);
  }
  const skippedPrompt = controller.snapshot().feedbackPrompt;
  const rejected = controller.rejectedTuning(skippedPrompt.id);
  controller.finishFeedback(skippedPrompt.id);

  const keyStore = { encrypt: async () => "encrypted-fixture", decrypt: async () => "test-key" };
  const requests = [];
  const api = new ChatProvider(async (endpoint, request) => {
    if (endpoint.endsWith("/models")) return Response.json({ data: [{ id: "gpt-6.2-sol" }] });
    const data = JSON.parse(request.body);
    requests.push(data);
    return Response.json(data.input.at(-1).type === "function_call_output" ? {
      output: [{ type: "message", content: [{ type: "output_text", text: "Noted your preferences." }] }],
    } : { output: [{ type: "function_call", call_id: "read", name: "read_current_audio", arguments: "{}" }] });
  });
  const chat = new Chat(file, keyStore, {
    read: async share => controller.chatAudio(share),
    preview: (input, stamp, share) => controller.chatPreview(input, stamp, share),
  }, api);
  await chat.configure({ provider: "openai", key: "test-key" });
  await chat.likeTuning(liked);
  await chat.rejectTuning(rejected);

  await chat.ask({ message: "Tune this song for Edition XS", web: false, nowPlaying: true }, () => {});
  assert.match(requests[0].instructions, /Recently skipped\/rejected tunings/);
  const toolOutput = JSON.parse(requests[1].input.at(-1).output);
  assert.equal(toolOutput.likedTuningsForThisSong.length, 1);
  assert.equal(toolOutput.rejectedTuningsForThisSong.length, 1);
});
