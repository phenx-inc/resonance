import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { accessSync, constants, statSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { Program } from "./eq.js";
import { analysisFrames, createSignalAnalyzer, type SignalFrame } from "./signal-data.js";

export interface Output {
  uid: string;
  name: string;
  sampleRate: number;
  channels: number;
}

export interface AudioInventory {
  devices: Output[];
  defaultUID: string | null;
  diagnostic: string;
}

export interface AudioStatus {
  mode: "off" | "probe" | "ready" | "active";
  clippedFrames?: number;
  blocks?: number;
  signalBlocks?: number;
}

export class AudioCheckInterrupted extends Error {}

export class AudioBackend {
  private readonly executable?: string;
  private child?: ChildProcessWithoutNullStreams;
  private closing = Promise.resolve();
  private sequence = 0;
  private analyze = createSignalAnalyzer();
  private pending = new Map<number, {
    command: string;
    resolve: (result: unknown) => void;
    reject: (error: Error) => void;
    timer: NodeJS.Timeout;
  }>();

  constructor(resources: string, desktop: string) {
    if (process.platform !== "darwin") return;
    const candidates = [
      join(resources, "Resonance Audio.app", "Contents", "MacOS", "ResonanceAudio"),
      join(desktop, "..", "ResonanceAudio"),
    ];
    this.executable = candidates.find(path => {
      try {
        accessSync(path, constants.X_OK);
        return statSync(path).isFile();
      } catch {
        return false;
      }
    });
  }

  get available() { return this.executable !== undefined; }

  private connect(executable: string) {
    if (this.child) return this.child;
    const child = spawn(executable, [], { stdio: "pipe" });
    this.child = child;
    const lines = createInterface({ input: child.stdout });
    lines.on("line", line => {
      if (this.child !== child) return;
      try {
        const { id, error, result } = JSON.parse(line);
        const request = this.pending.get(id);
        if (!request) return;
        clearTimeout(request.timer);
        this.pending.delete(id);
        if (typeof error === "string") request.reject(new Error(error));
        else request.resolve(result);
      } catch {
        this.disconnect(new Error("Invalid audio helper response."));
      }
    });
    child.on("error", error => { if (this.child === child) this.disconnect(error); });
    child.stdin.on("error", error => { if (this.child === child) this.disconnect(error); });
    child.once("exit", () => {
      if (this.child === child) this.disconnect(new Error("The audio helper stopped."));
    });
    child.stderr.on("data", data => process.stderr.write(data));
    return child;
  }

  private disconnect(error: Error) {
    const child = this.child;
    this.child = undefined;
    if (child) {
      this.closing = new Promise<void>(resolve => {
        // A hung helper must release its process tap even if it cannot read EOF.
        const timeout = setTimeout(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
        }, 1_000);
        timeout.unref();
        child.once("close", () => { clearTimeout(timeout); resolve(); });
        child.stdin.end();
      });
    }
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    return this.closing;
  }

  close() {
    return this.disconnect(new Error("The system audio helper is closing."));
  }

  interruptProbe() {
    if (![...this.pending.values()].some(request => request.command === "probe")) return false;
    this.disconnect(new AudioCheckInterrupted("The audio check was interrupted."));
    return true;
  }

  async readSignal(): Promise<SignalFrame | null> {
    if (!this.child || this.pending.size !== 0) return null;
    const value = await this.request<{ samples: string | null; sampleRate: number }>("analysis");
    if (!value.samples || !(value.sampleRate >= 32_000 && value.sampleRate <= 384_000)) return null;
    const bytes = Buffer.from(value.samples, "base64");
    if (bytes.length !== analysisFrames * 2 * Float32Array.BYTES_PER_ELEMENT) return null;
    const samples = new Float32Array(bytes.buffer, bytes.byteOffset, analysisFrames * 2);
    return this.analyze(samples, value.sampleRate);
  }

  async request<T>(command: string, uid?: string | null, program?: Program): Promise<T> {
    if (!this.executable) throw new Error("No executable macOS audio helper was found.");
    await this.closing;
    const child = this.connect(this.executable);
    const id = ++this.sequence;
    return new Promise<T>((resolve, reject) => {
      const timeout = command === "analysis" ? 350 : command === "probe" ? 120_000 : command === "start" ? 10_000 : 5_000;
      const timer = setTimeout(() => {
        if (command === "analysis") {
          this.pending.delete(id);
          reject(new Error("Signal sample timed out."));
        } else {
          this.disconnect(new Error("The audio helper timed out."));
        }
      }, timeout);
      this.pending.set(id, { command, resolve: result => resolve(result as T), reject, timer });
      child.stdin.write(JSON.stringify({ id, command, uid, program }) + "\n");
    });
  }
}
