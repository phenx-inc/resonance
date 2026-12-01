export interface HeadphoneSignature {
  profile: string;
  source: string;
  target: string;
  summary: string;
  bandDeviationsDb: Record<string, number>;
  notableFeatures: string[];
}

export const builtInSignatures: Record<string, HeadphoneSignature> = {
  "Edition XS": {
    profile: "Edition XS",
    source: "Built-in reference acoustic profile (open-back planar magnetic)",
    target: "Neutral over-ear reference (Harman / JM-1 style)",
    summary: "Open-back planar with deep linear bass that rolls off slightly below 50 Hz vs. Harman, a well-known upper-midrange dip around 1.5–2.2 kHz (wide stage, slightly recessed vocals), mild 2.8–3.2 kHz ear-gain energy, and bright treble peaks around 6–7 kHz and 8–10 kHz.",
    bandDeviationsDb: {
      "32Hz": -3.5,
      "63Hz": -1.5,
      "125Hz": 0.0,
      "250Hz": 0.5,
      "500Hz": 0.0,
      "1000Hz": 0.0,
      "1850Hz": -3.5,
      "3000Hz": 1.5,
      "4000Hz": 0.5,
      "6500Hz": 2.5,
      "9000Hz": 2.5,
      "14000Hz": 1.5,
    },
    notableFeatures: [
      "Sub-bass roll-off below ~55 Hz responds cleanly to a +2.5 to +4.5 dB low shelf with very low planar distortion.",
      "Broad 1.5–2.2 kHz dip (centered ~1.8–1.9 kHz) gives spaciousness; filling +1.5 to +3.5 dB brings vocals forward, while leaving some dip preserves stage width.",
      "Energy around 2.8–3.2 kHz can add shout/glare if boosted alongside 1.85 kHz; a gentle cut around 2.9–3.1 kHz keeps upper mids natural.",
      "Treble peaks near 6–7 kHz and 8.5–10 kHz drive sibilance/fatigue on bright tracks; targeted cuts or a high shelf tame harshness without killing detail.",
    ],
  },
  "Status Pro X": {
    profile: "Status Pro X",
    source: "Built-in reference acoustic profile (onboard EQ disabled)",
    target: "Neutral in-ear reference",
    summary: "Warm low-end tuning with slightly elevated mid-bass and relaxed upper mids/presence when onboard EQ is turned off.",
    bandDeviationsDb: {
      "32Hz": -1.5,
      "63Hz": 0.5,
      "125Hz": 1.0,
      "250Hz": 1.0,
      "500Hz": 0.0,
      "1000Hz": -1.0,
      "2000Hz": -1.5,
      "3000Hz": -1.5,
      "6000Hz": 0.5,
      "10000Hz": -0.5,
    },
    notableFeatures: [
      "Small 150–250 Hz cut cleans up warmth and improves separation.",
      "Lifting 1–2.5 kHz restores vocal clarity and immediacy.",
      "Sub-bass shelf around 30–50 Hz adds rumble without muddying mid-bass.",
    ],
  },
  "AirPods Pro 3": {
    profile: "AirPods Pro 3",
    source: "Built-in reference acoustic profile (adaptive in-ear)",
    target: "Neutral in-ear reference",
    summary: "Balanced adaptive in-ear response close to neutral with gentle bass warmth and controlled upper treble.",
    bandDeviationsDb: {
      "32Hz": 0.5,
      "63Hz": 1.0,
      "125Hz": 0.5,
      "250Hz": 0.0,
      "500Hz": 0.0,
      "1000Hz": 0.0,
      "2000Hz": 0.0,
      "3000Hz": -0.5,
      "6000Hz": -0.5,
      "10000Hz": -1.0,
    },
    notableFeatures: [
      "Already close to target; broad gentle shelves and low-Q tonal tilts work better than narrow surgical cuts.",
      "Adaptive EQ changes slightly with volume, so avoid extreme narrow boosts.",
    ],
  },
  "B&W Px8": {
    profile: "B&W Px8",
    source: "Built-in reference acoustic profile (closed-back wireless over-ear)",
    target: "Neutral over-ear reference",
    summary: "Warm, V-leaning consumer tuning with prominent 60–220 Hz bass/mid-bass boost, recessed 2–4 kHz presence, and elevated 8–10 kHz sparkle.",
    bandDeviationsDb: {
      "32Hz": 2.5,
      "63Hz": 4.0,
      "125Hz": 4.0,
      "250Hz": 2.5,
      "500Hz": 0.0,
      "1000Hz": 0.0,
      "2000Hz": -2.0,
      "3000Hz": -3.0,
      "4000Hz": -2.0,
      "6000Hz": 0.0,
      "9000Hz": 2.5,
      "14000Hz": 0.5,
    },
    notableFeatures: [
      "Cutting 100–220 Hz by 2–4 dB removes upper-bass bloom and tightens punch.",
      "Boosting 2.5–3.5 kHz restores vocal presence and bite.",
      "Gentle damping around 8–10 kHz reduces metallic treble sheen.",
    ],
  },
};

export function headphoneSignatureFor(
  profile: string,
  custom?: Record<string, HeadphoneSignature>,
): HeadphoneSignature | null {
  if (custom && Object.hasOwn(custom, profile)) return custom[profile];
  return Object.hasOwn(builtInSignatures, profile) ? builtInSignatures[profile] : null;
}

const summaryBands = [32, 63, 125, 250, 500, 1000, 2000, 3000, 4000, 6000, 8000, 12000, 16000];

/**
 * Parse a Squiglink / AutoEQ / REW frequency-response text or CSV file into a compact HeadphoneSignature.
 * Values are normalized so 1 kHz = 0 dB.
 */
export function parseFrequencyResponse(text: string, profile: string, source = "Imported FR measurement"): HeadphoneSignature {
  const points: [number, number][] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#") || line.startsWith("*") || line.startsWith(";")) continue;
    const parts = line.split(/[\s,;]+/);
    if (parts.length < 2) continue;
    const frequency = Number(parts[0]);
    const db = Number(parts[1]);
    if (!Number.isFinite(frequency) || !Number.isFinite(db) || frequency < 10 || frequency > 30_000) continue;
    points.push([frequency, db]);
  }
  if (points.length < 10) {
    throw new Error("Measurement file must contain at least 10 frequency/dB rows (e.g., Squiglink or AutoEQ .txt/.csv).");
  }
  points.sort((a, b) => a[0] - b[0]);

  const sampleAt = (targetHz: number) => {
    if (targetHz <= points[0][0]) return points[0][1];
    if (targetHz >= points[points.length - 1][0]) return points[points.length - 1][1];
    let low = 0, high = points.length - 1;
    while (high - low > 1) {
      const mid = (low + high) >> 1;
      if (points[mid][0] <= targetHz) low = mid;
      else high = mid;
    }
    const [f1, d1] = points[low], [f2, d2] = points[high];
    const ratio = (Math.log(targetHz) - Math.log(f1)) / Math.max(1e-9, Math.log(f2) - Math.log(f1));
    return d1 + ratio * (d2 - d1);
  };

  const bandAverage = (hz: number) => {
    const samples = [hz / 1.12, hz, hz * 1.12].map(sampleAt);
    return samples.reduce((a, b) => a + b, 0) / samples.length;
  };
  const ref1k = bandAverage(1000);
  const bandDeviationsDb: Record<string, number> = {};
  const round1 = (value: number) => Math.round(value * 10) / 10;
  for (const hz of summaryBands) {
    bandDeviationsDb[hz + "Hz"] = round1(bandAverage(hz) - ref1k);
  }

  // Identify strongest relative peaks and dips between 40 Hz and 14 kHz.
  const features: { hz: number; db: number }[] = [];
  const entries = Object.entries(bandDeviationsDb).map(([label, db]) => ({ hz: parseInt(label, 10), db }));
  for (const entry of entries) {
    if (entry.hz >= 32 && entry.hz <= 14000 && Math.abs(entry.db) >= 2.0) features.push(entry);
  }
  features.sort((a, b) => Math.abs(b.db) - Math.abs(a.db));
  const notableFeatures = features.slice(0, 5).map(item =>
    `${item.hz} Hz is ${item.db > 0 ? "+" : ""}${item.db} dB relative to 1 kHz (raw FR, not target-compensated).`,
  );

  return {
    profile,
    source,
    target: "Normalized to 1 kHz = 0 dB (raw measured response)",
    summary: `Imported ${points.length}-point measured frequency response normalized to 1 kHz.`,
    bandDeviationsDb,
    notableFeatures,
  };
}
