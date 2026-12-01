import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Chat } from "../build/desktop/chat.js";
import { ChatProvider, webURL } from "../build/desktop/chat-provider.js";
import { Controller } from "../build/desktop/controller.js";

const fakeKey = "test-entered-key";
const vault = {
  encrypt: async key => { assert.equal(key, fakeKey); return "encrypted-test-key"; },
  decrypt: async () => fakeKey,
};
const url = "https://open.spotify.com/track/7ouMYWpwJ422jRcDASZB7P";
const openAIMessage = (text, annotations = []) => ({
  status: "completed", output: [{ type: "message", content: [{ type: "output_text", text, annotations }] }],
});
const openAICall = (id, name, args) => ({
  type: "function_call", call_id: id, name, arguments: JSON.stringify(args),
});
const bass = { type: "low_shelf", frequency_hz: 95, gain_db: .6, q: .71 };
const vocal = { type: "peak", frequency_hz: 2300, gain_db: .5, q: 1 };

test("in-app OpenAI chat previews audio without MCP, saves encrypted settings, and recalls a preference after reload", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-chat-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "chat.json");
  const controller = new Controller({ available: false }, join(directory, "presets.json"));
  await controller.load();
  const responses = [
    { output: [openAICall("read", "read_current_audio", {})] },
    { output: [openAICall("room", "preview_audio_tuning", { space: { room: "grand_hall", amount: 28 }, rationale: "A fuller room" })] },
    { output: [openAICall("note", "remember_listening_preference", {
      user_excerpt: "I usually prefer warm bass", preference: "Usually prefers warm bass.",
    })] },
    openAIMessage("The Grand Hall preview is ready."),
    openAIMessage("You usually like warm bass."),
  ];
  const requests = [];
  const api = new ChatProvider(async (endpoint, request) => {
    assert.equal(request.headers.Authorization, "Bearer " + fakeKey);
    if (endpoint.endsWith("/models")) return Response.json({ data: [
      { id: "gpt-6.2-sol" }, { id: "gpt-6.2-astra" }, { id: "gpt-realtime" }, { id: "text-embedding-3-small" },
    ] });
    requests.push(JSON.parse(request.body));
    return Response.json(responses.shift());
  });
  const audio = {
    read: async share => controller.chatAudio(share),
    preview: async (input, stamp, share) => controller.chatPreview(input, stamp, share),
  };
  const chat = new Chat(file, vault, audio, api);
  await chat.load();
  await assert.rejects(chat.ask({ message: "Hi", web: false, nowPlaying: false }, () => {}), /Settings/);
  const configured = await chat.configure({ provider: "openai", key: fakeKey, model: "gpt-6.2-sol" });
  assert.equal(configured.accounts.openai.model, "gpt-6.2-sol");
  assert.equal(configured.accounts.openai.models.length, 2);
  assert.equal("encryptedKey" in configured.accounts.openai, false);
  const first = await chat.ask({
    message: "I usually prefer warm bass. Preview Grand Hall.", web: true, nowPlaying: false,
  }, () => {});
  assert.equal(first.previewed, true);
  assert.deepEqual(controller.snapshot().preview.space, { room: "grand_hall", amount: 28 });
  assert.ok(requests[0].tools.some(tool => tool.type === "web_search"));
  assert.equal(requests[0].store, false);
  assert.equal(JSON.parse(requests[1].input.at(-1).output).song, null);
  assert.equal(JSON.parse(requests[2].input.at(-1).output).status, "preview_applied");
  assert.deepEqual(first.webSearch, { attempted: 0, completed: 0, queries: [] });
  assert.match(first.settings.memory, /warm bass/);
  const disk = await readFile(file, "utf8");
  assert.ok(!disk.includes(fakeKey));
  assert.ok(disk.includes("encrypted-test-key"));
  const restored = new Chat(file, vault, audio, api);
  await restored.load();
  await restored.ask({ message: "What do I usually like?", web: false, nowPlaying: false }, () => {});
  assert.match(requests.at(-1).instructions, /warm bass/);
  assert.ok(!requests.at(-1).tools.some(tool => tool.type === "web_search"));
  await restored.saveMemory("");
  assert.equal(restored.settings().memory, "");
});

test("Claude continues paused web search, plays a verified Spotify track, and stacks Space and EQ in one turn", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-claude-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const invalid = "https://open.spotify.com/track/0000000000000000000000";
  const requests = [];
  const query = "Muse Knights of Cydonia official Spotify track";
  const searchUse = { type: "server_tool_use", id: "s1", name: "web_search", input: { query } };
  const searchBlock = { type: "web_search_tool_result", tool_use_id: "s1", content: [{ type: "web_search_result", url }] };
  const responses = [
    { stop_reason: "pause_turn", content: [searchUse, searchBlock] },
    { stop_reason: "tool_use", content: [
      { type: "tool_use", id: "guess", name: "play_spotify_track", input: { track: invalid } },
      { type: "tool_use", id: "match", name: "play_spotify_track", input: { track: url } },
      { type: "tool_use", id: "space", name: "preview_space", input: { room: "grand_hall", rationale: "A large venue" } },
      { type: "tool_use", id: "eq", name: "preview_audio_tuning", input: { filters: [bass], rationale: "More low-end weight" } },
    ] },
    { stop_reason: "end_turn", content: [{
      type: "text", text: "Playing the requested song.", citations: [
        { type: "web_search_result_location", url, title: "Song on Spotify" },
        { type: "web_search_result_location", url: "file:///etc/passwd", title: "Invalid source" },
      ],
    }] },
  ];
  const api = new ChatProvider(async (endpoint, request) => {
    assert.equal(request.headers["x-api-key"], fakeKey);
    if (endpoint.includes("/models?")) return Response.json({ data: [
      { id: "claude-sonnet-4-6", display_name: "Claude Sonnet" },
    ] });
    requests.push(JSON.parse(request.body));
    return Response.json(responses.shift());
  });
  const played = [];
  const controller = new Controller({ available: false }, join(directory, "presets.json"));
  await controller.load();
  const chat = new Chat(join(directory, "chat.json"), vault, {
    read: async share => controller.chatAudio(share),
    preview: async (input, stamp, share) => controller.chatPreview(input, stamp, share),
    play: async track => { played.push(track); return { status: "playing" }; },
  }, api);
  await chat.configure({ provider: "claude", key: fakeKey });
  const result = await chat.ask({ message: "Find Knights of Cydonia by Muse on Spotify, play it, and add Grand Hall and a bit of bass.",
    web: true, nowPlaying: false }, () => {});
  assert.equal(requests[0].tools.find(tool => tool.name === "web_search").type, "web_search_20250305");
  assert.deepEqual(requests[1].messages.at(-1), { role: "assistant", content: [searchUse, searchBlock] });
  const tools = requests[2].messages.at(-1).content;
  assert.match(JSON.parse(tools[0].content).error, /found in web search/);
  assert.equal(JSON.parse(tools[1].content).status, "playing");
  assert.deepEqual(JSON.parse(tools[2].content).space, { room: "grand_hall", amount: 28 });
  assert.deepEqual(JSON.parse(tools[3].content).space, { room: "grand_hall", amount: 28 });
  assert.equal(JSON.parse(tools[3].content).previewFilters.length, 1);
  assert.equal(result.previewed, true);
  assert.deepEqual(result.webSearch, { attempted: 1, completed: 1, queries: [query] });
  assert.deepEqual(played, [url]);
  assert.deepEqual(result.citations, [{ offset: result.text.length, url, title: "Song on Spotify" }]);
  assert.equal(webURL("https://user:pass@example.com/"), null);
});

test("OpenAI researches a track, layers EQ and Space through preview, and sends matching programs to the audio backend", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-research-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const programs = [];
  const device = { uid: "test", name: "Test output", sampleRate: 48_000, channels: 2 };
  const controller = new Controller({ available: true, async request(command, uid, program) {
    assert.ok(uid === undefined || uid === device.uid);
    if (command === "devices") return { devices: [device], defaultUID: device.uid };
    if (command === "probe") return { mode: "ready" };
    if (command === "start") return { mode: "active" };
    if (command === "configure") { programs.push(program); return { mode: "active" }; }
    throw new Error(command);
  } }, join(directory, "presets.json"));
  await controller.load();
  await controller.tick();
  await controller.tick();
  controller.setMcpAvailable(true);
  await controller.action("shareSong", { title: "时候", artist: "Sue" });

  const query = "时候 Sue Su Yunying arrangement instruments";
  const source = "https://www.youtube.com/watch?v=CWFAPt6ir58";
  const search = { type: "web_search_call", id: "ws1", status: "completed", action: { type: "search", query, sources: [{ url: source }] } };
  const responses = [
    { output: [openAICall("read", "read_current_audio", {})] },
    { output: [search, openAICall("bass", "preview_audio_tuning", { filters: [bass], rationale: "Give the drums weight" })] },
    { output: [openAICall("hall", "preview_space", { room: "grand_hall", rationale: "Space for the percussion" })] },
    openAIMessage("I set up a Grand Hall and bass preview.", [{ type: "url_citation", url: source, title: "Arrangement credits", end_index: 39 }]),
    { output: [openAICall("vocals", "preview_audio_tuning", { filters: [vocal], rationale: "Keep the vocal clear" })] },
    { output: [openAICall("amount", "preview_space", { amount: 36, rationale: "Bring up the hall" })] },
    openAIMessage("I added vocal presence and turned Space to 36 percent."),
  ];
  const requests = [];
  const api = new ChatProvider(async (endpoint, request) => {
    if (endpoint.endsWith("/models")) return Response.json({ data: [{ id: "gpt-6.2-sol" }] });
    requests.push(JSON.parse(request.body));
    return Response.json(responses.shift());
  });
  const chat = new Chat(join(directory, "chat.json"), vault, {
    read: async share => controller.chatAudio(share),
    preview: async (input, stamp, share) => controller.chatPreview(input, stamp, share),
  }, api);
  await chat.configure({ provider: "openai", key: fakeKey });
  const first = await chat.ask({ message: "Research the song and preview Grand Hall with a little more bass.", web: true, nowPlaying: true }, () => {});
  assert.deepEqual(first.webSearch, { attempted: 1, completed: 1, queries: [query] });
  assert.equal(first.citations[0].url, source);
  assert.deepEqual(JSON.parse(requests[1].input.at(-1).output).song, { title: "时候", artist: "Sue" });
  assert.match(requests[0].instructions, /search for reliable arrangement or production details before previewing/);
  assert.match(requests[0].instructions, /headphone frequency-response measurements/);
  assert.equal(JSON.parse(requests[3].input.at(-1).output).audible, true);
  assert.equal(programs.length, 2);
  assert.equal(programs[0].space, undefined);
  assert.ok(Math.abs(programs[1].space.wet - .154) < 1e-12);

  const second = await chat.ask({ message: "Now add vocal presence and bring Space to 36 percent.", web: false, nowPlaying: true }, () => {});
  assert.equal(second.webSearch, null);
  assert.match(requests[4].input.at(-2).content, /Recorded web activity.*Su Yunying/);
  const current = controller.snapshot();
  assert.deepEqual(current.activeSpace, { room: "grand_hall", amount: 36 });
  assert.equal(current.preview.filters.length, 2);
  assert.equal(programs.at(-1).sections.length, 2);
  assert.ok(Math.abs(programs.at(-1).space.wet - .198) < 1e-12);

  await controller.action("setSpace", { revision: current.revision, previewId: current.preview.id, space: { room: "chamber", amount: 42 } });
  const edited = controller.snapshot();
  assert.deepEqual(edited.activeSpace, { room: "chamber", amount: 42 });
  assert.deepEqual(edited.preview.filters, current.preview.filters);
  await assert.rejects(controller.action("setSpace", { revision: current.revision, previewId: current.preview.id,
    space: { room: "off", amount: 0 } }), /settings changed/);
  const paused = await controller.action("setPreviewEnabled", { previewId: edited.preview.id, enabled: false });
  assert.deepEqual(paused.activeSpace, { room: "off", amount: 0 });
  assert.equal(programs.at(-1).space, undefined);
  const saved = await controller.action("savePreset", { name: "Chamber mix", previewId: edited.preview.id });
  assert.deepEqual(saved.working.space, edited.activeSpace);
  assert.deepEqual(saved.working.filters, edited.preview.filters);
});

test("chat rejects stale audio and reuses the native tuning bounds", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-chat-preview-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new Controller({ available: false }, join(directory, "presets.json"));
  await controller.load();
  const initial = controller.chatAudio(false).stamp;
  await controller.action("edit", { ...controller.snapshot().working, preamp_db: -5 });
  const attempt = { rationale: "Try a room", space: { room: "grand_hall", amount: 28 } };
  await assert.rejects(controller.chatPreview(attempt, initial, false), /context changed/);
  const filters = [{ type: "peak", frequency_hz: 1000, gain_db: 12.1, q: 1 }];
  await assert.rejects(controller.chatPreview({ ...attempt, filters }, controller.chatAudio(false).stamp, false), /gain/);
  assert.equal(controller.snapshot().preview, null);
});

test("layers can extend beyond one tool call while retaining the named preset and automatic headroom", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-layer-limits-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new Controller({ available: false }, join(directory, "presets.json"));
  await controller.load();
  controller.setMcpAvailable(true);
  await controller.agent("recommend_preset", { preset_id: "edition-xs-v2", expected_revision: controller.snapshot().revision,
    rationale: "Use the named headphone reference" });
  const apply = input => controller.chatPreview({ rationale: "Try another layer", ...input }, controller.chatAudio(false).stamp, false);
  const small = { ...vocal, gain_db: .1 };
  await apply({ filters: Array(6).fill(small), space: { room: "chamber" } });
  const stacked = await apply({ filters: [small] });
  assert.equal(stacked.data.previewFilters.length, 7);
  assert.equal(controller.snapshot().preview.preset.id, "edition-xs-v2");
  assert.deepEqual(stacked.data.space, { room: "chamber", amount: 22 });

  const louder = { ...vocal, gain_db: 5 };
  const boosted = await apply({ filters: [louder, louder] });
  assert.ok(boosted.data.headroom >= 1);
  assert.equal(boosted.data.previewFilters.length, 9);
  const replaced = await apply({ eq_mode: "replace", filters: [] });
  assert.deepEqual(replaced.data.previewFilters, []);
  assert.deepEqual(replaced.data.space, stacked.data.space);
  const off = await apply({ space: { room: "off" } });
  assert.deepEqual(off.data.space, { room: "off", amount: 0 });
  assert.equal(controller.snapshot().preview.preset.id, "edition-xs-v2");
});

test("chat full EQ mode replaces working filters, exposes headphone signatures and all profile presets, and preserves Space", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-chat-full-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const controller = new Controller({ available: false }, join(directory, "presets.json"));
  await controller.load();
  await controller.action("selectPreset", "edition-xs-v2");

  const context = controller.chatAudio(false);
  assert.equal(context.data.profile, "Edition XS");
  assert.equal(context.data.headphoneSignature.profile, "Edition XS");
  assert.ok(context.data.availablePresets.some(p => p.id === "edition-xs-v1" && p.filters.length === 7 && p.netCurveDb));
  assert.ok(context.data.availablePresets.some(p => p.id === "edition-xs-v2" && p.filters.length === 7 && p.netCurveDb));
  assert.equal(typeof context.data.headroom, "number");

  const fullFilters = [
    { type: "low_shelf", frequency_hz: 65, gain_db: 4.5, q: .71 },
    { type: "peak", frequency_hz: 1850, gain_db: 3.0, q: 1.2 },
    { type: "peak", frequency_hz: 6500, gain_db: -3.5, q: 2.5 },
  ];
  const applied = await controller.chatPreview({
    rationale: "Synthesize a full Edition XS curve blending V1 punch with V2 treble",
    eq_mode: "full",
    filters: fullFilters,
    space: { room: "chamber", amount: 20 },
  }, context.stamp, false);
  assert.equal(applied.data.previewMode, "full");
  assert.equal(applied.data.previewFilters.length, 3);
  assert.ok(applied.data.netCurveDb["63Hz"] > 1.5);
  assert.ok(applied.data.netCurveDb["6000Hz"] < -1.5);

  // Space-only change preserves the full EQ preview.
  const spaceUpdated = await controller.chatPreview({
    rationale: "Dial back room slightly",
    space: { room: "chamber", amount: 14 },
  }, applied.stamp, false);
  assert.equal(spaceUpdated.data.previewMode, "full");
  assert.equal(spaceUpdated.data.previewFilters.length, 3);
  assert.deepEqual(spaceUpdated.data.space, { room: "chamber", amount: 14 });

  // Saving materializes only the full EQ filters (not doubled with V2's 7 bands).
  const previewId = controller.snapshot().preview.id;
  const saved = await controller.action("savePreset", { name: "Edition XS Hybrid", previewId });
  assert.equal(saved.baseline.filters.length, 3);
  assert.deepEqual(saved.baseline.space, { room: "chamber", amount: 14 });
});
