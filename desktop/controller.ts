import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AudioCheckInterrupted, type AudioBackend, type AudioInventory, type AudioStatus, type Output } from "./audio.js";
import {
  attenuateProgram, compile, curveSummary, decodeFilters, decodePreset, decodeSpace, estimatedLoudnessDb, filterResponse, flat,
  object, onlyKeys, profiles, references, shortText, spaceOff, spaceRooms, type Filter, type Preset, type Space,
} from "./eq.js";
import { headphoneSignatureFor, parseFrequencyResponse, type HeadphoneSignature } from "./headphone-profiles.js";
import { writePrivateJSON } from "./private-json.js";
import { TrialBook } from "./trials.js";
import { spectrumFrequency, type SignalFrame } from "./signal-data.js";
import { SpectralTracker } from "./spectral-tracker.js";
import type { DynamicContext, DynamicDecision } from "./dynamic-eq.js";
import type { SpotifyMonitor } from "./spotify.js";
import { PreviewListening, type LikedTuning, type RejectedTuning, type FeedbackPrompt } from "./listening-feedback.js";

interface Preferences {
  schema: 1;
  presets: Preset[];
  deviceProfiles: Record<string, string>;
  profilePresets: Record<string, string>;
  profileCurves?: Record<string, HeadphoneSignature>;
  agentAccess: boolean;
  spotifyEnabled: boolean;
  spotifySharing: boolean;
}

type Proposal = {
  id: string;
  rationale: string;
  space?: Space;
} & (
  | { kind: "adjustment"; filters: Filter[] }
  | { kind: "full"; filters: Filter[] }
  | { kind: "preset"; preset: Preset; filters?: Filter[] }
);

type Preview = Proposal & { enabled: boolean; dynamic?: boolean; unavailableReason?: string };
type StoredTrial = Awaited<ReturnType<TrialBook["results"]>>["trials"][number];

function presetSummary({ id, name, profile, version }: Preset) {
  return { id, name, profile, version };
}

function decodeSignatures(value: unknown): Record<string, HeadphoneSignature> {
  if (value === undefined) return {};
  const entries = object(value);
  const result: Record<string, HeadphoneSignature> = {};
  for (const [profile, raw] of Object.entries(entries)) {
    const item = object(raw);
    const deviations = object(item.bandDeviationsDb);
    const bandDeviationsDb: Record<string, number> = {};
    for (const [band, db] of Object.entries(deviations)) {
      if (typeof db === "number" && Number.isFinite(db)) bandDeviationsDb[band] = db;
    }
    const notableFeatures = Array.isArray(item.notableFeatures)
      ? item.notableFeatures.filter((note): note is string => typeof note === "string").slice(0, 12) : [];
    result[profile] = {
      profile: shortText(item.profile, "Headphone profile"),
      source: shortText(item.source, "Signature source", 200),
      target: shortText(item.target, "Signature target", 200),
      summary: shortText(item.summary, "Signature summary", 600),
      bandDeviationsDb,
      notableFeatures,
    };
  }
  return result;
}

export class Controller {
  private preferences: Preferences = {
    schema: 1, presets: [], deviceProfiles: {}, profilePresets: {}, profileCurves: {},
    agentAccess: true, spotifyEnabled: true, spotifySharing: true,
  };
  private devices: Output[] = [];
  private defaultUID: string | null = null;
  private outputDiagnostic = "";
  private baseline = flat("General");
  private working = this.baseline;
  private preview: Preview | null = null;
  private proposal: Proposal | null = null;
  private sharedSong: { title: string; artist: string } | null = null;
  private bypass = false;
  private matchPreviewLoudness = true;
  private revision = randomUUID();
  private route: AudioStatus = { mode: "off" };
  private eqRequested = true;
  private message = "";
  private mcpAvailable = false;
  private previous: Preset | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private trials: TrialBook;
  private storedTrials: StoredTrial[] = [];
  private listening = new PreviewListening();
  private spectral = new SpectralTracker();
  private transitionMs = 330;
  private transitionId = 0;

  constructor(readonly audio: AudioBackend, private file: string, private readonly spotify?: Pick<SpotifyMonitor, "snapshot">) {
    this.trials = new TrialBook(join(dirname(file), "listening-trials.json"));
  }

  run<T>(operation: () => T | Promise<T>): Promise<T> {
    const result = this.queue.then(operation);
    this.queue = result.catch(() => {});
    return result;
  }

  private get device() {
    return this.devices.find(device => device.uid === this.defaultUID);
  }

  private get rate() { return this.device?.sampleRate ?? 48_000; }
  private get deviceKey() { return this.device?.uid ?? "offline"; }
  private get profile() { return this.preference(this.preferences.deviceProfiles, this.deviceKey) ?? "General"; }
  private get presets() {
    const [general, ...headphones] = profiles.map(flat);
    return [general, ...references, ...headphones, ...this.preferences.presets];
  }

  private preference(values: Record<string, string>, key: string) {
    return Object.hasOwn(values, key) ? values[key] : undefined;
  }

  async load() {
    try {
      const input = object(JSON.parse(await readFile(this.file, "utf8")));
      if (input.schema !== 1 || !Array.isArray(input.presets)) throw new Error("Unsupported settings format.");
      const pairs = (value: unknown, filter: (item: string) => boolean) =>
        Object.fromEntries(Object.entries(object(value)).filter(
          (entry): entry is [string, string] => typeof entry[1] === "string" && filter(entry[1])
        ));
      this.preferences = {
        schema: 1,
        presets: input.presets.map(preset => decodePreset(preset, 48_000)),
        deviceProfiles: pairs(input.deviceProfiles, item => profiles.includes(item)),
        profilePresets: pairs(input.profilePresets, () => true),
        profileCurves: decodeSignatures(input.profileCurves),
        agentAccess: input.agentAccess !== false,
        spotifyEnabled: input.spotifyEnabled !== false,
        spotifySharing: input.spotifySharing !== false,
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("Could not read saved settings. " + (error as Error).message, { cause: error });
      }
    }
    try { this.storedTrials = (await this.trials.results()).trials; }
    catch { this.storedTrials = []; }
    try { await this.refreshDevices(); }
    catch (error) { this.message = (error as Error).message; }
    this.loadReference();
  }

  setMcpAvailable(available: boolean) { this.mcpAvailable = available; }

  private async store(next: Preferences) {
    await writePrivateJSON(this.file, next);
    this.preferences = next;
  }

  private loadReference() {
    const preferred = this.preference(this.preferences.profilePresets, this.profile);
    const candidate = this.presets.find(preset => preset.id === preferred && preset.profile === this.profile);
    this.baseline = flat(this.profile);
    if (candidate) {
      try {
        compile(candidate, this.rate);
        this.baseline = candidate;
      } catch {
        this.message = "The saved reference is out of range for this output. Loaded Flat.";
      }
    }
    this.working = this.baseline;
    this.previous = null;
    this.bump();
  }

  private bump(preview: Preview | null = null) {
    this.preview = preview;
    this.proposal = null;
    this.revision = randomUUID();
    this.transitionMs = 330;
    this.transitionId++;
  }

  observeSignal(frame: SignalFrame, now = performance.now()) {
    if (this.route.mode !== "active" || this.bypass) return;
    this.spectral.observe(frame, this.program().program, now);
  }

  liveSpectralSummary(windowMs = 6_000) {
    if (this.route.mode !== "active" || this.bypass) return null;
    return this.spectral.summarize(windowMs);
  }

  dynamicAvailability() {
    if (this.trials.active) return { ok: false, reason: "Paused during blind listening trial", audible: false };
    if (this.route.mode !== "active") return { ok: false, reason: "Waiting for audio processing", audible: false };
    if (this.bypass) return { ok: false, reason: "Paused while processing is bypassed", audible: false };
    const summary = this.spectral.summarize(5_000);
    return { ok: true, audible: Boolean(summary && summary.audibleSeconds >= .5) };
  }

  dynamicContext(windowMs: number, shareSong = true): DynamicContext | null {
    const spectral = this.spectral.summarize(windowMs);
    if (!spectral) return null;
    const baseCompiled = this.compileProposal(this.working, false, null);
    const preview = this.activePreview;
    const currentDynamicFilters = preview?.dynamic ? (preview.filters ?? []) : [];
    return {
      profile: this.profile,
      reference: this.baseline.name,
      song: shareSong ? this.listeningSong() : null,
      headphoneSignature: headphoneSignatureFor(this.profile, this.preferences.profileCurves),
      workingNetCurveDb: curveSummary(baseCompiled.program),
      currentDynamicFilters,
      currentSpace: this.selectedSpace,
      spectral,
      spectralDeltaFromPrevious: null,
    };
  }

  async applyDynamicPreview(decision: DynamicDecision, fadeMs = 2_800) {
    if (this.trials.active || this.route.mode !== "active" || this.bypass) return;
    const clampedFade = Math.max(350, Math.min(8_000, Math.round(fadeMs)));
    const filters = decodeFilters(
      decision.filters.slice(0, 8).map(band => ({
        ...band,
        gain_db: Math.max(-12, Math.min(12, band.gain_db)),
        q: Math.max(.3, Math.min(6, band.q)),
        enabled: true,
        channels: "both",
      })),
      this.rate,
      true,
      8,
    ).filter(band => Math.abs(band.gain_db) >= .05);

    const proposal: Proposal = {
      id: randomUUID(),
      kind: "adjustment",
      rationale: shortText("Dynamic AI · " + decision.summary, "Rationale", 500),
      filters,
      ...(decision.space ? { space: decision.space } : this.activePreview?.space ? { space: this.activePreview.space } : {}),
    };
    const nextProgram = this.program(this.working, this.bypass, proposal, proposal);
    await this.send(nextProgram, false, clampedFade);
    this.preview = { ...proposal, enabled: true, dynamic: true };
    this.proposal = null;
    this.transitionMs = clampedFade;
    this.transitionId++;
  }

  async clearDynamicPreview() {
    if (this.preview?.dynamic) {
      await this.endPreview();
    }
  }

  private get activePreview() { return this.preview?.enabled ? this.preview : null; }

  private previewPreset(preset: Preset, preview: Proposal | null) {
    const base = preview?.kind === "preset" ? preview.preset
      : preview?.kind === "full" ? { ...preset, preamp_db: 0, filters: preview.filters }
      : preset;
    return preview?.space ? { ...base, space: preview.space } : base;
  }

  private materializePreview(preview: Preview | null) {
    const source = this.previewPreset(this.working, preview);
    if (!preview?.filters?.length || preview.kind === "full") return source;
    const filters = [...source.filters, ...preview.filters];
    return { ...source, filters: filters.length <= 24 ? filters : filters.filter(band => band.enabled && band.gain_db !== 0) };
  }

  private get selectedSpace() {
    return this.previewPreset(this.working, this.activePreview).space ?? spaceOff;
  }

  private resolveSpace(input: unknown) {
    const args = object(input);
    onlyKeys(args, ["room", "amount"]);
    if (args.room === undefined && args.amount === undefined) throw new Error("Choose a room or amount.");
    const current = this.selectedSpace;
    const room = args.room === undefined ? current.room : args.room;
    if (typeof room !== "string" || !Object.hasOwn(spaceRooms, room)) throw new Error("Unknown room.");
    const fallback = room === current.room && current.amount > 0
      ? current.amount : spaceRooms[room as Space["room"]].amount;
    return decodeSpace({ room, amount: args.amount === undefined ? fallback : args.amount });
  }

  private tuningProposal(
    rationale: string,
    filters?: Filter[],
    space?: Space,
    mode: "add" | "replace" | "full" = "replace",
  ): Proposal {
    const preview = this.activePreview;
    const previousFilters = preview?.filters ?? [];
    const nextSpace = space ?? preview?.space;
    if (mode === "full") {
      return { id: randomUUID(), kind: "full", rationale, space: nextSpace, filters: filters ?? [] };
    }
    if (preview?.kind === "full") {
      if (filters === undefined) {
        return { id: randomUUID(), kind: "full", rationale, space: nextSpace, filters: preview.filters };
      }
      if (mode === "add") {
        return { id: randomUUID(), kind: "full", rationale, space: nextSpace, filters: [...preview.filters, ...filters] };
      }
      // Replacing delta EQ on a full preview switches back to delta adjustment mode.
    }
    const proposal = {
      id: randomUUID(), rationale, space: nextSpace,
      filters: filters === undefined ? previousFilters : mode === "add" ? [...previousFilters, ...filters] : filters,
    };
    return preview?.kind === "preset" ? { ...proposal, kind: "preset", preset: preview.preset }
      : { ...proposal, kind: "adjustment" };
  }

  private presetDetail(preset: Preset) {
    let netCurveDb: Record<string, number> | undefined;
    try { netCurveDb = curveSummary(compile(preset, this.rate).program); } catch { /* out of range */ }
    return {
      id: preset.id, name: preset.name, profile: preset.profile, version: preset.version,
      preamp_db: preset.preamp_db, filters: preset.filters,
      ...(preset.space ? { space: preset.space } : {}),
      ...(netCurveDb ? { netCurveDb } : {}),
    };
  }

  private recentTrialSummaries() {
    return this.storedTrials
      .filter(trial => !trial.sham && (trial.reference.profile === this.profile || trial.reference.profile === "General"))
      .slice(-5)
      .reverse()
      .map(trial => ({
        finishedAt: trial.finishedAt,
        reference: trial.reference.name,
        profile: trial.reference.profile,
        preferred: trial.preferredCondition,
        comfort: trial.comfort,
        candidateFilters: [...trial.working.filters, ...trial.delta].filter(band => band.enabled && band.gain_db !== 0),
        ...(trial.working.space ? { candidateSpace: trial.working.space } : {}),
      }));
  }

  private listeningSong() {
    const playback = this.spotifyEnabled ? this.spotify?.snapshot : undefined;
    return playback?.state === "playing" ? { title: playback.title, artist: playback.artist } : this.sharedSong;
  }

  private listeningContext() {
    if (!this.preview) return null;
    const song = this.listeningSong();
    return { song, key: JSON.stringify([this.preview.id, this.baseline.id, song]) };
  }

  private feedbackPrompt(): FeedbackPrompt | null {
    const context = this.listeningContext();
    if (!context || this.route.mode !== "active" || this.bypass || !this.activePreview) return null;
    const id = this.listening.ready(context.key);
    return id ? { id, song: context.song } : null;
  }

  likedTuning(id: unknown): LikedTuning {
    const prompt = this.feedbackPrompt();
    if (!prompt || prompt.id !== id) throw new Error("The listening preview changed.");
    const intrinsic = this.compileProposal(this.working, false, this.activePreview);
    return { ...prompt, likedAt: new Date().toISOString(), reference: this.baseline.name,
      preset: this.materializePreview(this.activePreview), sampleRate: this.rate, effectivePreamp: intrinsic.preamp };
  }

  rejectedTuning(id: unknown): RejectedTuning {
    const prompt = this.feedbackPrompt();
    if (!prompt || prompt.id !== id) throw new Error("The listening preview changed.");
    const materialized = this.materializePreview(this.activePreview);
    return {
      ...prompt,
      rejectedAt: new Date().toISOString(),
      profile: materialized.profile,
      reference: this.baseline.name,
      filters: materialized.filters.filter(band => band.enabled && band.gain_db !== 0),
      ...(materialized.space ? { space: materialized.space } : {}),
    };
  }

  finishFeedback(id: string) { this.listening.finish(id); }

  chatAudio(shareSong: boolean) {
    const song = shareSong ? this.listeningSong() : null;
    const preview = this.activePreview;
    const preset = this.previewPreset(this.working, preview);
    const compiled = this.compileProposal(this.working, this.bypass, preview);
    const active = this.program();
    const stamp = JSON.stringify([this.revision, preview?.id, song]);
    const availablePresets = this.presets
      .filter(item => item.profile === this.profile || (item.profile === "General" && item.id !== "flat"))
      .map(item => this.presetDetail(item));
    const recentTrials = this.recentTrialSummaries();
    const liveSpectrum = this.route.mode === "active" && !this.bypass ? this.spectral.summarize(15_000) : null;
    return { stamp, data: {
      song, profile: this.profile, output: this.device?.name?.trim() ?? null, sampleRate: this.rate,
      routing: this.route.mode, bypassed: this.bypass, reference: this.baseline.name,
      basePreamp: preset.preamp_db,
      filters: preset.filters,
      previewMode: preview?.kind ?? null,
      previewFilters: preview?.filters ?? [],
      space: preset.space ?? spaceOff,
      effectivePreamp: compiled.preamp,
      headroom: Math.round(compiled.headroom * 100) / 100,
      loudnessMatched: this.matchPreviewLoudness && this.preview !== null && !this.preview.unavailableReason,
      activePreamp: Math.round(active.preamp * 100) / 100,
      netCurveDb: curveSummary(compiled.program),
      headphoneSignature: headphoneSignatureFor(this.profile, this.preferences.profileCurves),
      availablePresets,
      ...(liveSpectrum ? { liveSpectrum } : {}),
      ...(recentTrials.length ? { recentTrials } : {}),
    } };
  }

  async chatPreview(input: unknown, stamp: string, shareSong: boolean) {
    if (this.trials.active) throw new Error("Finish the blind listening trial before starting a preview.");
    if (stamp !== this.chatAudio(shareSong).stamp) throw new Error("The listening context changed. Read current audio again.");
    const args = object(input);
    onlyKeys(args, ["filters", "eq_mode", "space", "rationale"]);
    const rationale = shortText(args.rationale, "Rationale", 500);
    const space = args.space === undefined ? undefined : this.resolveSpace(args.space);
    if (args.eq_mode !== undefined && args.eq_mode !== "add" && args.eq_mode !== "replace" && args.eq_mode !== "full") {
      throw new Error("EQ mode must be add, replace, or full.");
    }
    const mode = (args.eq_mode as "add" | "replace" | "full" | undefined) ?? "add";
    const full = mode === "full";
    const limit = full ? 16 : 12;
    let filters: Filter[] | undefined;
    if (args.filters !== undefined) {
      const bands = Array.isArray(args.filters) && args.filters.length <= limit
        ? args.filters.map(value => {
          const band = object(value);
          onlyKeys(band, ["type", "frequency_hz", "gain_db", "q"]);
          return { ...band, enabled: true, channels: "both" };
        }) : args.filters;
      filters = decodeFilters(bands, this.rate, !full, limit).filter(band => band.gain_db !== 0);
    }
    if (!space && !(filters && (filters.length || mode === "replace" || mode === "full"))) {
      throw new Error("Provide an EQ or Space adjustment.");
    }
    const proposal = this.tuningProposal(rationale, filters, space, mode);
    await this.startPreview(proposal);
    const current = this.chatAudio(shareSong);
    return { stamp: current.stamp, data: {
      status: "preview_applied", audible: this.route.mode === "active" && !this.bypass,
      routing: this.route.mode, bypassed: this.bypass, space: current.data.space,
      previewMode: current.data.previewMode,
      previewFilters: current.data.previewFilters,
      netCurveDb: current.data.netCurveDb,
      effectivePreamp: current.data.effectivePreamp,
      headroom: current.data.headroom,
      loudnessMatched: current.data.loudnessMatched,
    } };
  }

  private compileProposal(preset: Preset, bypass: boolean, preview: Proposal | null) {
    const base = this.previewPreset(preset, preview);
    const deltas = preview?.kind === "full" ? [] : (preview?.filters ?? []);
    return compile(base, this.rate, bypass, deltas);
  }

  private program(
    preset = this.working,
    bypass = this.bypass,
    preview: Proposal | null = this.activePreview,
    compareWith: Proposal | null = this.preview?.unavailableReason ? null : this.preview,
  ) {
    const active = this.compileProposal(preset, bypass, preview);
    if (bypass || !this.matchPreviewLoudness || !compareWith) return active;
    let counterpart;
    try {
      counterpart = this.compileProposal(preset, false, preview ? null : compareWith);
    } catch {
      return active;
    }
    const activeLoudness = estimatedLoudnessDb(active.program);
    const counterpartLoudness = estimatedLoudnessDb(counterpart.program);
    const target = Math.min(activeLoudness, counterpartLoudness);
    return attenuateProgram(active, target - activeLoudness);
  }

  snapshot() {
    const current = this.program();
    const reference = this.compileProposal(this.baseline, false, null);
    const curve = Array.from({ length: 200 }, (_, index) => {
      const frequency = spectrumFrequency(index / 199, Math.min(20_000, this.rate / 2));
      return {
        frequency, active: filterResponse(current.program, frequency), reference: filterResponse(reference.program, frequency),
      };
    });
    return {
      revision: this.revision, profile: this.profile,
      baseline: this.baseline, working: this.working, canUndo: this.previous !== null,
      presets: this.presets,
      curve, transitionMs: this.transitionMs, transitionId: this.transitionId,
      preamp: current.preamp, headroom: current.headroom, bypass: this.bypass,
      preview: this.preview, matchPreviewLoudness: this.matchPreviewLoudness,
      activeSpace: this.selectedSpace, feedbackPrompt: this.feedbackPrompt(), agentAccess: this.agentAccess,
      headphoneSignature: headphoneSignatureFor(this.profile, this.preferences.profileCurves),
      mcpAvailable: this.mcpAvailable, sharedSong: this.sharedSong,
      spotifyAvailable: process.platform === "darwin",
      spotifyEnabled: this.spotifyEnabled, spotifySharingEnabled: this.spotifySharingEnabled,
      auditionActive: this.trials.active,
      devices: this.devices, device: this.device ?? null,
      enablingEQ: this.device !== undefined && this.eqRequested && this.route.mode !== "active",
      outputDiagnostic: this.outputDiagnostic,
      available: this.audio.available, route: this.route, message: this.message,
      audioUnavailableReason: process.platform === "darwin"
        ? "The audio helper is missing from this build. Open the bundled Resonance.app."
        : "System-wide EQ is currently available on macOS.",
    };
  }

  private async refreshDevices() {
    if (!this.audio.available) return;
    this.updateInventory(await this.audio.request<AudioInventory>("devices"));
  }

  private updateInventory(inventory: AudioInventory) {
    this.devices = inventory.devices;
    this.defaultUID = inventory.defaultUID;
    this.outputDiagnostic = inventory.diagnostic || "";
  }

  private async send(program: ReturnType<Controller["program"]>, force = false, fadeMs?: number) {
    if (this.route.mode !== "active") return;
    const payload = fadeMs !== undefined ? { ...program.program, fadeMs } : program.program;
    try {
      await this.audio.request("configure", this.device?.uid, payload);
    } catch (error) {
      if (force) await this.stop();
      throw error;
    }
  }

  private async stop() {
    this.eqRequested = false;
    this.spectral.reset();
    const wasRunning = this.route.mode !== "off";
    this.route = { mode: "off" };
    if (wasRunning && this.audio.available) {
      try { await this.audio.request("stop"); } catch { await this.audio.close(); }
    }
  }

  async prepareTrial(input: unknown) {
    const setup = this.trials.prepare(input, this.baseline,
      this.previewPreset(this.working, this.preview),
      this.preview?.kind === "full" ? [] : (this.preview?.filters ?? []));
    // In-app playback would be processed twice if the system-wide EQ were still routing.
    await this.stop();
    this.message = "";
    return setup;
  }

  cancelTrial(id?: unknown) { this.trials.cancel(id); }
  async recordTrial(input: unknown) {
    await this.trials.record(input);
    try { this.storedTrials = (await this.trials.results()).trials; }
    catch { /* keep prior cache */ }
  }
  trialResults() { return this.trials.results(); }

  interruptProbeForOutput(uid: unknown) {
    return typeof uid === "string" && uid !== this.defaultUID &&
      this.devices.some(device => device.uid === uid) && this.audio.interruptProbe();
  }

  async tick(now = performance.now()) {
    if (!this.audio.available) return;
    const before = this.device;
    try {
      await this.refreshDevices();
      if (this.device?.uid !== before?.uid || this.device?.sampleRate !== before?.sampleRate) {
        const restart = this.eqRequested;
        await this.stop();
        this.message = "";
        this.loadReference();
        this.eqRequested = restart;
      }
      if (this.route.mode === "active" || this.route.mode === "probe") {
        const status = await this.audio.request<AudioStatus>("status");
        if (status.mode === "off") throw new Error("The audio route stopped.");
        this.route = status;
      }
      if (!this.eqRequested || !this.device) return;
      if (this.route.mode === "off") {
        this.route = await this.audio.request<AudioStatus>("probe", this.device.uid);
      } else if (this.route.mode === "ready") {
        this.route = await this.audio.request<AudioStatus>("start", this.device.uid, this.program().program);
      }
    } catch (error) {
      if (error instanceof AudioCheckInterrupted) return;
      await this.stop();
      this.bump();
      this.message = (error as Error).message;
    } finally {
      const listening = this.route.mode === "active" && !this.bypass && this.activePreview;
      this.listening.observe(this.listeningContext()?.key, listening ? this.route : null, now);
    }
  }

  async action(name: string, input?: unknown) {
    this.message = "";
    switch (name) {
      case "selectOutput": {
        if (typeof input !== "string" || !this.devices.some(device => device.uid === input)) throw new Error("Unknown output.");
        if (input !== this.defaultUID) {
          await this.stop();
          this.updateInventory(await this.audio.request<AudioInventory>("selectOutput", input));
          this.loadReference();
        }
        this.eqRequested = this.device?.uid === input && !this.trials.active;
        break;
      }
      case "selectPreset": {
        const preset = this.presets.find(candidate => candidate.id === input);
        if (!preset) throw new Error("Unknown preset.");
        let next = this.program(preset, this.bypass, null, null);
        let preview = this.preview;
        if (preview) {
          try {
            this.compileProposal(preset, this.bypass, preview);
            next = this.program(preset, this.bypass, preview.enabled ? preview : null, preview);
            preview = { ...preview, unavailableReason: undefined };
          } catch (error) {
            preview = { ...preview, enabled: false, unavailableReason: (error as Error).message };
          }
        }
        await this.send(next);
        try {
          await this.store({
            ...this.preferences,
            deviceProfiles: { ...this.preferences.deviceProfiles, [this.deviceKey]: preset.profile },
            profilePresets: { ...this.preferences.profilePresets, [preset.profile]: preset.id },
          });
        } catch (error) {
          await this.send(this.program(), true);
          throw error;
        }
        this.working = this.baseline = preset;
        this.previous = null;
        this.bump(preview);
        break;
      }
      case "edit": {
        const preset = decodePreset(input, this.rate);
        if (preset.profile !== this.profile) throw new Error("The headphone profile changed.");
        const edited = { ...this.working, name: preset.name, preamp_db: preset.preamp_db, filters: preset.filters,
          ...(preset.space ? { space: preset.space } : {}) };
        await this.editWorking(edited);
        break;
      }
      case "setSpace": {
        const args = object(input);
        onlyKeys(args, ["space", "revision", "previewId"]);
        const preview = this.activePreview;
        if (args.revision !== this.revision || args.previewId !== (preview?.id ?? null)) {
          throw new Error("The audio settings changed. Adjust Space again.");
        }
        const space = decodeSpace(args.space);
        if (preview) await this.startPreview(this.tuningProposal(preview.rationale, undefined, space));
        else await this.editWorking({ ...this.working, space });
        break;
      }
      case "savePreset": {
        const args = typeof input === "string" ? { name: input, previewId: null } : object(input);
        if (args.previewId !== (this.preview?.id ?? null)) throw new Error("The preview changed. Open Save again.");
        if (this.preview?.unavailableReason) throw new Error(this.preview.unavailableReason);
        const name = shortText(args.name, "Preset name");
        const source = this.materializePreview(this.preview);
        const existing = this.preview ? undefined : this.preferences.presets.find(preset => preset.id === source.id);
        const saved = {
          ...source, name, id: existing?.id ?? randomUUID(),
          version: existing ? existing.version + 1 : 1,
        };
        await this.send(this.program(saved, this.bypass, null, null));
        try {
          await this.store({
            ...this.preferences,
            presets: [...this.preferences.presets.filter(p => p.id !== saved.id), saved],
            deviceProfiles: { ...this.preferences.deviceProfiles, [this.deviceKey]: saved.profile },
            profilePresets: { ...this.preferences.profilePresets, [saved.profile]: saved.id },
          });
        } catch (error) {
          await this.send(this.program(), true);
          throw error;
        }
        this.baseline = this.working = saved;
        this.previous = null;
        this.bump();
        break;
      }
      case "importPreset": {
        const imported = decodePreset(input, this.rate);
        const preset = { ...imported, id: randomUUID(), profile: this.profile };
        await this.send(this.program(preset, this.bypass, null, null));
        try {
          await this.store({
            ...this.preferences, presets: [...this.preferences.presets, preset],
            profilePresets: { ...this.preferences.profilePresets, [this.profile]: preset.id },
          });
        } catch (error) {
          await this.send(this.program(), true);
          throw error;
        }
        this.baseline = this.working = preset;
        this.previous = null;
        this.bump();
        break;
      }
      case "importSignature": {
        const args = object(input);
        onlyKeys(args, ["text", "source"]);
        const content = shortText(args.text, "Measurement file", 256 * 1024);
        const source = args.source === undefined ? "Imported FR measurement" : shortText(args.source, "Source name", 200);
        const signature = parseFrequencyResponse(content, this.profile, source);
        await this.store({
          ...this.preferences,
          profileCurves: { ...this.preferences.profileCurves, [this.profile]: signature },
        });
        break;
      }
      case "restore":
      case "undo": {
        const preset = name === "undo" ? this.previous : this.baseline;
        if (!preset) break;
        await this.send(this.program(preset, this.bypass, null, null), name === "restore");
        this.working = preset;
        this.previous = null;
        this.bump();
        break;
      }
      case "bypass": {
        if (typeof input !== "boolean") throw new Error("Invalid bypass state.");
        await this.send(this.program(this.working, input));
        this.bypass = input;
        this.listening.pause();
        this.proposal = null;
        this.revision = randomUUID();
        break;
      }
      case "enable":
        if (this.trials.active) throw new Error("Finish the blind listening trial before routing system audio.");
        if (!this.device) throw new Error("Connect a compatible stereo output.");
        this.eqRequested = true;
        break;
      case "stop":
        await this.stop();
        this.bump();
        break;
      case "agentAccess":
        if (typeof input !== "boolean") throw new Error("Invalid MCP access state.");
        if (!this.mcpAvailable) throw new Error("Local MCP access is unavailable.");
        if (input === this.agentAccess) break;
        const hadPreview = this.preview !== null;
        await this.store({
          ...this.preferences, agentAccess: input, spotifySharing: input && this.preferences.spotifySharing,
        });
        if (!input) this.sharedSong = null;
        this.bump();
        if (!input && hadPreview) await this.send(this.program(), true);
        break;
      case "shareSong":
      case "clearSong": {
        if (!this.agentAccess) throw new Error("Enable MCP access in Resonance.");
        let song: typeof this.sharedSong = null;
        if (name === "shareSong") {
          const args = object(input);
          onlyKeys(args, ["title", "artist"]);
          const title = shortText(args.title, "Song title", 200);
          const artist = args.artist === "" || args.artist === undefined ? "" : shortText(args.artist, "Artist", 200);
          song = { title, artist };
        }
        try { await this.endPreview(); }
        finally {
          this.sharedSong = song;
          this.bump();
        }
        break;
      }
      case "spotifyAccess":
        if (process.platform !== "darwin") throw new Error("Spotify playback detection requires macOS.");
        if (typeof input !== "boolean") throw new Error("Invalid Spotify access state.");
        if (input !== this.preferences.spotifyEnabled) {
          await this.store({
            ...this.preferences, spotifyEnabled: input, spotifySharing: input && this.preferences.spotifySharing,
          });
        }
        break;
      case "spotifySharing":
        if (typeof input !== "boolean") throw new Error("Invalid Spotify sharing state.");
        if (input && !this.agentAccess) throw new Error("Enable MCP access in Resonance.");
        if (input && !this.spotifyEnabled) throw new Error("Turn on Show Spotify in Resonance.");
        if (input !== this.preferences.spotifySharing) await this.store({ ...this.preferences, spotifySharing: input });
        break;
      case "setPreviewEnabled": {
        const args = object(input);
        onlyKeys(args, ["previewId", "enabled"]);
        const preview = this.preview;
        if (!preview || preview.id !== args.previewId) throw new Error("The AI preview changed.");
        if (typeof args.enabled !== "boolean") throw new Error("Invalid AI preview state.");
        if (args.enabled === preview.enabled) break;
        if (args.enabled && preview.unavailableReason) throw new Error(preview.unavailableReason);
        await this.send(this.program(this.working, this.bypass, args.enabled ? preview : null, preview));
        this.preview = { ...preview, enabled: args.enabled };
        this.listening.pause();
        break;
      }
      case "matchPreviewLoudness": {
        if (typeof input !== "boolean") throw new Error("Invalid loudness-matching state.");
        if (input === this.matchPreviewLoudness) break;
        const prior = this.matchPreviewLoudness;
        this.matchPreviewLoudness = input;
        if (this.preview) {
          try { await this.send(this.program()); }
          catch (error) {
            this.matchPreviewLoudness = prior;
            throw error;
          }
        }
        break;
      }
      case "dismiss":
        if (this.preview?.id === input) await this.endPreview();
        break;
      default: throw new Error("Unknown action.");
    }
    return this.snapshot();
  }

  get monitoredOutput() { return this.route.mode === "active" ? this.device?.uid : undefined; }
  private get agentAccess() { return this.mcpAvailable && this.preferences.agentAccess; }
  get spotifyEnabled() { return process.platform === "darwin" && this.preferences.spotifyEnabled; }
  get spotifySharingEnabled() { return this.agentAccess && this.spotifyEnabled && this.preferences.spotifySharing; }

  private async editWorking(preset: Preset) {
    await this.send(this.program(preset, this.bypass, null, null));
    this.previous = this.working;
    this.working = preset;
    this.bump();
  }

  private async startPreview(proposal: Proposal) {
    await this.send(this.program(this.working, this.bypass, proposal, proposal));
    this.preview = { ...proposal, enabled: true };
    this.proposal = null;
    this.transitionMs = 330;
    this.transitionId++;
    return { status: "preview_applied" } as const;
  }

  private stagePreview(proposal: Proposal) {
    const result = this.compileProposal(this.working, false, proposal);
    this.proposal = proposal;
    return {
      proposal_id: proposal.id, preamp_db: result.preamp, headroom_db: result.headroom,
      netCurveDb: curveSummary(result.program),
    };
  }

  private async endPreview() {
    const hadPreview = this.preview !== null;
    this.preview = null;
    if (hadPreview) await this.send(this.program(), true);
  }

  agent(name: string, input: unknown) {
    if (!this.agentAccess) throw new Error("Enable MCP access in Resonance.");
    const args = object(input);
    switch (name) {
      case "get_current_eq": {
        onlyKeys(args, []);
        const preview = this.activePreview;
        const compiled = this.compileProposal(this.working, this.bypass, preview);
        return {
          revision: this.revision, baseline: this.baseline, current: this.working,
          bypassed: this.bypass, activeDelta: preview?.filters ?? [],
          previewMode: preview?.kind ?? null,
          activeSpace: this.bypass ? spaceOff : this.selectedSpace,
          previewPreset: preview?.kind === "preset" ? this.previewPreset(this.working, preview) : null,
          effectivePreamp: compiled.preamp,
          headroom: Math.round(compiled.headroom * 100) / 100,
          loudnessMatched: this.matchPreviewLoudness && this.preview !== null && !this.preview.unavailableReason,
          netCurveDb: curveSummary(compiled.program),
          headphoneSignature: headphoneSignatureFor(this.profile, this.preferences.profileCurves),
          output: this.device ?? null, profile: this.profile,
          routing: this.route.mode,
        };
      }
      case "get_output_device":
        onlyKeys(args, []);
        return { output: this.device ?? null, routing: this.route.mode, revision: this.revision };
      case "list_presets":
        onlyKeys(args, []);
        return { selected: this.baseline.id, presets: this.presets.map(preset => this.presetDetail(preset)) };
      case "get_listening_context": {
        onlyKeys(args, []);
        const playback = this.spotifySharingEnabled ? this.spotify?.snapshot : undefined;
        const song = playback?.state === "playing"
          ? { title: playback.title, artist: playback.artist }
          : this.sharedSong;
        const profilePresets = this.presets.filter(preset =>
          preset.profile === this.profile || (preset.profile === "General" && preset.id !== "flat"));
        const savedPresets = this.preferences.presets.filter(preset =>
          preset.profile === this.profile || preset.profile === "General");
        const recentTrials = this.recentTrialSummaries();
        return {
          revision: this.revision, song, profile: this.profile,
          referencePreset: this.presetDetail(this.baseline),
          preferredPresets: savedPresets.map(preset => this.presetDetail(preset)),
          availablePresets: profilePresets.map(preset => this.presetDetail(preset)),
          headphoneSignature: headphoneSignatureFor(this.profile, this.preferences.profileCurves),
          ...(recentTrials.length ? { recentTrials } : {}),
        };
      }
      case "recommend_preset": {
        onlyKeys(args, ["preset_id", "expected_revision", "rationale"]);
        if (args.expected_revision !== this.revision) throw new Error("EQ context changed. Read the listening context again.");
        const preset = this.presets.find(candidate => candidate.id === args.preset_id);
        if (!preset) throw new Error("Unknown preset.");
        const rationale = shortText(args.rationale, "Rationale", 500);
        const proposal: Proposal = {
          id: randomUUID(), kind: "preset", preset, rationale,
        };
        const result = this.compileProposal(this.working, false, proposal);
        return this.startPreview(proposal).then(status => ({
          ...status, proposal_id: proposal.id, preset: presetSummary(preset),
          preamp_db: result.preamp, headroom_db: result.headroom,
        }));
      }
      case "propose_track_eq": {
        onlyKeys(args, ["expected_revision", "rationale", "filters"]);
        if (args.expected_revision !== this.revision) throw new Error("EQ context changed. Read the current EQ again.");
        const filters = decodeFilters(args.filters, this.rate, true, 12);
        const rationale = shortText(args.rationale, "Rationale", 500);
        if (!filters.some(band => band.enabled && band.gain_db !== 0)) throw new Error("Add an enabled tuning adjustment.");
        return this.stagePreview(this.tuningProposal(rationale, filters, undefined, "replace"));
      }
      case "propose_full_eq": {
        onlyKeys(args, ["expected_revision", "rationale", "filters"]);
        if (args.expected_revision !== this.revision) throw new Error("EQ context changed. Read the current EQ again.");
        const filters = decodeFilters(args.filters, this.rate, false, 16);
        const rationale = shortText(args.rationale, "Rationale", 500);
        return this.stagePreview(this.tuningProposal(rationale, filters, undefined, "full"));
      }
      case "propose_space": {
        onlyKeys(args, ["expected_revision", "rationale", "room", "amount"]);
        if (args.expected_revision !== this.revision) throw new Error("Audio context changed. Read the current EQ again.");
        const space = decodeSpace({ room: args.room, amount: args.amount });
        const rationale = shortText(args.rationale, "Rationale", 500);
        return this.stagePreview(this.tuningProposal(rationale, undefined, space));
      }
      case "apply_eq": {
        onlyKeys(args, ["proposal_id", "expected_revision", "mode"]);
        if (args.mode !== "preview") throw new Error("Only preview is available for MCP proposals.");
        if (args.expected_revision !== this.revision) throw new Error("Proposal or EQ revision is stale.");
        if (this.preview && this.preview.id === args.proposal_id) {
          return { status: this.preview.enabled ? "preview_applied" : "preview_paused" };
        }
        if (!this.proposal || args.proposal_id !== this.proposal.id) {
          throw new Error("Proposal or EQ revision is stale.");
        }
        return this.startPreview(this.proposal);
      }
      case "cancel_preview":
        onlyKeys(args, ["proposal_id", "expected_revision"]);
        if (args.expected_revision !== this.revision) throw new Error("EQ revision is stale.");
        if (this.preview && this.preview.id === args.proposal_id) {
          return this.endPreview().then(() => ({ status: "preview_ended" }));
        }
        if (this.proposal && this.proposal.id === args.proposal_id) {
          this.proposal = null;
          return { status: "proposal_canceled" };
        }
        throw new Error("Proposal or EQ revision is stale.");
      case "restore_reference":
        onlyKeys(args, ["expected_revision"]);
        if (args.expected_revision !== this.revision) throw new Error("EQ revision is stale.");
        return this.action("restore", null).then(state => ({ status: "restored", revision: state.revision }));
      default: throw new Error("Unknown MCP tool.");
    }
  }
}

export type Snapshot = ReturnType<Controller["snapshot"]>;
