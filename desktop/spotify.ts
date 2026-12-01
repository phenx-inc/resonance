import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { object } from "./eq.js";

export type SpotifyPlayback =
  | { state: "off" | "checking" | "closed" | "paused" | "unavailable" | "denied" | "error" }
  | { state: "playing"; title: string; artist: string; album: string; url: string };

const readAppleEvent = promisify(execFile);
const transportCommands = ["previous", "toggle", "next"] as const;
type TransportCommand = typeof transportCommands[number];
type SpotifyCommand = TransportCommand | { track: string };
const readCurrentTrack = [
  'ObjC.import("AppKit");',
  'const clients = $.NSRunningApplication.runningApplicationsWithBundleIdentifier($("com.spotify.client"));',
  'function run(argv) {',
  '  if (Number(clients.count) === 0) return JSON.stringify({ state: "closed" });',
  '  const spotify = Application("com.spotify.client");',
  '  if (argv[0] === "previous") spotify.previousTrack();',
  '  if (argv[0] === "toggle") spotify.playpause();',
  '  if (argv[0] === "next") spotify.nextTrack();',
  '  if (argv[0] === "play") spotify.playTrack(argv[1]);',
  '  if (spotify.playerState() !== "playing") return JSON.stringify({ state: "paused" });',
  '  const track = spotify.currentTrack;',
  '  return JSON.stringify({ state: "playing", uri: track.spotifyUrl(), title: track.name(),',
  '    artist: track.artist(), album: track.album() });',
  '}',
].join("\n");

export function decodeSpotifyPlayback(stdout: string): SpotifyPlayback {
  const data = object(JSON.parse(stdout));
  if (data.state === "closed" || data.state === "paused") return { state: data.state };
  if (data.state !== "playing") throw new Error("Unknown Spotify playback state.");
  const id = spotifyTrackID(data.uri);
  const clean = (value: unknown) => typeof value === "string" ? value.trim().slice(0, 512) : "";
  const title = clean(data.title);
  if (!id || !title) return { state: "unavailable" };
  return {
    state: "playing", title, artist: clean(data.artist), album: clean(data.album),
    url: "https://open.spotify.com/track/" + id,
  };
}

export function spotifyTrackID(value: unknown) {
  return typeof value === "string"
    ? /^(?:spotify:track:|https:\/\/open\.spotify\.com\/track\/)([A-Za-z0-9]{22})(?:\?[^#]*)?$/.exec(value.trim())?.[1]
    : undefined;
}

async function readSpotifyPlayback(signal: AbortSignal, command?: SpotifyCommand) {
  try {
    const args = ["-l", "JavaScript", "-e", readCurrentTrack];
    if (typeof command === "string") args.push(command);
    if (typeof command === "object") args.push("play", "spotify:track:" + command.track);
    const result = await readAppleEvent("/usr/bin/osascript", args, {
      encoding: "utf8", timeout: 30_000, maxBuffer: 16_384, signal,
    });
    return decodeSpotifyPlayback(result.stdout);
  } catch (error) {
    const detail = String((error as Error & { stderr?: string }).stderr ?? "");
    return { state: /(?:^|\D)-1743(?:\D|$)/.test(detail) ? "denied" : "error" } as const;
  }
}

export class SpotifyMonitor {
  private enabled = false;
  private request?: AbortController;
  private playback: SpotifyPlayback = { state: "off" };

  constructor(private read = readSpotifyPlayback) {}

  get snapshot() { return this.playback; }

  setEnabled(enabled: boolean) {
    if (enabled === this.enabled) return;
    this.enabled = enabled;
    this.request?.abort();
    this.request = undefined;
    this.playback = { state: enabled ? "checking" : "off" };
  }

  async poll() {
    if (!this.enabled || this.request || this.playback.state === "denied") return;
    await this.refresh();
  }

  async transport(value: unknown) {
    const command = transportCommands.find(command => command === value);
    if (!command) throw new Error("Unknown Spotify playback control.");
    await this.control(command);
  }

  async playTrack(value: unknown, signal: AbortSignal) {
    const track = spotifyTrackID(value);
    if (!track) throw new Error("Use a verified Spotify track link or URI.");
    const playback = await this.control({ track }, signal);
    const url = "https://open.spotify.com/track/" + track;
    if (playback.state === "playing" && playback.url === url) return { url, status: "playing" };
    // Spotify may accept the command before exposing the new current track.
    await delay(400, undefined, { signal });
    await this.poll();
    signal.throwIfAborted();
    return { url, status: this.playback.state === "playing" && this.playback.url === url ? "playing" : "requested" };
  }

  private async control(command: SpotifyCommand, signal?: AbortSignal) {
    if (!this.enabled) throw new Error("Turn on Show Spotify to control playback.");
    signal?.throwIfAborted();
    this.request?.abort();
    const playback = await this.refresh(command, signal);
    if (playback?.state === "closed") throw new Error("Open Spotify to control playback.");
    if (playback?.state === "denied") throw new Error("Allow Resonance to control Spotify in macOS Automation settings.");
    if (playback?.state === "error") throw new Error("Spotify could not complete the playback command.");
    if (!playback) throw new Error("Spotify playback control was interrupted.");
    return playback;
  }

  private async refresh(command?: SpotifyCommand, signal?: AbortSignal) {
    const request = new AbortController();
    this.request = request;
    try {
      const responseSignal = signal ? AbortSignal.any([signal, request.signal]) : request.signal;
      const playback = await this.read(responseSignal, command);
      if (this.request === request && !responseSignal.aborted) return this.playback = playback;
    } catch {
      if (this.request === request) return this.playback = { state: "error" };
    } finally {
      if (this.request === request) this.request = undefined;
    }
  }
}
