import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { compile, filter, filterResponse, flat, references, response } from "../build/desktop/eq.js";
import { Controller } from "../build/desktop/controller.js";
import { callControl, openControl } from "../build/desktop/control.js";
import { AudioBackend, AudioCheckInterrupted } from "../build/desktop/audio.js";
import { analysisFrames, createSignalAnalyzer, spectrumBands, spectrumFrequency } from "../build/desktop/signal-data.js";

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

test("proposal validation rejects individual and combined out-of-range gains", () => {
  const preset = flat("General");
  assert.throws(() => compile(preset, 48_000, false, [{ ...band, gain_db: 1.01 }]), /Band 1 gain/);
  assert.throws(() => compile(preset, 48_000, false, [band, band, band]), /Combined proposal/);
  assert.throws(() => compile(preset, 48_000, false, [{ ...band, q: Infinity }]), /Band 1 Q/);
  assert.doesNotThrow(() => compile(preset, 48_000, false, [band, band]));
});

test("presets persist and MCP previews need current context and explicit approval", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "presets.json");
  const controller = new Controller({ available: false }, file);
  await controller.load();
  controller.setMcpAvailable(true);
  assert.throws(() => controller.agent("get_current_eq", {}), /Enable MCP/);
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
  await controller.action("agentAccess", true);
  const { revision } = controller.agent("get_current_eq", {});
  const { proposal_id } = controller.agent("propose_track_eq", {
    expected_revision: revision, rationale: "Slight vocal presence increase", filters: [band],
  });
  await assert.rejects(controller.action("approve", proposal_id), /no longer current/);
  assert.deepEqual(controller.agent("apply_eq", { proposal_id, expected_revision: revision, mode: "preview" }),
    { status: "awaiting_user_approval" });
  assert.equal(controller.snapshot().preview, null);
  await controller.action("approve", proposal_id);
  assert.deepEqual(controller.snapshot().preview.filters, [band]);
  await controller.action("agentAccess", false);
  assert.equal(controller.snapshot().preview, null);
  await controller.action("agentAccess", true);
  assert.throws(() => controller.agent("propose_track_eq", {
    expected_revision: revision, rationale: "Old context", filters: [band],
  }), /context changed/);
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
  assert.equal(list.result.tools.length, 4);
  assert.equal(result.result.isError, true);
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
});
