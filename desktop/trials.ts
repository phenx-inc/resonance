import { randomInt, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { auditionRate, auditionSeconds, maxFileSeconds } from "./audition-dsp.js";
import { compile, number, object, onlyKeys, type Filter, type Preset, type Program } from "./eq.js";
import { writePrivateJSON } from "./private-json.js";

export interface TrialSetup {
  id: string;
  arms: [Program, Program];
}

export interface TrialInput {
  fileKey: string;
  offsetFrames: number;
  frames: number;
  includeShams: boolean;
}

export interface TrialVote {
  id: string;
  choice: "A" | "B" | "neither";
  comfort: "A" | "B" | "same" | "unsure";
  attenuationDb: [number, number];
  listenedSeconds: [number, number];
  playbackDb: number;
}

type Condition = "reference" | "candidate";

interface PendingTrial {
  id: string;
  startedAt: string;
  fileKey: string;
  offsetFrames: number;
  frames: number;
  sampleRate: number;
  order: [Condition, Condition];
  sham: boolean;
  reference: Preset;
  working: Preset;
  delta: Filter[];
}

interface Result extends PendingTrial {
  finishedAt: string;
  choice: TrialVote["choice"];
  comfort: TrialVote["comfort"];
  preferredCondition: Condition | "neither";
  attenuationDb: [number, number];
  listenedSeconds: [number, number];
  playbackDb: number;
}

function integer(value: unknown, min: number, max: number, label: string) {
  const rounded = number(value, min, max, label);
  if (!Number.isInteger(rounded)) throw new Error(label + " must be a whole number.");
  return rounded;
}

export class TrialBook {
  private pending: PendingTrial | null = null;

  constructor(private file: string) {}

  get active() { return this.pending !== null; }

  prepare(input: unknown, reference: Preset, working: Preset, delta: Filter[]): TrialSetup {
    if (this.pending) throw new Error("Finish or cancel the current trial first.");
    const clip = object(input);
    onlyKeys(clip, ["fileKey", "offsetFrames", "frames", "includeShams"]);
    if (typeof clip.fileKey !== "string" || !/^[a-f0-9]{64}$/.test(clip.fileKey) ||
        typeof clip.includeShams !== "boolean") throw new Error("Invalid listening clip.");
    const offsetFrames = integer(clip.offsetFrames, 0, maxFileSeconds * auditionRate, "Clip start");
    const frames = integer(clip.frames, 1, auditionSeconds * auditionRate, "Clip length");
    if (offsetFrames + frames > maxFileSeconds * auditionRate) throw new Error("Clip exceeds the file duration limit.");
    const baseline = compile(reference, auditionRate).program;
    const candidate = compile(working, auditionRate, false, delta).program;
    // Level matching removes preamp-only differences, so these would be ordinary trials with no contrast.
    if (JSON.stringify(baseline.sections) === JSON.stringify(candidate.sections) &&
        JSON.stringify(baseline.space) === JSON.stringify(candidate.space)) {
      throw new Error("Edit an EQ band, change Space, or apply an AI preview to create a comparison.");
    }
    const sham = clip.includeShams && randomInt(5) === 0;
    const order: PendingTrial["order"] = sham ? ["reference", "reference"] :
      randomInt(2) === 0 ? ["reference", "candidate"] : ["candidate", "reference"];
    const programs = { reference: baseline, candidate };
    const id = randomUUID();
    this.pending = {
      id, order, sham, offsetFrames, frames, fileKey: clip.fileKey, sampleRate: auditionRate,
      startedAt: new Date().toISOString(),
      reference: structuredClone(reference), working: structuredClone(working), delta: structuredClone(delta),
    };
    return { id, arms: [programs[order[0]], programs[order[1]]] };
  }

  cancel(id?: unknown) {
    if (id === undefined || this.pending?.id === id) this.pending = null;
  }

  async results(): Promise<{ schema: 1; trials: Result[] }> {
    try {
      const data = object(JSON.parse(await readFile(this.file, "utf8")));
      if (data.schema !== 1 || !Array.isArray(data.trials) ||
          data.trials.some(trial => typeof object(trial).id !== "string")) {
        throw new Error("Unsupported listening results format.");
      }
      return { schema: 1, trials: data.trials as Result[] };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { schema: 1, trials: [] };
    }
  }

  async record(input: unknown) {
    const vote = object(input);
    onlyKeys(vote, ["id", "choice", "comfort", "attenuationDb", "listenedSeconds", "playbackDb"]);
    if (typeof vote.id !== "string" ||
        (vote.choice !== "A" && vote.choice !== "B" && vote.choice !== "neither") ||
        (vote.comfort !== "A" && vote.comfort !== "B" && vote.comfort !== "same" && vote.comfort !== "unsure") ||
        !Array.isArray(vote.attenuationDb) || vote.attenuationDb.length !== 2 ||
        !Array.isArray(vote.listenedSeconds) || vote.listenedSeconds.length !== 2) {
      throw new Error("Choose a preference and optional comfort rating.");
    }
    const attenuationDb: [number, number] = [
      number(vote.attenuationDb[0], -100, 0, "A level adjustment"),
      number(vote.attenuationDb[1], -100, 0, "B level adjustment"),
    ];
    const listenedSeconds: [number, number] = [
      number(vote.listenedSeconds[0], 0, Number.MAX_SAFE_INTEGER, "A listening time"),
      number(vote.listenedSeconds[1], 0, Number.MAX_SAFE_INTEGER, "B listening time"),
    ];
    if (listenedSeconds.some(seconds => seconds === 0)) throw new Error("Play both samples before saving.");
    const playbackDb = number(vote.playbackDb, -36, 0, "Playback level");
    const log = await this.results();
    if (log.trials.some(trial => trial.id === vote.id)) return;
    const pending = this.pending;
    if (!pending || pending.id !== vote.id) throw new Error("This listening trial has ended.");

    const preferredCondition = vote.choice === "neither" ? "neither" : pending.order[vote.choice === "A" ? 0 : 1];
    log.trials.push({
      ...pending, choice: vote.choice, comfort: vote.comfort, attenuationDb, listenedSeconds, playbackDb,
      preferredCondition, finishedAt: new Date().toISOString(),
    });
    await writePrivateJSON(this.file, log);
    this.pending = null;
  }
}
