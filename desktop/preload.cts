import { contextBridge, ipcRenderer } from "electron";
import type { Snapshot } from "./controller.js";
import type { TrialInput, TrialVote } from "./trials.js";
import type { SignalFrame } from "./signal-data.js";
import type { SpotifyPlayback } from "./spotify.js";
import type { DynamicEQState } from "./dynamic-eq.js";

contextBridge.exposeInMainWorld("resonance", {
  snapshot: () => ipcRenderer.invoke("resonance:snapshot"),
  action: (name: string, value?: unknown) => ipcRenderer.invoke("resonance:action", name, value),
  spotify: () => ipcRenderer.invoke("resonance:spotify"),
  dynamic: {
    invoke: (name: string, value?: unknown) => ipcRenderer.invoke("resonance:dynamic", name, value),
    subscribe: (callback: (state: DynamicEQState) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, state: DynamicEQState) => callback(state);
      ipcRenderer.on("resonance:dynamic-update", listener);
      return () => ipcRenderer.removeListener("resonance:dynamic-update", listener);
    },
  },
  chat: {
    invoke: (name: string, value?: unknown) => ipcRenderer.invoke("resonance:chat", name, value),
    progress: (callback: (message: string) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, message: string) => callback(message);
      ipcRenderer.on("resonance:chat-progress", listener);
      return () => ipcRenderer.removeListener("resonance:chat-progress", listener);
    },
  },
  audition: {
    start: (input: TrialInput) => ipcRenderer.invoke("resonance:audition", "start", input),
    record: (input: TrialVote) => ipcRenderer.invoke("resonance:audition", "record", input),
    cancel: (id: string) => ipcRenderer.invoke("resonance:audition", "cancel", id),
    exportResults: () => ipcRenderer.invoke("resonance:audition", "export"),
  },
  subscribe: (callback: (snapshot: Snapshot) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, snapshot: Snapshot) => callback(snapshot);
    ipcRenderer.on("resonance:update", listener);
    return () => ipcRenderer.removeListener("resonance:update", listener);
  },
  subscribeSignal: (callback: (frame: SignalFrame) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, frame: SignalFrame) => callback(frame);
    ipcRenderer.on("resonance:signal", listener);
    return () => ipcRenderer.removeListener("resonance:signal", listener);
  },
  subscribeSpotify: (callback: (state: { playback: SpotifyPlayback; icon: string | null }) => void) => {
    const listener = (_event: Electron.IpcRendererEvent, state: { playback: SpotifyPlayback; icon: string | null }) => callback(state);
    ipcRenderer.on("resonance:spotify-update", listener);
    return () => ipcRenderer.removeListener("resonance:spotify-update", listener);
  },
});
