export const filterTypes = ["peak", "low_shelf", "high_shelf"] as const;
export const channelTypes = ["both", "left", "right"] as const;

export interface Filter {
  type: typeof filterTypes[number];
  frequency_hz: number;
  gain_db: number;
  q: number;
  enabled: boolean;
  channels: typeof channelTypes[number];
}

export interface Preset {
  id: string;
  version: number;
  name: string;
  profile: string;
  preamp_db: number;
  filters: Filter[];
}

interface Section {
  b0: number;
  b1: number;
  b2: number;
  a1: number;
  a2: number;
  channels: number;
}

export interface Program {
  sections: Section[];
  gain: number;
  sampleRate: number;
}

export const profiles = ["General", "Edition XS", "Status Pro X", "AirPods Pro 3", "B&W Px8"];

export function filter(type: Filter["type"], frequency_hz: number, gain_db: number, q: number): Filter {
  return { type, frequency_hz, gain_db, q, channels: "both", enabled: true };
}

export function flat(profile: string): Preset {
  const general = profile === "General";
  return {
    id: general ? "flat" : "flat-" + profile.toLowerCase().replace(/[^a-z0-9]+/g, "-"),
    version: 1, name: general ? "Flat" : profile + " · Flat", profile, preamp_db: 0, filters: [],
  };
}

export const references: Preset[] = [
  {
    id: "edition-xs-v2", version: 2, name: "Edition XS · Cinematic Reference V2", profile: "Edition XS", preamp_db: -5,
    filters: [
      filter("low_shelf", 60, 3, .71), filter("peak", 180, -1, 1.1),
      filter("peak", 500, .5, 1.1), filter("peak", 1850, 2, 1.2),
      filter("peak", 2960, -2.5, 2.1), filter("peak", 6500, -2.5, 3),
      filter("high_shelf", 9000, -2, .71),
    ],
  },
  {
    id: "edition-xs-v1", version: 1, name: "Edition XS · Cinematic Reference V1", profile: "Edition XS", preamp_db: -5,
    filters: [
      filter("low_shelf", 60, 4, .71), filter("peak", 180, -1, 1.1),
      filter("peak", 500, .5, 1.1), filter("peak", 1850, 3.5, 1.2),
      filter("peak", 2960, -2.5, 2.1), filter("peak", 6500, -1.5, 3),
      filter("high_shelf", 9000, -1, .71),
    ],
  },
  {
    id: "pro-x-mac", version: 1, name: "Status Pro X · Cinematic Reference",
    profile: "Status Pro X", preamp_db: -4,
    filters: [
      filter("low_shelf", 30, 2.5, .71), filter("peak", 73, 1.5, 1.1),
      filter("peak", 176, -1, 1.1), filter("peak", 423, .5, 1.1),
      filter("peak", 1000, 1.5, 1.1), filter("peak", 2400, 2, 1.1),
      filter("peak", 5800, -.5, 1.1),
    ],
  },
];

export function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a JSON object.");
  }
  return value as Record<string, unknown>;
}

export function onlyKeys(value: Record<string, unknown>, allowed: readonly string[]): void {
  if (Object.keys(value).some(key => !allowed.includes(key))) throw new Error("Unexpected JSON field.");
}

export function number(value: unknown, min: number, max: number, label: string): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < min || value > max) {
    throw new Error(label + " must be between " + min + " and " + max + ".");
  }
  return value;
}

export function shortText(value: unknown, label: string, limit = 100): string {
  if (typeof value !== "string" || !value.trim() || value.length > limit) {
    throw new Error(label + " must be 1–" + limit + " characters.");
  }
  return value.trim();
}

export function decodeFilters(input: unknown, sampleRate: number, delta = false, maxCount = 24): Filter[] {
  if (!Array.isArray(input) || input.length > maxCount) throw new Error("Too many EQ bands.");
  return input.map((raw, index) => {
    const band = object(raw);
    onlyKeys(band, ["type", "frequency_hz", "gain_db", "q", "enabled", "channels"]);
    if (!filterTypes.includes(band.type as Filter["type"]) ||
        !channelTypes.includes(band.channels as Filter["channels"]) ||
        typeof band.enabled !== "boolean") throw new Error("Invalid filter type, channel, or enabled state.");
    const label = "Band " + (index + 1) + " ";
    return {
      type: band.type as Filter["type"],
      frequency_hz: number(band.frequency_hz, 20, Math.min(20_000, sampleRate * .45), label + "frequency"),
      gain_db: number(band.gain_db, delta ? -1 : -18, delta ? 1 : 6, label + "gain"),
      q: number(band.q, .3, 6, label + "Q"),
      enabled: band.enabled,
      channels: band.channels as Filter["channels"],
    };
  });
}

export function decodePreset(input: unknown, sampleRate: number): Preset {
  const data = object(input);
  onlyKeys(data, ["id", "version", "name", "profile", "preamp_db", "filters"]);
  const version = number(data.version, 1, Number.MAX_SAFE_INTEGER, "Preset version");
  if (!Number.isInteger(version)) throw new Error("Preset version must be a whole number.");
  return {
    id: shortText(data.id, "Preset identifier"),
    version,
    name: shortText(data.name, "Preset name"),
    profile: shortText(data.profile, "Headphone profile"),
    preamp_db: number(data.preamp_db, -36, 0, "Preamp"),
    filters: decodeFilters(data.filters, sampleRate),
  };
}

// Robert Bristow-Johnson biquads, normalized to a0 = 1.
function section(band: Filter, sampleRate: number): Section {
  const amplitude = Math.pow(10, band.gain_db / 40);
  const omega = 2 * Math.PI * band.frequency_hz / sampleRate;
  const cosine = Math.cos(omega);
  const alpha = Math.sin(omega) / (2 * band.q);
  const plus = amplitude + 1;
  const minus = amplitude - 1;
  const root = 2 * Math.sqrt(amplitude) * alpha;
  let b0: number, b1: number, b2: number, a0: number, a1: number, a2: number;

  switch (band.type) {
    case "peak":
      b0 = 1 + alpha * amplitude;
      b1 = -2 * cosine;
      b2 = 1 - alpha * amplitude;
      a0 = 1 + alpha / amplitude;
      a1 = b1;
      a2 = 1 - alpha / amplitude;
      break;
    case "low_shelf":
      b0 = amplitude * (plus - minus * cosine + root);
      b1 = 2 * amplitude * (minus - plus * cosine);
      b2 = amplitude * (plus - minus * cosine - root);
      a0 = plus + minus * cosine + root;
      a1 = -2 * (minus + plus * cosine);
      a2 = plus + minus * cosine - root;
      break;
    case "high_shelf":
      b0 = amplitude * (plus + minus * cosine + root);
      b1 = -2 * amplitude * (minus + plus * cosine);
      b2 = amplitude * (plus + minus * cosine - root);
      a0 = plus - minus * cosine + root;
      a1 = 2 * (minus - plus * cosine);
      a2 = plus - minus * cosine - root;
      break;
  }
  const result = {
    b0: b0 / a0, b1: b1 / a0, b2: b2 / a0, a1: a1 / a0, a2: a2 / a0,
    channels: band.channels === "both" ? 3 : band.channels === "left" ? 1 : 2,
  };
  if (!Object.values(result).every(Number.isFinite) || Math.abs(result.a2) >= 1 ||
      1 + result.a1 + result.a2 <= 0 || 1 - result.a1 + result.a2 <= 0) {
    throw new Error("Unstable EQ filter.");
  }
  return result;
}

function responseAt(sections: Section[], frequency: number, rate: number): [number, number] {
  const phase = 2 * Math.PI * frequency / rate;
  const cx = Math.cos(phase), sx = Math.sin(phase);
  const cy = Math.cos(2 * phase), sy = Math.sin(2 * phase);
  let left = 0, right = 0;
  for (const s of sections) {
    const numerator = (s.b0 + s.b1 * cx + s.b2 * cy) ** 2 + (s.b1 * sx + s.b2 * sy) ** 2;
    const denominator = (1 + s.a1 * cx + s.a2 * cy) ** 2 + (s.a1 * sx + s.a2 * sy) ** 2;
    const db = 10 * Math.log10(numerator / denominator);
    if (s.channels & 1) left += db;
    if (s.channels & 2) right += db;
  }
  return [left, right];
}

function bounds(sections: Section[], sampleRate: number): [number, number] {
  let low = 0, high = 0;
  const steps = 4096;
  for (let i = 0; i <= steps; i++) {
    const frequency = i === 0 ? 0 : 10 * (sampleRate / 20) ** (i / steps);
    const [left, right] = responseAt(sections, frequency, sampleRate);
    low = Math.min(low, left, right);
    high = Math.max(high, left, right);
  }
  if (!Number.isFinite(low) || !Number.isFinite(high)) throw new Error("Invalid EQ response.");
  return [low, high];
}

export function compile(preset: Preset, sampleRate: number, bypass = false, deltas: Filter[] = []) {
  number(sampleRate, 32_000, 384_000, "Sample rate");
  decodePreset(preset, sampleRate);
  const active = (filters: Filter[]) => filters.filter(band => band.enabled && band.gain_db !== 0)
    .map(band => section(band, sampleRate));
  const deltaSections = active(decodeFilters(deltas, sampleRate, true, 6));
  const [lowDelta, highDelta] = bounds(deltaSections, sampleRate);
  if (lowDelta < -2 || highDelta > 2) throw new Error("Combined proposal exceeds the ±2 dB response limit.");

  const sections = bypass ? [] : [...active(preset.filters), ...deltaSections];
  if (sections.length > 24) throw new Error("Combined EQ exceeds 24 active bands.");
  const [, maximum] = bounds(sections, sampleRate);
  const preamp = bypass ? 0 : Math.min(preset.preamp_db, -maximum - 1);
  const program: Program = { sections, sampleRate, gain: Math.pow(10, preamp / 20) };
  return { program, preamp, headroom: -preamp - maximum };
}

export function filterResponse(program: Program, frequency: number): [number, number] {
  return responseAt(program.sections, frequency, program.sampleRate);
}

export function response(program: Program, frequency: number): [number, number] {
  const [left, right] = filterResponse(program, frequency);
  const preamp = 20 * Math.log10(program.gain);
  return [left + preamp, right + preamp];
}
