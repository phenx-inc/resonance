import { randomUUID } from "node:crypto";
import { decodeFilters, decodePreset, decodeSpace, number, object, shortText, type Filter, type Preset, type Space } from "./eq.js";

export interface FeedbackPrompt {
  id: string;
  song: { title: string; artist: string } | null;
}

export interface LikedTuning extends FeedbackPrompt {
  likedAt: string;
  reference: string;
  preset: Preset;
  sampleRate: number;
  effectivePreamp: number;
}

export interface RejectedTuning {
  id: string;
  song: { title: string; artist: string } | null;
  rejectedAt: string;
  profile: string;
  reference: string;
  filters: Filter[];
  space?: Space;
}

type SignalCount = { blocks?: number; signalBlocks?: number };

export class PreviewListening {
  private current?: {
    id: string;
    key: string;
    audibleMs: number;
    answered: boolean;
    last?: { blocks: number; signalBlocks: number; now: number };
  };

  observe(key: string | undefined, signal: SignalCount | null, now: number) {
    if (!key) {
      this.current = undefined;
      return;
    }
    if (this.current?.key !== key) this.current = { id: randomUUID(), key, audibleMs: 0, answered: false };
    const current = this.current;
    if (current.answered || current.audibleMs >= 90_000) return;
    const previous = current.last;
    const { blocks, signalBlocks } = signal ?? {};
    current.last = blocks === undefined || signalBlocks === undefined ? undefined : { blocks, signalBlocks, now };
    if (!previous || !current.last) return;
    const elapsed = now - previous.now;
    const delivered = current.last.blocks - previous.blocks;
    const audible = current.last.signalBlocks - previous.signalBlocks;
    // Ignore sleep, stale polling intervals, and a restarted audio helper's counters.
    if (elapsed > 0 && elapsed <= 2_500 && delivered > 0 && audible >= 0) {
      current.audibleMs += elapsed * Math.min(1, audible / delivered);
    }
  }

  pause() {
    if (this.current) this.current.last = undefined;
  }

  ready(key: string) {
    const current = this.current;
    return current?.key === key && current.audibleMs >= 90_000 && !current.answered ? current.id : undefined;
  }

  finish(id: string) {
    if (this.current?.id === id) this.current.answered = true;
  }
}

export function decodeLikedTuning(input: unknown): LikedTuning {
  const data = object(input);
  const sampleRate = number(data.sampleRate, 32_000, 384_000, "Sample rate");
  const likedAt = shortText(data.likedAt, "Feedback date", 40);
  if (!Number.isFinite(Date.parse(likedAt))) throw new Error("Invalid feedback date.");
  const track = data.song === null ? null : object(data.song);
  const artist = track?.artist;
  if (track && (typeof artist !== "string" || artist.length > 512)) throw new Error("Invalid track artist.");
  return {
    id: shortText(data.id, "Feedback identifier"),
    song: track ? { title: shortText(track.title, "Track title", 512), artist: artist as string } : null,
    likedAt, reference: shortText(data.reference, "Reference preset"),
    preset: decodePreset(data.preset, sampleRate), sampleRate,
    effectivePreamp: number(data.effectivePreamp, -200, 0, "Effective preamp"),
  };
}

export function decodeRejectedTuning(input: unknown): RejectedTuning {
  const data = object(input);
  const rejectedAt = shortText(data.rejectedAt, "Feedback date", 40);
  if (!Number.isFinite(Date.parse(rejectedAt))) throw new Error("Invalid feedback date.");
  const track = data.song === null ? null : object(data.song);
  const artist = track?.artist;
  if (track && (typeof artist !== "string" || artist.length > 512)) throw new Error("Invalid track artist.");
  return {
    id: shortText(data.id, "Feedback identifier"),
    song: track ? { title: shortText(track.title, "Track title", 512), artist: artist as string } : null,
    rejectedAt,
    profile: shortText(data.profile, "Headphone profile"),
    reference: shortText(data.reference, "Reference preset"),
    filters: decodeFilters(data.filters, 48_000),
    ...(data.space === undefined ? {} : { space: decodeSpace(data.space) }),
  };
}
