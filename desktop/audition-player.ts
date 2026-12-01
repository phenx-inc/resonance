import { auditionRate, matchLevels, maxFileBytes, maxFileSeconds } from "./audition-dsp.js";
import type { Program } from "./eq.js";
import { applySpace } from "./space-dsp.js";
import type { TrialInput, TrialSetup } from "./trials.js";

export async function loadAudioFile(file: File) {
  if (!file.size || file.size > maxFileBytes) throw new Error("Choose an audio file up to 128 MB.");
  const probe = document.createElement("audio");
  const url = URL.createObjectURL(file);
  try {
    const duration = await new Promise<number>((resolve, reject) => {
      const timer = window.setTimeout(() => reject(new Error("Could not read the audio file metadata.")), 8_000);
      probe.onloadedmetadata = () => { clearTimeout(timer); resolve(probe.duration); };
      probe.onerror = () => { clearTimeout(timer); reject(new Error("This audio format could not be opened.")); };
      probe.preload = "metadata";
      probe.src = url;
    });
    if (!Number.isFinite(duration) || duration > maxFileSeconds || duration <= 0) {
      throw new Error("Choose an audio file up to five minutes long.");
    }
  } finally {
    probe.onloadedmetadata = null;
    probe.onerror = null;
    probe.removeAttribute("src");
    probe.load();
    URL.revokeObjectURL(url);
  }

  const bytes = await file.arrayBuffer();
  const hash = await crypto.subtle.digest("SHA-256", bytes);
  const key = Array.from(new Uint8Array(hash), value => value.toString(16).padStart(2, "0")).join("");
  const decoder = new OfflineAudioContext(2, 1, auditionRate);
  const audio = await decoder.decodeAudioData(bytes);
  if (audio.numberOfChannels > 2 || audio.length > maxFileSeconds * auditionRate || !audio.length) {
    throw new Error("Choose a mono or stereo audio file up to five minutes long.");
  }
  return { key, audio, name: file.name };
}

async function renderClip(audio: AudioBuffer, clip: TrialInput, program: Program) {
  const warmup = Math.min(clip.offsetFrames, program.space ? auditionRate * 3 : auditionRate / 2);
  const context = new OfflineAudioContext(2, clip.frames + warmup, auditionRate);
  const source = context.createBufferSource();
  source.buffer = audio;
  const split = context.createChannelSplitter(audio.numberOfChannels);
  const merge = context.createChannelMerger(2);
  source.connect(split);
  for (let channel = 0; channel < 2; channel++) {
    const preamp = context.createGain();
    preamp.gain.value = program.gain;
    split.connect(preamp, Math.min(channel, audio.numberOfChannels - 1));
    let output: AudioNode = preamp;
    for (const section of program.sections) {
      if (!(section.channels & (1 << channel))) continue;
      const filter = context.createIIRFilter([section.b0, section.b1, section.b2], [1, section.a1, section.a2]);
      output.connect(filter);
      output = filter;
    }
    output.connect(merge, 0, channel);
  }
  merge.connect(context.destination);
  source.start(0, (clip.offsetFrames - warmup) / auditionRate);
  const rendered = await context.startRendering();
  if (program.space) applySpace(program.space, rendered.getChannelData(0), rendered.getChannelData(1));
  const result = context.createBuffer(2, clip.frames, auditionRate);
  const fade = Math.max(1, Math.min(Math.round(auditionRate * .008), Math.floor(clip.frames / 2)));
  for (let channel = 0; channel < 2; channel++) {
    const input = rendered.getChannelData(channel);
    const output = result.getChannelData(channel);
    for (let frame = 0; frame < clip.frames; frame++) {
      const edge = Math.min(frame, clip.frames - frame - 1) / fade;
      output[frame] = input[frame + warmup] * Math.min(1, edge);
    }
  }
  return result;
}

export async function preparePlayback(audio: AudioBuffer, clip: TrialInput, setup: TrialSetup) {
  const [a, b] = await Promise.all(setup.arms.map(program => renderClip(audio, clip, program)));
  const gains = matchLevels([a.getChannelData(0), a.getChannelData(1)], [b.getChannelData(0), b.getChannelData(1)]);
  return new AuditionPlayer([a, b], gains);
}

export class AuditionPlayer {
  private context?: AudioContext;
  private streams?: {
    nodes: [AudioBufferSourceNode, AudioBufferSourceNode];
    arms: [GainNode, GainNode];
    master: GainNode;
    startAt: number;
  };
  private offset = 0;
  private countedAt = 0;
  private listened: [number, number] = [0, 0];
  private generation = 0;
  selected: 0 | 1 = 0;
  levelDb = -18;
  readonly attenuationDb: [number, number];
  onEnded?: () => void;

  constructor(private clips: [AudioBuffer, AudioBuffer], private gains: [number, number]) {
    this.attenuationDb = [20 * Math.log10(gains[0]), 20 * Math.log10(gains[1])];
  }

  get duration() { return this.clips[0].duration; }
  get playing() { return this.streams !== undefined; }
  get position() {
    return this.streams && this.context
      ? Math.min(this.duration, this.offset + Math.max(0, this.context.currentTime - this.streams.startAt))
      : this.offset;
  }
  get listenedSeconds(): [number, number] {
    const result: [number, number] = [...this.listened];
    if (this.playing) result[this.selected] += Math.max(0, this.position - this.countedAt);
    return result;
  }

  private countThrough(position: number) {
    this.listened[this.selected] += Math.max(0, position - this.countedAt);
    this.countedAt = position;
  }

  async play() {
    if (this.playing) return;
    const context = this.context ??= new AudioContext({ sampleRate: auditionRate });
    const generation = ++this.generation;
    await context.resume();
    if (generation !== this.generation) return;

    if (this.offset >= this.duration) this.offset = 0;
    this.countedAt = this.offset;
    const master = context.createGain();
    master.gain.value = 0;
    master.connect(context.destination);
    const nodes: [AudioBufferSourceNode, AudioBufferSourceNode] =
      [context.createBufferSource(), context.createBufferSource()];
    const arms: [GainNode, GainNode] = [context.createGain(), context.createGain()];
    const startAt = context.currentTime + .025;
    master.gain.setValueAtTime(0, startAt);
    master.gain.linearRampToValueAtTime(10 ** (this.levelDb / 20), startAt + .012);
    for (const i of [0, 1] as const) {
      nodes[i].buffer = this.clips[i];
      nodes[i].connect(arms[i]);
      arms[i].gain.value = i === this.selected ? this.gains[i] : 0;
      arms[i].connect(master);
      nodes[i].start(startAt, this.offset);
    }
    this.streams = { nodes, arms, master, startAt };
    nodes[0].onended = () => {
      if (this.streams?.nodes !== nodes) return;
      this.countThrough(this.duration);
      this.streams = undefined;
      this.offset = this.duration;
      master.disconnect();
      this.onEnded?.();
    };
  }

  pause() {
    this.generation++;
    if (!this.streams || !this.context) return;
    this.offset = this.position;
    this.countThrough(this.offset);
    const { nodes, master } = this.streams;
    this.streams = undefined;
    const now = this.context.currentTime;
    master.gain.setTargetAtTime(0, now, .003);
    nodes[0].onended = () => master.disconnect();
    for (const source of nodes) source.stop(now + .018);
  }

  rewind() {
    this.pause();
    this.offset = 0;
  }

  select(arm: 0 | 1) {
    if (this.playing) this.countThrough(this.position);
    this.selected = arm;
    if (!this.streams || !this.context) return;
    const time = this.context.currentTime;
    for (const i of [0, 1] as const) {
      const gain = this.streams.arms[i].gain;
      gain.cancelAndHoldAtTime(time);
      gain.linearRampToValueAtTime(i === arm ? this.gains[i] : 0, time + .035);
    }
  }

  setVolume(db: number) {
    this.levelDb = db;
    if (this.streams && this.context) {
      this.streams.master.gain.setTargetAtTime(10 ** (db / 20), this.context.currentTime, .015);
    }
  }

  close() {
    this.pause();
    if (this.context) void this.context.close().catch(() => {});
    this.context = undefined;
  }
}
