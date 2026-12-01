import { type Filter, type Space } from "./eq.js";
import { spectralDelta, type MusicalBand, type SpectralSummary } from "./spectral-tracker.js";
import { emptyUsage, mergeUsage, type TokenUsage } from "./usage-cost.js";

export type DynamicSensitivity = "sensitive" | "balanced" | "subtle";

export interface DynamicContext {
  profile: string;
  reference: string;
  song: { title: string; artist: string } | null;
  headphoneSignature: unknown;
  workingNetCurveDb: Record<string, number>;
  currentDynamicFilters: Filter[];
  currentSpace: Space;
  spectral: SpectralSummary;
  spectralDeltaFromPrevious: Record<string, number> | null;
  triggerReason?: string;
}

export interface DynamicDecision {
  hold: boolean;
  summary: string;
  filters: Filter[];
  space?: Space;
  usage?: TokenUsage;
}

export interface DynamicEQState {
  enabled: boolean;
  sensitivity: DynamicSensitivity;
  cooldownSeconds: number;
  fadeMs: number;
  phase: "off" | "listening" | "confirming" | "analyzing" | "feathering" | "active" | "paused" | "error";
  status: string;
  lastNote: string;
  lastTrigger: string;
  lastUpdatedAt: string | null;
  stepCount: number;
  changeScore: number;
  currentShiftDb: number | null;
  modelLabel: string;
  lastBandCount: number;
  lastHold: boolean;
  usage: TokenUsage;
  lastCallUsage: TokenUsage | null;
  spectral: SpectralSummary | null;
  liveSpectral: SpectralSummary | null;
}

export interface SignatureShift {
  changed: boolean;
  score: number;
  maxBandShiftDb: number;
  meanBandShiftDb: number;
  crestShiftDb: number;
  tiltShiftDb: number;
  rmsShiftDb: number;
  trendChanged: boolean;
  dominantBand: MusicalBand;
  reason: string;
}

interface SensitivityThresholds {
  maxBandDb: number;
  meanBandDb: number;
  crestDb: number;
  tiltDb: number;
  rmsDb: number;
  sustainedMs: number;
  cooldownSeconds: number;
}

export const sensitivityPresets: Record<DynamicSensitivity, SensitivityThresholds> = {
  sensitive: { maxBandDb: 1.4, meanBandDb: 0.9, crestDb: 1.6, tiltDb: 0.7, rmsDb: 2.0, sustainedMs: 1_200, cooldownSeconds: 10 },
  balanced: { maxBandDb: 2.0, meanBandDb: 1.2, crestDb: 2.2, tiltDb: 1.0, rmsDb: 2.8, sustainedMs: 1_800, cooldownSeconds: 15 },
  subtle: { maxBandDb: 2.8, meanBandDb: 1.6, crestDb: 3.0, tiltDb: 1.4, rmsDb: 3.8, sustainedMs: 2_400, cooldownSeconds: 25 },
};

const bandLabels: Record<MusicalBand, string> = {
  subBass: "Sub-bass",
  midBass: "Mid-bass",
  lowMids: "Low-mids",
  mids: "Mids",
  upperMids: "Upper-mids",
  presence: "Presence",
  brilliance: "Brilliance",
  air: "Air",
};

export function signatureShift(
  current: SpectralSummary,
  previous: SpectralSummary,
  sensitivity: DynamicSensitivity = "balanced",
): SignatureShift {
  const th = sensitivityPresets[sensitivity];
  const signedDeltas = spectralDelta(current, previous);
  const entries = Object.entries(signedDeltas) as [MusicalBand, number][];
  let dominantBand: MusicalBand = "mids";
  let dominantSigned = 0;
  let sumAbs = 0;
  for (const [band, delta] of entries) {
    const abs = Math.abs(delta);
    sumAbs += abs;
    if (abs >= Math.abs(dominantSigned)) {
      dominantSigned = delta;
      dominantBand = band;
    }
  }
  const maxBandShiftDb = Math.round(Math.abs(dominantSigned) * 10) / 10;
  const meanBandShiftDb = Math.round((sumAbs / Math.max(1, entries.length)) * 10) / 10;
  const crestShiftDb = Math.round(Math.abs(current.crestDb - previous.crestDb) * 10) / 10;
  const tiltShiftDb = Math.round(Math.abs(current.spectralTiltDbPerOctave - previous.spectralTiltDbPerOctave) * 10) / 10;
  const rmsShiftDb = Math.round(Math.abs(current.avgRmsDb - previous.avgRmsDb) * 10) / 10;
  const trendChanged = current.energyTrend !== "steady" && current.energyTrend !== previous.energyTrend;

  const scores = [
    { ratio: maxBandShiftDb / th.maxBandDb, reason: `${bandLabels[dominantBand]} ${dominantSigned > 0 ? "+" : ""}${dominantSigned.toFixed(1)} dB` },
    { ratio: meanBandShiftDb / th.meanBandDb, reason: `Broad tonal shift (Δ${meanBandShiftDb.toFixed(1)} dB)` },
    { ratio: crestShiftDb / th.crestDb, reason: `Density shift (crest Δ${crestShiftDb.toFixed(1)} dB)` },
    { ratio: tiltShiftDb / th.tiltDb, reason: `Warmth/brightness shift (tilt Δ${tiltShiftDb.toFixed(1)})` },
    { ratio: rmsShiftDb / th.rmsDb, reason: `Energy shift (RMS Δ${rmsShiftDb.toFixed(1)} dB)` },
  ];
  scores.sort((a, b) => b.ratio - a.ratio);
  const top = scores[0];
  const score = Math.round(Math.max(top.ratio, trendChanged ? 1.05 : 0) * 100) / 100;
  const reason = trendChanged && top.ratio < 1
    ? `Section ${current.energyTrend}`
    : top.reason;

  return {
    changed: score >= 1,
    score,
    maxBandShiftDb,
    meanBandShiftDb,
    crestShiftDb,
    tiltShiftDb,
    rmsShiftDb,
    trendChanged,
    dominantBand,
    reason,
  };
}

export interface DynamicBridge {
  canRun(): { ok: boolean; reason?: string; audible: boolean };
  configured(): boolean;
  modelLabel?: () => string;
  readLiveSpectral?: () => SpectralSummary | null;
  readContext(windowMs: number): DynamicContext | null;
  adapt(context: DynamicContext, signal: AbortSignal): Promise<DynamicDecision>;
  apply(decision: DynamicDecision, fadeMs: number): Promise<void>;
  clearDynamicPreview(): Promise<void>;
  onState(state: DynamicEQState): void;
}

const shortWindowMs = 4_000;
const contextWindowMs = 12_000;

export class DynamicEQManager {
  private enabled = false;
  private sensitivity: DynamicSensitivity = "balanced";
  private fadeMs = 2_800;
  private phase: DynamicEQState["phase"] = "off";
  private status = "Off";
  private lastNote = "";
  private lastTrigger = "";
  private lastUpdatedAt: string | null = null;
  private stepCount = 0;
  private changeScore = 0;
  private currentShiftDb: number | null = null;
  private lastBandCount = 0;
  private lastHold = false;
  private usage: TokenUsage = emptyUsage();
  private lastCallUsage: TokenUsage | null = null;
  private lastSpectral: SpectralSummary | null = null;
  private lastContextKey = "";
  private liveSpectral: SpectralSummary | null = null;
  private lastRunAt = 0;
  private shiftStartedAt: number | null = null;
  private featheringUntil = 0;
  private pending?: AbortController;
  private timer?: NodeJS.Timeout;
  private featherTimer?: NodeJS.Timeout;

  constructor(private readonly bridge: DynamicBridge) {}

  get active() { return this.enabled; }

  state(): DynamicEQState {
    return {
      enabled: this.enabled,
      sensitivity: this.sensitivity,
      cooldownSeconds: sensitivityPresets[this.sensitivity].cooldownSeconds,
      fadeMs: this.fadeMs,
      phase: this.phase,
      status: this.status,
      lastNote: this.lastNote,
      lastTrigger: this.lastTrigger,
      lastUpdatedAt: this.lastUpdatedAt,
      stepCount: this.stepCount,
      changeScore: this.changeScore,
      currentShiftDb: this.currentShiftDb,
      modelLabel: this.bridge.modelLabel?.() ?? "LLM",
      lastBandCount: this.lastBandCount,
      lastHold: this.lastHold,
      usage: this.usage,
      lastCallUsage: this.lastCallUsage,
      spectral: this.lastSpectral,
      liveSpectral: this.liveSpectral ?? this.lastSpectral,
    };
  }

  private emit() {
    this.bridge.onState(this.state());
  }

  async configure(input: { enabled?: boolean; sensitivity?: string; fadeMs?: number }) {
    if (input.sensitivity !== undefined) {
      if (input.sensitivity !== "sensitive" && input.sensitivity !== "balanced" && input.sensitivity !== "subtle") {
        throw new Error("Sensitivity must be sensitive, balanced, or subtle.");
      }
      this.sensitivity = input.sensitivity;
    }
    if (input.fadeMs !== undefined) {
      if (typeof input.fadeMs !== "number" || !Number.isFinite(input.fadeMs) || input.fadeMs < 500 || input.fadeMs > 8_000) {
        throw new Error("Feather transition must be between 0.5 and 8 seconds.");
      }
      this.fadeMs = Math.round(input.fadeMs);
    }
    if (input.enabled !== undefined && input.enabled !== this.enabled) {
      if (input.enabled) {
        if (!this.bridge.configured()) {
          throw new Error("Connect OpenAI or Claude in Settings before enabling Dynamic AI EQ.");
        }
        this.enabled = true;
        this.stepCount = 0;
        this.lastRunAt = 0;
        this.shiftStartedAt = null;
        this.lastContextKey = "";
        this.featheringUntil = 0;
        this.changeScore = 0;
        this.currentShiftDb = null;
        this.lastNote = "";
        this.lastTrigger = "";
        this.lastBandCount = 0;
        this.lastHold = false;
        this.phase = "listening";
        this.status = "Listening for musical signature…";
        this.startTimer();
      } else {
        this.stopInternal();
        await this.bridge.clearDynamicPreview();
      }
    }
    this.emit();
    return this.state();
  }

  stop() {
    this.stopInternal();
    this.emit();
  }

  private stopInternal() {
    this.enabled = false;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    if (this.featherTimer) {
      clearTimeout(this.featherTimer);
      this.featherTimer = undefined;
    }
    this.pending?.abort(new Error("Dynamic AI EQ stopped."));
    this.pending = undefined;
    this.phase = "off";
    this.status = "Off";
    this.changeScore = 0;
    this.currentShiftDb = null;
    this.shiftStartedAt = null;
    this.featheringUntil = 0;
    this.lastSpectral = null;
    this.lastContextKey = "";
    this.liveSpectral = null;
  }

  private startTimer() {
    if (this.timer) clearInterval(this.timer);
    this.timer = setInterval(() => {
      void this.tick();
    }, 500);
    this.timer.unref?.();
  }

  async tick(now = Date.now()) {
    if (!this.enabled || this.pending) return;
    const availability = this.bridge.canRun();
    if (!availability.ok) {
      this.shiftStartedAt = null;
      const nextPhase = "paused";
      const nextStatus = availability.reason ?? "Paused";
      if (this.phase !== nextPhase || this.status !== nextStatus) {
        this.phase = nextPhase;
        this.status = nextStatus;
        this.emit();
      }
      return;
    }

    const th = sensitivityPresets[this.sensitivity];
    const shortContext = this.bridge.readContext(shortWindowMs);
    const live = this.bridge.readLiveSpectral?.() ?? shortContext?.spectral ?? null;
    this.liveSpectral = live ?? this.liveSpectral;

    if (!shortContext || shortContext.spectral.audibleSeconds < 2.2) {
      this.shiftStartedAt = null;
      this.changeScore = shortContext ? Math.min(.9, shortContext.spectral.audibleSeconds / 3) : 0;
      this.phase = "listening";
      this.status = availability.audible
        ? "Sampling live audio signature…"
        : "Waiting for audible playback…";
      this.emit();
      return;
    }

    const contextKey = JSON.stringify([shortContext.profile, shortContext.reference, shortContext.song]);

    // 1. Initial calibration once ~3s of music is captured.
    if (!this.lastSpectral) {
      if (shortContext.spectral.audibleSeconds >= 3.0) {
        await this.runStep(false, "Initial signature calibration", now);
      } else {
        this.changeScore = Math.min(.95, shortContext.spectral.audibleSeconds / 3.0);
        this.phase = "listening";
        this.status = "Calibrating initial sound signature…";
        this.emit();
      }
      return;
    }

    // 2. Immediate trigger on new song, headphone profile, or base preset change.
    if (contextKey !== this.lastContextKey) {
      this.shiftStartedAt = null;
      await this.runStep(false, "New song or preset detected", now);
      return;
    }

    // 3. Compare live 4s window against the anchored signature that the current EQ was tuned for.
    const shift = signatureShift(shortContext.spectral, this.lastSpectral, this.sensitivity);
    this.changeScore = Math.min(1, shift.score);
    this.currentShiftDb = shift.maxBandShiftDb;

    const cooldownMs = th.cooldownSeconds * 1_000;
    const elapsedSinceRun = this.lastRunAt ? now - this.lastRunAt : Infinity;
    const feathering = now < this.featheringUntil;

    if (feathering) {
      this.shiftStartedAt = null;
      this.phase = "feathering";
      this.status = `Feathering EQ (${(this.fadeMs / 1000).toFixed(1)}s) · ${this.lastNote}`;
      this.emit();
      return;
    }

    if (shift.changed) {
      if (elapsedSinceRun < cooldownMs) {
        this.shiftStartedAt = null;
        const wait = Math.max(1, Math.ceil((cooldownMs - elapsedSinceRun) / 1_000));
        this.phase = "active";
        this.status = `Shift detected (${shift.reason}) · cooldown ${wait}s`;
        this.emit();
        return;
      }
      if (this.shiftStartedAt === null) this.shiftStartedAt = now;
      const heldMs = now - this.shiftStartedAt;
      if (heldMs >= th.sustainedMs) {
        this.shiftStartedAt = null;
        await this.runStep(false, shift.reason, now);
        return;
      }
      this.phase = "confirming";
      this.status = `Section shift (${shift.reason}) — confirming…`;
      this.emit();
      return;
    }

    // Passage is steady — stay local, zero LLM calls!
    this.shiftStartedAt = null;
    this.phase = "active";
    this.status = this.lastNote
      ? `${this.lastNote} · watching for shift (Δ${shift.maxBandShiftDb.toFixed(1)} dB)`
      : `Monitoring signature · steady (Δ${shift.maxBandShiftDb.toFixed(1)} dB)`;
    this.emit();
  }

  async stepNow(now = Date.now()) {
    if (!this.bridge.configured()) {
      throw new Error("Connect OpenAI or Claude in Settings before using Dynamic AI EQ.");
    }
    if (!this.enabled) {
      await this.configure({ enabled: true });
    }
    if (this.pending) return this.state();
    await this.runStep(true, "Manual adaptation", now);
    return this.state();
  }

  private async runStep(manual: boolean, triggerReason: string, now = Date.now()) {
    const availability = this.bridge.canRun();
    if (!availability.ok) {
      if (manual) throw new Error(availability.reason ?? "Start audio processing first.");
      return;
    }
    // Use the shorter recent window when reacting to a detected section shift so the LLM sees the NEW section clearly.
    const windowMs = this.lastSpectral && !manual ? shortWindowMs : contextWindowMs;
    const context = this.bridge.readContext(windowMs) ?? this.bridge.readContext(contextWindowMs);
    if (!context || (!manual && context.spectral.audibleSeconds < 2)) {
      if (manual) throw new Error("Play music for a few seconds so Resonance can analyze the spectrum.");
      return;
    }
    const contextKey = JSON.stringify([context.profile, context.reference, context.song]);
    const enriched: DynamicContext = {
      ...context,
      triggerReason,
      spectralDeltaFromPrevious: this.lastSpectral ? spectralDelta(context.spectral, this.lastSpectral) : null,
    };
    const controller = new AbortController();
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(45_000)]);
    this.pending = controller;
    this.liveSpectral = context.spectral;
    this.lastTrigger = triggerReason;
    this.changeScore = 1;
    this.phase = "analyzing";
    this.status = `${triggerReason} · sending to ${this.bridge.modelLabel?.() ?? "LLM"}…`;
    this.emit();
    try {
      const decision = await this.bridge.adapt(enriched, signal);
      signal.throwIfAborted();
      if (!this.enabled) return;
      if (decision.usage) {
        this.usage = mergeUsage(this.usage, decision.usage);
        this.lastCallUsage = decision.usage;
      }
      if (!decision.hold) {
        await this.bridge.apply(decision, this.fadeMs);
      }
      this.lastSpectral = context.spectral;
      this.lastContextKey = contextKey;
      this.lastRunAt = now;
      this.stepCount++;
      this.lastBandCount = decision.filters.length;
      this.lastHold = decision.hold;
      this.changeScore = 0;
      this.currentShiftDb = 0;
      this.lastNote = decision.summary || (decision.hold ? "Holding current contour" : "Feathered EQ update");
      this.lastUpdatedAt = new Date().toISOString();
      if (this.featherTimer) clearTimeout(this.featherTimer);
      if (!decision.hold) {
        this.featheringUntil = now + this.fadeMs;
        this.phase = "feathering";
        this.status = `Feathering EQ (${(this.fadeMs / 1000).toFixed(1)}s) · ${this.lastNote}`;
        this.featherTimer = setTimeout(() => {
          this.featherTimer = undefined;
          if (this.enabled && this.phase === "feathering") {
            this.phase = "active";
            this.status = `${this.lastNote} · watching for shift`;
            this.emit();
          }
        }, this.fadeMs);
        this.featherTimer.unref?.();
      } else {
        this.featheringUntil = 0;
        this.phase = "active";
        this.status = `${this.lastNote} · watching for shift`;
      }
    } catch (error) {
      if (!this.enabled || controller.signal.aborted) return;
      this.lastRunAt = now;
      this.phase = "error";
      this.status = (error as Error).message || "Dynamic AI EQ update failed.";
    } finally {
      if (this.pending === controller) this.pending = undefined;
      this.emit();
    }
  }
}
