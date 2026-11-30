import assert from "node:assert/strict";
import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { auditionPeakLimit, auditionRate, matchLevels } from "../build/desktop/audition-dsp.js";
import { AuditionPlayer } from "../build/desktop/audition-player.js";
import { Controller } from "../build/desktop/controller.js";
import { filter } from "../build/desktop/eq.js";

function tone(frequency, amplitude) {
  const channel = Float32Array.from({ length: auditionRate }, (_, frame) =>
    amplitude * Math.sin(2 * Math.PI * frequency * frame / auditionRate));
  return [channel, channel];
}

test("level matching attenuates both arms as needed and leaves sample-peak headroom", () => {
  const [quieter, louder] = matchLevels(tone(1_000, 1.2), tone(1_000, 2.4));
  assert.ok(quieter < 1);
  assert.ok(Math.abs(quieter / louder - 2) < 1e-10);
  assert.ok(Math.abs(quieter * 1.2 - auditionPeakLimit) < 1e-7);

  const [bass, treble] = matchLevels(tone(50, .5), tone(4_000, .5));
  assert.equal(bass, 1);
  assert.ok(treble < .5);
  assert.throws(() => matchLevels(tone(1_000, 0), tone(1_000, .5)), /more audible/);
});

test("the two audition arms share a playback clock and measure time spent on each", async t => {
  const context = globalThis.AudioContext;
  const startTimes = [];
  const param = () => ({
    value: 0, cancelAndHoldAtTime() {}, linearRampToValueAtTime() {}, setTargetAtTime() {}, setValueAtTime() {},
  });
  let clock;
  globalThis.AudioContext = class {
    currentTime = 0;
    destination = {};
    constructor() { clock = this; }
    async resume() {}
    async close() {}
    createGain() { return { gain: param(), connect() {}, disconnect() {} }; }
    createBufferSource() {
      return { start: (...args) => startTimes.push(args), stop() {}, connect() {} };
    }
  };
  t.after(() => { globalThis.AudioContext = context; });

  const player = new AuditionPlayer([{ duration: 4 }, { duration: 4 }], [1, .5]);
  await player.play();
  assert.deepEqual(startTimes, [[.025, 0], [.025, 0]]);
  assert.deepEqual(player.listenedSeconds, [0, 0]);
  clock.currentTime = 1.025;
  player.select(1);
  clock.currentTime = 2.025;
  player.pause();
  assert.equal(player.position, 2);
  assert.ok(player.listenedSeconds.every(seconds => Math.abs(seconds - 1) < 1e-9));

  await player.play();
  assert.deepEqual(startTimes.slice(-2), [[2.05, 2], [2.05, 2]]);
  clock.currentTime = 4.05;
  player.close();
  assert.equal(player.position, 4);
  assert.ok(Math.abs(player.listenedSeconds[1] - 3) < 1e-9);
});

test("a blind trial locks out system routing and records the original comparison once", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-listen-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const file = join(directory, "presets.json");
  const output = { uid: "test-output", name: "Test DAC", sampleRate: auditionRate };
  const commands = [];
  const backend = {
    available: true,
    async request(command) {
      commands.push(command);
      switch (command) {
        case "devices": return { devices: [output], defaultUID: output.uid };
        case "probe": return { mode: "probe" };
        case "status": return { mode: "ready" };
        case "start": case "configure": return { mode: "active" };
        case "stop": return { mode: "off" };
        default: throw new Error("Unexpected command " + command);
      }
    },
  };
  const controller = new Controller(backend, file);
  await controller.load();
  const clip = { fileKey: "a".repeat(64), offsetFrames: auditionRate, frames: auditionRate * 5, includeShams: false };
  const initial = controller.snapshot();
  await assert.rejects(controller.prepareTrial(clip), /Edit an EQ band/);
  await controller.action("enable");
  await controller.tick();
  await controller.tick();

  const band = filter("peak", 1_000, 2, 1);
  await controller.action("edit", { ...initial.working, filters: [band] });
  const trial = await controller.prepareTrial(clip);
  assert.deepEqual(Object.keys(trial).sort(), ["arms", "id"]);
  assert.deepEqual(trial.arms.map(arm => arm.sections.length).sort(), [0, 1]);
  assert.equal(commands.at(-1), "stop");
  assert.equal(controller.snapshot().route.mode, "off");
  assert.equal(controller.snapshot().auditionActive, true);
  await assert.rejects(controller.action("enable"), /Finish the blind listening trial/);
  await assert.rejects(controller.prepareTrial(clip), /Finish or cancel/);

  await controller.action("restore");
  const vote = { id: trial.id, choice: "A", comfort: "same", attenuationDb: [0, -2], listenedSeconds: [2, 3], playbackDb: -18 };
  await assert.rejects(controller.recordTrial({ ...vote, listenedSeconds: [2, 0] }), /Play both samples/);
  await controller.recordTrial(vote);
  await controller.recordTrial(vote);
  assert.equal(controller.snapshot().auditionActive, false);

  const reopened = new Controller(backend, file);
  const { trials } = await reopened.trialResults();
  assert.equal(trials.length, 1);
  assert.equal(trials[0].preferredCondition, trial.arms[0].sections.length ? "candidate" : "reference");
  assert.deepEqual(trials[0].working.filters, [band]);
  assert.deepEqual(trials[0].listenedSeconds, [2, 3]);
  assert.equal(trials[0].fileKey, clip.fileKey);
  if (process.platform !== "win32") {
    assert.equal((await stat(join(directory, "listening-trials.json"))).mode & 0o777, 0o600);
  }
  await controller.action("enable");
});

test("trial preparation waits for the audio helper to exit if a normal stop fails", async t => {
  const directory = await mkdtemp(join(tmpdir(), "resonance-listen-stop-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const output = { uid: "test-output", name: "Test DAC", sampleRate: auditionRate };
  const closing = Promise.withResolvers();
  const finished = Promise.withResolvers();
  const backend = {
    available: true,
    async request(command) {
      if (command === "devices") return { devices: [output], defaultUID: output.uid };
      if (command === "probe") return { mode: "probe" };
      throw new Error("Audio helper disconnected.");
    },
    close() { closing.resolve(); return finished.promise; },
  };
  const controller = new Controller(backend, join(directory, "presets.json"));
  await controller.load();
  await controller.action("edit", { ...controller.snapshot().working, filters: [filter("peak", 100, 1, 1)] });
  await controller.action("enable");
  await controller.tick();
  const input = { fileKey: "b".repeat(64), offsetFrames: 0, frames: auditionRate, includeShams: false };
  let armed = false;
  const preparing = controller.prepareTrial(input).then(setup => { armed = true; return setup; });
  await closing.promise;
  assert.equal(armed, false);
  finished.resolve();
  const prepared = await preparing;
  assert.equal(armed, true);
  controller.cancelTrial(prepared.id);
  assert.equal(controller.snapshot().auditionActive, false);
});
