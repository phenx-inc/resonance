export const filterTypes = ["peak", "low_shelf", "high_shelf"] as const;
export const channelTypes = ["both", "left", "right"] as const;
export const spaceRooms = {
  off: { label: "Off", amount: 0 },
  chamber: { label: "Chamber", amount: 22 },
  grand_hall: { label: "Grand Hall", amount: 28 },
} as const;

export interface Space {
  room: keyof typeof spaceRooms;
  amount: number;
}

export const spaceOff: Space = { room: "off", amount: 0 };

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
  space?: Space;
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
  space?: SpaceProgram;
  fadeMs?: number;
}

export interface SpaceProgram {
  wet: number;
  damping: number;
  diffusionLeft: number;
  diffusionRight: number;
  reflections: { frames: number; feedback: number }[];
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

export const minFilterGainDb = -18;
export const maxFilterGainDb = 12;

export function decodeFilters(input: unknown, sampleRate: number, _delta = false, maxCount = 24): Filter[] {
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
      gain_db: number(band.gain_db, minFilterGainDb, maxFilterGainDb, label + "gain"),
      q: number(band.q, .3, 6, label + "Q"),
      enabled: band.enabled,
      channels: band.channels as Filter["channels"],
    };
  });
}

export function decodePreset(input: unknown, sampleRate: number): Preset {
  const data = object(input);
  onlyKeys(data, ["id", "version", "name", "profile", "preamp_db", "filters", "space"]);
  const version = number(data.version, 1, Number.MAX_SAFE_INTEGER, "Preset version");
  if (!Number.isInteger(version)) throw new Error("Preset version must be a whole number.");
  return {
    id: shortText(data.id, "Preset identifier"),
    version,
    name: shortText(data.name, "Preset name"),
    profile: shortText(data.profile, "Headphone profile"),
    preamp_db: number(data.preamp_db, -36, 0, "Preamp"),
    filters: decodeFilters(data.filters, sampleRate),
    ...(data.space === undefined ? {} : { space: decodeSpace(data.space) }),
  };
}

export function decodeSpace(input: unknown): Space {
  const data = object(input);
  onlyKeys(data, ["room", "amount"]);
  if (typeof data.room !== "string" || !Object.hasOwn(spaceRooms, data.room)) throw new Error("Unknown room.");
  const amount = number(data.amount, 0, data.room === "off" ? 0 : 100, "Space amount");
  if (!Number.isInteger(amount)) throw new Error("Space amount must be a whole percent.");
  return { room: data.room as Space["room"], amount };
}

function compileSpace(space: Space | undefined, rate: number): SpaceProgram | undefined {
  if (!space || space.room === "off" || space.amount === 0) return;
  const hall = space.room === "grand_hall";
  const decay = hall ? 2.8 : .78;
  const frames = (milliseconds: number) => Math.round(milliseconds * rate / 1_000);
  return {
    wet: space.amount * .0055,
    damping: Math.exp(-2 * Math.PI * (hall ? 4_800 : 6_200) / rate),
    diffusionLeft: frames(hall ? 7.7 : 4.3),
    diffusionRight: frames(hall ? 11.3 : 6.7),
    reflections: (hall ? [29.8, 37.7, 43.3, 53.1] : [13.7, 19.3, 23.9, 29.7]).map(milliseconds => ({
      frames: frames(milliseconds), feedback: 10 ** (-3 * frames(milliseconds) / (rate * decay)),
    })),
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
  const deltaSections = active(decodeFilters(deltas, sampleRate, true));

  const activeSections = [...active(preset.filters), ...deltaSections];
  if (activeSections.length > 24) throw new Error("Combined EQ exceeds 24 active bands.");
  const sections = bypass ? [] : activeSections;
  const [, eqMaximum] = bounds(sections, sampleRate);
  const space = bypass ? undefined : compileSpace(preset.space, sampleRate);
  const maximum = eqMaximum + (space ? 20 * Math.log10(1 + space.wet) : 0);
  const preamp = bypass ? 0 : Math.min(preset.preamp_db, -maximum - 1);
  const program: Program = { sections, sampleRate, gain: Math.pow(10, preamp / 20), ...(space ? { space } : {}) };
  return { program, preamp, headroom: -preamp - maximum };
}

export type CompiledProgram = ReturnType<typeof compile>;

// ITU-R BS.1770 K-weighting biquads at 48 kHz for broadband perceptual loudness estimation.
const kWeightingSections: Section[] = [
  { b0: 1.53512485958697, b1: -2.69169618940638, b2: 1.19839281085285, a1: -1.69065929318241, a2: .73248077421585, channels: 3 },
  { b0: 1, b1: -2, b2: 1, a1: -1.99004745483398, a2: .99007225036621, channels: 3 },
];

function spacePowerFactor(space: SpaceProgram | undefined, frequency: number, sampleRate: number) {
  if (!space || space.wet <= 0) return 1;
  const omega = 2 * Math.PI * frequency / sampleRate;
  const d = space.damping;
  const dampPower = ((1 - d) ** 2) / Math.max(1e-12, 1 - 2 * d * Math.cos(omega) + d * d);
  let sum = 0;
  for (const reflection of space.reflections) {
    const loop = Math.min(.995, reflection.feedback * reflection.feedback * dampPower);
    sum += 1 / (1 - loop);
  }
  return 1 + .125 * space.wet * space.wet * sum;
}

/**
 * Estimate perceived K-weighted loudness gain (in dB) for a compiled program on a pink-noise spectrum.
 * Used to level-match live Working audio vs. AI preview comparisons without clipping.
 */
export function estimatedLoudnessDb(program: Program): number {
  const steps = 256;
  const upper = Math.min(20_000, program.sampleRate * .48);
  let weighted = 0, weightSum = 0;
  for (let i = 0; i <= steps; i++) {
    const frequency = 20 * (upper / 20) ** (i / steps);
    const [kDb] = responseAt(kWeightingSections, frequency, 48_000);
    const weight = 10 ** (kDb / 10);
    const [leftDb, rightDb] = responseAt(program.sections, frequency, program.sampleRate);
    const eqPower = .5 * (10 ** (leftDb / 10) + 10 ** (rightDb / 10));
    weighted += weight * eqPower * spacePowerFactor(program.space, frequency, program.sampleRate);
    weightSum += weight;
  }
  const preampDb = 20 * Math.log10(Math.max(1e-12, program.gain));
  return 10 * Math.log10(Math.max(1e-12, weighted / weightSum)) + preampDb;
}

export function attenuateProgram(compiled: CompiledProgram, deltaDb: number): CompiledProgram {
  if (!Number.isFinite(deltaDb) || deltaDb >= -1e-6) return compiled;
  const preamp = compiled.preamp + deltaDb;
  return {
    program: { ...compiled.program, gain: Math.pow(10, preamp / 20) },
    preamp,
    headroom: compiled.headroom - deltaDb,
  };
}

export const curveSummaryFrequencies = [32, 63, 125, 250, 500, 1000, 2000, 3000, 4000, 6000, 8000, 12000, 16000] as const;

export function curveSummary(program: Program): Record<string, number> {
  const result: Record<string, number> = {};
  const upper = program.sampleRate * .48;
  for (const hz of curveSummaryFrequencies) {
    if (hz > upper) continue;
    const [left, right] = filterResponse(program, hz);
    result[hz + "Hz"] = Math.round(((left + right) / 2) * 10) / 10;
  }
  return result;
}

export function filterResponse(program: Program, frequency: number): [number, number] {
  return responseAt(program.sections, frequency, program.sampleRate);
}

export function response(program: Program, frequency: number): [number, number] {
  const [left, right] = filterResponse(program, frequency);
  const preamp = 20 * Math.log10(program.gain);
  return [left + preamp, right + preamp];
}
