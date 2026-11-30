import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { AudioCheckInterrupted, type AudioBackend, type AudioInventory, type AudioStatus, type Output } from "./audio.js";
import {
  compile, decodeFilters, decodePreset, filterResponse, flat, object, onlyKeys, profiles, references, shortText,
  type Filter, type Preset,
} from "./eq.js";
import { writePrivateJSON } from "./private-json.js";
import { TrialBook } from "./trials.js";
import { spectrumFrequency } from "./signal-data.js";

interface Preferences {
  schema: 1;
  presets: Preset[];
  deviceProfiles: Record<string, string>;
  profilePresets: Record<string, string>;
}

interface Proposal {
  id: string;
  revision: string;
  rationale: string;
  filters: Filter[];
  requested: boolean;
}

export class Controller {
  private preferences: Preferences = {
    schema: 1, presets: [], deviceProfiles: {}, profilePresets: {},
  };
  private devices: Output[] = [];
  private defaultUID: string | null = null;
  private outputDiagnostic = "";
  private baseline = flat("General");
  private working = this.baseline;
  private preview: Proposal | null = null;
  private proposal: Proposal | null = null;
  private bypass = false;
  private revision = randomUUID();
  private route: AudioStatus = { mode: "off" };
  private eqRequested = true;
  private message = "";
  private agentAccess = false;
  private mcpAvailable = false;
  private previous: Preset | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private trials: TrialBook;

  constructor(readonly audio: AudioBackend, private file: string) {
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
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        throw new Error("Could not read saved settings. " + (error as Error).message, { cause: error });
      }
    }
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

  private bump() {
    this.preview = null;
    this.proposal = null;
    this.revision = randomUUID();
  }

  private program(preset = this.working, bypass = this.bypass, preview = this.preview) {
    return compile(preset, this.rate, bypass, preview?.filters);
  }

  snapshot() {
    const current = this.program();
    const reference = this.program(this.baseline, false, null);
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
      curve, preamp: current.preamp, headroom: current.headroom, bypass: this.bypass,
      proposal: this.proposal, preview: this.preview, agentAccess: this.agentAccess,
      mcpAvailable: this.mcpAvailable,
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

  private async send(program: ReturnType<Controller["program"]>, force = false) {
    if (this.route.mode !== "active") return;
    try {
      await this.audio.request("configure", this.device?.uid, program.program);
    } catch (error) {
      if (force) await this.stop();
      throw error;
    }
  }

  private async stop() {
    this.eqRequested = false;
    const wasRunning = this.route.mode !== "off";
    this.route = { mode: "off" };
    if (wasRunning && this.audio.available) {
      try { await this.audio.request("stop"); } catch { await this.audio.close(); }
    }
  }

  async prepareTrial(input: unknown) {
    const setup = this.trials.prepare(input, this.baseline, this.working, this.preview?.filters ?? []);
    // In-app playback would be processed twice if the system-wide EQ were still routing.
    await this.stop();
    this.message = "";
    return setup;
  }

  cancelTrial(id?: unknown) { this.trials.cancel(id); }
  recordTrial(input: unknown) { return this.trials.record(input); }
  trialResults() { return this.trials.results(); }

  interruptProbeForOutput(uid: unknown) {
    return typeof uid === "string" && uid !== this.defaultUID &&
      this.devices.some(device => device.uid === uid) && this.audio.interruptProbe();
  }

  async tick() {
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
        const next = this.program(preset, this.bypass, null);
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
        this.bump();
        break;
      }
      case "edit": {
        const preset = decodePreset(input, this.rate);
        if (preset.profile !== this.profile) throw new Error("The headphone profile changed.");
        const edited = { ...this.working, name: preset.name, preamp_db: preset.preamp_db, filters: preset.filters };
        await this.send(this.program(edited, this.bypass, null));
        this.previous = this.working;
        this.working = edited;
        this.bump();
        break;
      }
      case "savePreset": {
        const name = shortText(input, "Preset name");
        const existing = this.preferences.presets.find(preset => preset.id === this.working.id);
        const saved = {
          ...this.working, name, id: existing?.id ?? randomUUID(),
          version: existing ? existing.version + 1 : 1,
        };
        await this.send(this.program(saved, this.bypass, null));
        try {
          await this.store({
            ...this.preferences,
            presets: [...this.preferences.presets.filter(p => p.id !== saved.id), saved],
            profilePresets: { ...this.preferences.profilePresets, [this.profile]: saved.id },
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
        await this.send(this.program(preset, this.bypass, null));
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
      case "restore":
      case "undo": {
        const preset = name === "undo" ? this.previous : this.baseline;
        if (!preset) break;
        await this.send(this.program(preset, this.bypass, null), name === "restore");
        this.working = preset;
        this.previous = null;
        this.bump();
        break;
      }
      case "bypass": {
        if (typeof input !== "boolean") throw new Error("Invalid bypass state.");
        await this.send(this.program(this.working, input));
        this.bypass = input;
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
        const wasPreviewing = this.preview !== null;
        this.agentAccess = input;
        this.bump();
        if (!input && wasPreviewing) await this.send(this.program(), true);
        break;
      case "approve":
        if (!this.agentAccess || !this.proposal?.requested || this.proposal.id !== input ||
            this.proposal.revision !== this.revision) throw new Error("This proposal is no longer current.");
        await this.send(this.program(this.working, this.bypass, this.proposal));
        this.preview = this.proposal;
        this.proposal = null;
        break;
      case "dismiss":
        if (this.preview) {
          await this.send(this.program(this.working, this.bypass, null), true);
          this.preview = null;
        }
        this.proposal = null;
        break;
      default: throw new Error("Unknown action.");
    }
    return this.snapshot();
  }

  get monitoredOutput() { return this.route.mode === "active" ? this.device?.uid : undefined; }

  agent(name: string, input: unknown) {
    if (!this.agentAccess) throw new Error("Enable MCP access in Resonance.");
    const args = object(input);
    switch (name) {
      case "get_current_eq":
        onlyKeys(args, []);
        return {
          revision: this.revision, baseline: this.baseline, current: this.working,
          bypassed: this.bypass, activeDelta: this.preview?.filters ?? [],
          effectivePreamp: this.program().preamp, output: this.device ?? null, profile: this.profile,
        };
      case "propose_track_eq": {
        onlyKeys(args, ["expected_revision", "rationale", "filters"]);
        if (args.expected_revision !== this.revision) throw new Error("EQ context changed. Read the current EQ again.");
        const filters = decodeFilters(args.filters, this.rate, true, 6);
        const rationale = shortText(args.rationale, "Rationale", 500);
        if (!filters.some(band => band.enabled && band.gain_db !== 0)) throw new Error("Add an enabled tuning adjustment.");
        const proposal = { id: randomUUID(), revision: this.revision, filters, rationale, requested: false };
        const result = this.program(this.working, false, proposal);
        this.proposal = proposal;
        return { proposal_id: proposal.id, preamp_db: result.preamp, headroom_db: result.headroom };
      }
      case "apply_eq":
        onlyKeys(args, ["proposal_id", "expected_revision", "mode"]);
        if (args.mode !== "preview") throw new Error("Only preview is available for MCP proposals.");
        if (!this.proposal || args.proposal_id !== this.proposal.id || args.expected_revision !== this.revision) {
          throw new Error("Proposal or EQ revision is stale.");
        }
        this.proposal.requested = true;
        return { status: "awaiting_user_approval" };
      case "restore_reference":
        onlyKeys(args, ["expected_revision"]);
        if (args.expected_revision !== this.revision) throw new Error("EQ revision is stale.");
        return this.action("restore", null).then(state => ({ status: "restored", revision: state.revision }));
      default: throw new Error("Unknown MCP tool.");
    }
  }
}

export type Snapshot = ReturnType<Controller["snapshot"]>;
