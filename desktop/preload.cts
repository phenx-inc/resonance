import { contextBridge, ipcRenderer } from "electron";
import type { Snapshot } from "./controller.js";
import type { TrialInput, TrialVote } from "./trials.js";
import type { SignalFrame } from "./signal-data.js";

contextBridge.exposeInMainWorld("resonance", {
  snapshot: () => ipcRenderer.invoke("resonance:snapshot"),
  action: (name: string, value?: unknown) => ipcRenderer.invoke("resonance:action", name, value),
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
});
