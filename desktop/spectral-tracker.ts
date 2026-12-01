import { filterResponse, type Program } from "./eq.js";
import { spectrumBands, spectrumFloorDb, spectrumFrequency, type SignalFrame } from "./signal-data.js";

export type MusicalBand = "subBass" | "midBass" | "lowMids" | "mids" | "upperMids" | "presence" | "brilliance" | "air";

export interface SpectralSummary {
  windowSeconds: number;
  audibleSeconds: number;
  sampleCount: number;
  avgRmsDb: number;
  peakDb: number;
  crestDb: number;
  spectralTiltDbPerOctave: number;
  energyTrend: "building" | "steady" | "dropping";
  stereoBalanceDb: number;
  bandsRelativeDb: Record<MusicalBand, number>;
}

const bandDefinitions: readonly { key: MusicalBand; minHz: number; maxHz: number; centerHz: number }[] = [
  { key: "subBass", minHz: 20, maxHz: 60, centerHz: 35 },
  { key: "midBass", minHz: 60, maxHz: 160, centerHz: 100 },
  { key: "lowMids", minHz: 160, maxHz: 400, centerHz: 250 },
  { key: "mids", minHz: 400, maxHz: 1_000, centerHz: 630 },
  { key: "upperMids", minHz: 1_000, maxHz: 2_500, centerHz: 1_600 },
  { key: "presence", minHz: 2_500, maxHz: 5_000, centerHz: 3_500 },
  { key: "brilliance", minHz: 5_000, maxHz: 10_000, centerHz: 7_000 },
  { key: "air", minHz: 10_000, maxHz: 20_000, centerHz: 14_000 },
];

interface SampleEntry {
  now: number;
  dtMs: number;
  rms: number;
  rmsLeft: number;
  rmsRight: number;
  peak: number;
  bandsDb: number[];
}

function round1(value: number) {
  return Math.round(value * 10) / 10;
}

export class SpectralTracker {
  private samples: SampleEntry[] = [];
  private lastNow = -Infinity;

  constructor(private readonly maxWindowMs = 24_000) {}

  reset() {
    this.samples = [];
    this.lastNow = -Infinity;
  }

  observe(frame: SignalFrame, program: Program, now = performance.now()) {
    const dtMs = Number.isFinite(this.lastNow) ? Math.max(0, Math.min(300, now - this.lastNow)) : 40;
    this.lastNow = now;
    const peak = Math.max(frame.peak[0], frame.peak[1]);
    const rms = Math.sqrt(.5 * (frame.rms[0] * frame.rms[0] + frame.rms[1] * frame.rms[1]));
    this.prune(now);
    // Ignore silence / paused playback so quiet gaps don't distort the musical balance.
    if (peak < 1e-4 || rms < 5e-5) return;

    const bandPower = new Float64Array(bandDefinitions.length);
    const bandCount = new Uint16Array(bandDefinitions.length);
    const preampDb = 20 * Math.log10(Math.max(1e-6, program.gain));

    for (let i = 0; i < frame.spectrum.length; i++) {
      const hz = spectrumFrequency((i + .5) / spectrumBands, frame.upperHz);
      const bandIndex = bandDefinitions.findIndex(def => hz >= def.minHz && hz < def.maxHz);
      if (bandIndex === -1) continue;
      const value = frame.spectrum[i];
      // Reconstruct post-EQ bin dBFS and subtract the active EQ response to estimate raw pre-EQ energy.
      const postDb = spectrumFloorDb * (1 - value);
      let eqDb = 0;
      if (value > .005) {
        const [leftDb, rightDb] = filterResponse(program, hz);
        eqDb = (leftDb + rightDb) / 2;
      }
      const preEqDb = Math.max(spectrumFloorDb, postDb - eqDb - preampDb);
      bandPower[bandIndex] += 10 ** (preEqDb / 10);
      bandCount[bandIndex]++;
    }

    const bandsDb = bandDefinitions.map((_, index) =>
      bandCount[index] ? 10 * Math.log10(Math.max(1e-12, bandPower[index] / bandCount[index])) : spectrumFloorDb,
    );
    this.samples.push({
      now, dtMs, rms, rmsLeft: frame.rms[0], rmsRight: frame.rms[1], peak, bandsDb,
    });
  }

  private prune(now: number) {
    const cutoff = now - this.maxWindowMs;
    while (this.samples.length && this.samples[0].now < cutoff) this.samples.shift();
  }

  summarize(windowMs = 20_000, now = performance.now()): SpectralSummary | null {
    this.prune(now);
    const cutoff = now - windowMs;
    const relevant = this.samples.filter(entry => entry.now >= cutoff);
    if (relevant.length < 4) return null;

    let audibleMs = 0;
    let rmsSqSum = 0, leftSqSum = 0, rightSqSum = 0;
    let peakMax = 0, crestSum = 0;
    const bandLinear = new Float64Array(bandDefinitions.length);

    for (const entry of relevant) {
      audibleMs += entry.dtMs;
      rmsSqSum += entry.rms * entry.rms;
      leftSqSum += entry.rmsLeft * entry.rmsLeft;
      rightSqSum += entry.rmsRight * entry.rmsRight;
      peakMax = Math.max(peakMax, entry.peak);
      crestSum += 20 * Math.log10(Math.max(1, entry.peak / Math.max(1e-6, entry.rms)));
      for (let i = 0; i < bandDefinitions.length; i++) {
        bandLinear[i] += 10 ** (entry.bandsDb[i] / 10);
      }
    }

    const count = relevant.length;
    const avgRms = Math.sqrt(rmsSqSum / count);
    const avgLeft = Math.sqrt(leftSqSum / count);
    const avgRight = Math.sqrt(rightSqSum / count);
    const stereoBalanceDb = round1(20 * Math.log10(Math.max(1e-6, avgRight) / Math.max(1e-6, avgLeft)));

    const rawBandsDb = bandDefinitions.map((_, i) => 10 * Math.log10(Math.max(1e-12, bandLinear[i] / count)));
    const meanBandDb = rawBandsDb.reduce((a, b) => a + b, 0) / rawBandsDb.length;
    const bandsRelativeDb = {} as Record<MusicalBand, number>;
    for (let i = 0; i < bandDefinitions.length; i++) {
      bandsRelativeDb[bandDefinitions[i].key] = round1(rawBandsDb[i] - meanBandDb);
    }

    // Linear regression of dB vs log2(centerHz) to estimate spectral tilt (dB/octave).
    const xs = bandDefinitions.map(def => Math.log2(def.centerHz));
    const meanX = xs.reduce((a, b) => a + b, 0) / xs.length;
    let numerator = 0, denominator = 0;
    for (let i = 0; i < xs.length; i++) {
      const dx = xs[i] - meanX;
      numerator += dx * (rawBandsDb[i] - meanBandDb);
      denominator += dx * dx;
    }
    const spectralTiltDbPerOctave = round1(denominator > 0 ? numerator / denominator : 0);

    // Compare energy in the most recent 25% of the window vs the earlier 75%.
    const splitTime = now - Math.min(5_000, windowMs * .25);
    const recent = relevant.filter(entry => entry.now >= splitTime);
    const earlier = relevant.filter(entry => entry.now < splitTime);
    let energyTrend: SpectralSummary["energyTrend"] = "steady";
    if (recent.length >= 2 && earlier.length >= 2) {
      const recentRms = Math.sqrt(recent.reduce((sum, e) => sum + e.rms * e.rms, 0) / recent.length);
      const earlierRms = Math.sqrt(earlier.reduce((sum, e) => sum + e.rms * e.rms, 0) / earlier.length);
      const diffDb = 20 * Math.log10(Math.max(1e-6, recentRms) / Math.max(1e-6, earlierRms));
      if (diffDb >= 1.5) energyTrend = "building";
      else if (diffDb <= -1.5) energyTrend = "dropping";
    }

    return {
      windowSeconds: round1(windowMs / 1_000),
      audibleSeconds: round1(audibleMs / 1_000),
      sampleCount: count,
      avgRmsDb: round1(20 * Math.log10(Math.max(1e-6, avgRms))),
      peakDb: round1(20 * Math.log10(Math.max(1e-6, peakMax))),
      crestDb: round1(crestSum / count),
      spectralTiltDbPerOctave,
      energyTrend,
      stereoBalanceDb,
      bandsRelativeDb,
    };
  }
}

export function spectralDelta(current: SpectralSummary, previous: SpectralSummary): Record<MusicalBand, number> {
  const result = {} as Record<MusicalBand, number>;
  for (const def of bandDefinitions) {
    result[def.key] = round1(current.bandsRelativeDb[def.key] - previous.bandsRelativeDb[def.key]);
  }
  return result;
}
