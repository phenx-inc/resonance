import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, protocol, safeStorage, shell, Tray } from "electron";
import { open, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { basename, dirname, join } from "node:path";
import type { Server } from "node:net";
import { homedir } from "node:os";
import { existsSync } from "node:fs";
import { AudioBackend } from "./audio.js";
import { Controller } from "./controller.js";
import { endpoint, openControl } from "./control.js";
import { object, onlyKeys, shortText } from "./eq.js";
import { SpotifyMonitor } from "./spotify.js";
import { Chat } from "./chat.js";
import { webURL } from "./chat-provider.js";
import { DynamicEQManager, type DynamicEQState } from "./dynamic-eq.js";

const here = dirname(fileURLToPath(import.meta.url));
const staticDir = join(here, "..", "..", "desktop", "static");
const logoPath = join(staticDir, "resonance.png");
protocol.registerSchemesAsPrivileged([
  { scheme: "resonance", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
if (process.env.RESONANCE_PROFILE_DIR) app.setPath("userData", process.env.RESONANCE_PROFILE_DIR);
app.setName("Resonance");
const audio = new AudioBackend(process.resourcesPath, here);
const spotify = new SpotifyMonitor();
const controller = new Controller(audio, join(app.getPath("userData"), "presets.json"), spotify);
const chat = new Chat(join(app.getPath("userData"), "chat-settings.json"), {
  encrypt: async key => {
    if (!(await safeStorage.isAsyncEncryptionAvailable()) ||
        (process.platform === "linux" && ["basic_text", "unknown"].includes(safeStorage.getSelectedStorageBackend()))) {
      throw new Error("The system credential store is unavailable. Unlock it before saving an API key.");
    }
    try { return (await safeStorage.encryptStringAsync(key)).toString("base64"); }
    catch { throw new Error("Could not save the API key to the system credential store."); }
  },
  decrypt: async encrypted => (await safeStorage.decryptStringAsync(Buffer.from(encrypted, "base64"))).result,
}, {
  read: shareSong => controller.run(() => controller.chatAudio(shareSong)),
  preview: (input, stamp, shareSong, signal) => controller.run(async () => {
    signal.throwIfAborted();
    try { return await controller.chatPreview(input, stamp, shareSong); }
    finally { broadcast(); }
  }),
  ...(process.platform === "darwin" ? { play: async (track, signal) => {
    try { return await spotify.playTrack(track, signal); }
    finally { broadcastSpotify(); }
  } } : {}),
});
const socketPath = endpoint(app.getPath("userData"));
let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let server: Server | null = null;
let timer: NodeJS.Timeout | undefined;
let signalTimer: NodeJS.Timeout | undefined;
let spotifyTimer: NodeJS.Timeout | undefined;
let quitting = false;
let lastSnapshot = "";
let lastSpotify = "";
let lastDynamic = "";
let spotifyIcon: string | null = null;

function broadcastDynamic(state: DynamicEQState) {
  const json = JSON.stringify(state);
  if (json === lastDynamic) return;
  lastDynamic = json;
  if (window && !window.webContents.isCrashed()) {
    window.webContents.send("resonance:dynamic-update", state);
  }
}

const dynamicEq = new DynamicEQManager({
  canRun: () => {
    if (chat.isBusy()) return { ok: false, reason: "Paused while chat is replying", audible: true };
    return controller.dynamicAvailability();
  },
  configured: () => chat.isConfigured(),
  modelLabel: () => chat.activeModelLabel(),
  readLiveSpectral: () => controller.liveSpectralSummary(5_000),
  readContext: windowMs => controller.dynamicContext(windowMs, controller.spotifySharingEnabled),
  adapt: (context, signal) => chat.adaptDynamic(context, signal),
  apply: (decision, fadeMs) => controller.run(async () => {
    await controller.applyDynamicPreview(decision, fadeMs);
    broadcast();
  }),
  clearDynamicPreview: () => controller.run(async () => {
    await controller.clearDynamicPreview();
    broadcast();
  }),
  onState: broadcastDynamic,
});

function spotifySnapshot() {
  return { playback: spotify.snapshot, icon: spotifyIcon };
}

function broadcastSpotify() {
  const snapshot = spotifySnapshot();
  const json = JSON.stringify(snapshot);
  if (json === lastSpotify) return;
  lastSpotify = json;
  if (window && !window.webContents.isCrashed()) {
    window.webContents.send("resonance:spotify-update", snapshot);
  }
}

function pollSpotify() {
  const visible = window?.isVisible() && !window.isMinimized();
  if (!controller.spotifyEnabled || !(visible || controller.spotifySharingEnabled)) return;
  void spotify.poll().then(broadcastSpotify);
}

function broadcast() {
  const snapshot = controller.snapshot();
  const json = JSON.stringify(snapshot);
  if (lastSnapshot !== json) {
    lastSnapshot = json;
    if (window && !window.webContents.isCrashed()) {
      window.webContents.send("resonance:update", snapshot);
    }
    tray?.setToolTip("Resonance · " + (snapshot.route.mode === "active" ? "EQ active" : "EQ off"));
  }
}

function trusted(event: Electron.IpcMainInvokeEvent) {
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new Error("Untrusted Resonance window.");
  }
  return window;
}

async function loadPreset(owner: BrowserWindow) {
  const result = await dialog.showOpenDialog(owner, {
    properties: ["openFile"], filters: [{ name: "Resonance preset", extensions: ["json"] }],
  });
  if (result.canceled) return controller.snapshot();
  const file = await open(result.filePaths[0]);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 64 * 1024) throw new Error("Choose a Resonance preset under 64 KB.");
    const data = await file.readFile("utf8");
    return await controller.run(() => controller.action("importPreset", JSON.parse(data)));
  } finally {
    await file.close();
  }
}

async function loadSignature(owner: BrowserWindow) {
  const result = await dialog.showOpenDialog(owner, {
    properties: ["openFile"],
    filters: [{ name: "Frequency response", extensions: ["txt", "csv"] }],
  });
  if (result.canceled) return controller.snapshot();
  const filePath = result.filePaths[0];
  const file = await open(filePath);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > 256 * 1024) throw new Error("Choose a measurement file under 256 KB.");
    const text = await file.readFile("utf8");
    return await controller.run(() => controller.action("importSignature", { text, source: basename(filePath) }));
  } finally {
    await file.close();
  }
}

function createWindow() {
  const widget = new BrowserWindow({
    width: 1100, height: 930, minWidth: 740, minHeight: 650, show: false,
    backgroundColor: "#090d14", title: "Resonance", icon: logoPath,
    webPreferences: {
      preload: join(here, "preload.cjs"), contextIsolation: true, sandbox: true, nodeIntegration: false,
    },
  });
  widget.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  widget.webContents.on("will-navigate", event => event.preventDefault());
  function releaseTrial() {
    void controller.run(() => controller.cancelTrial()).then(broadcast);
  }
  widget.webContents.on("render-process-gone", releaseTrial);
  widget.webContents.on("did-start-navigation", details => {
    if (details.isMainFrame && !details.isSameDocument) releaseTrial();
  });
  widget.once("ready-to-show", () => { widget.show(); pollSpotify(); });
  widget.on("show", pollSpotify);
  widget.on("restore", pollSpotify);
  widget.on("close", event => {
    if (quitting || !tray) return;
    event.preventDefault();
    widget.hide();
  });
  widget.on("closed", () => { window = null; releaseTrial(); });
  void widget.loadURL("resonance://app/");
  window = widget;
  return widget;
}

function showWindow() { (window ?? createWindow()).show(); }

function createTray() {
  const mac = process.platform === "darwin";
  const icon = mac ? nativeImage.createFromPath(join(staticDir, "trayTemplate.png")) :
    nativeImage.createFromPath(logoPath).resize({ width: 24 });
  if (mac) icon.setTemplateImage(true);
  tray = new Tray(icon);
  tray.setToolTip("Resonance");
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: "Open Resonance", click: showWindow },
    {
      label: "Stop audio routing", click: () => {
        audio.interruptProbe();
        void controller.run(() => controller.action("stop", null)).then(broadcast);
      },
    },
    { type: "separator" }, { label: "Quit Resonance", role: "quit" },
  ]));
  tray.on("click", showWindow);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", showWindow);
  app.on("activate", showWindow);
  app.on("window-all-closed", () => { if (!tray) app.quit(); });
  app.on("before-quit", () => {
    quitting = true;
    clearInterval(timer);
    clearInterval(signalTimer);
    clearInterval(spotifyTimer);
    spotify.setEnabled(false);
    dynamicEq.stop();
    chat.cancel();
    server?.close();
    audio.close();
  });
  void app.whenReady().then(async () => {
    const assets = new Map([
      ["/", join(staticDir, "index.html")], ["/style.css", join(staticDir, "style.css")],
      ["/resonance.png", logoPath],
      ["/renderer.js", join(here, "renderer.js")], ["/eq.js", join(here, "eq.js")],
      ["/audition-ui.js", join(here, "audition-ui.js")],
      ["/audition-player.js", join(here, "audition-player.js")],
      ["/audition-dsp.js", join(here, "audition-dsp.js")],
      ["/space-dsp.js", join(here, "space-dsp.js")],
      ["/chat-ui.js", join(here, "chat-ui.js")],
      ["/usage-cost.js", join(here, "usage-cost.js")],
      ["/signal-data.js", join(here, "signal-data.js")], ["/signal-view.js", join(here, "signal-view.js")],
    ]);
    protocol.handle("resonance", request => {
      const url = new URL(request.url);
      const target = url.host === "app" ? assets.get(url.pathname) : undefined;
      return target ? net.fetch(pathToFileURL(target).href) : new Response(null, { status: 404 });
    });
    await controller.load();
    try { await chat.load(); }
    catch { process.stderr.write("Could not read Resonance chat settings.\n"); }
    spotify.setEnabled(controller.spotifyEnabled);
    if (process.platform === "darwin") {
      if (!app.isPackaged) app.dock?.setIcon(logoPath);
      const spotifyApp = ["/Applications/Spotify.app", join(homedir(), "Applications", "Spotify.app")].find(existsSync);
      if (spotifyApp) {
        void app.getFileIcon(spotifyApp, { size: "normal" }).then(icon => {
          if (!icon.isEmpty()) spotifyIcon = icon.toDataURL();
          broadcastSpotify();
        }).catch(() => {});
      }
    }
    if (process.platform !== "win32") {
      try {
        server = await openControl(socketPath, input => controller.run(async () => {
          const request = object(input);
          onlyKeys(request, ["name", "arguments"]);
          try {
            return await controller.agent(shortText(request.name, "Tool name"), request.arguments ?? {});
          } finally {
            broadcast();
          }
        }));
        controller.setMcpAvailable(true);
      } catch (error) {
        process.stderr.write("Local MCP setup failed. " + String(error) + "\n");
      }
    }
    ipcMain.handle("resonance:snapshot", event => {
      trusted(event);
      return controller.run(() => controller.snapshot());
    });
    ipcMain.handle("resonance:spotify", event => {
      trusted(event);
      return spotifySnapshot();
    });
    ipcMain.handle("resonance:dynamic", async (event, name: unknown, value: unknown) => {
      trusted(event);
      switch (name) {
        case "state": return dynamicEq.state();
        case "configure": {
          const args = object(value);
          onlyKeys(args, ["enabled", "sensitivity", "fadeMs"]);
          if (args.enabled !== undefined && typeof args.enabled !== "boolean") throw new Error("Invalid Dynamic AI EQ state.");
          return await dynamicEq.configure({
            enabled: args.enabled as boolean | undefined,
            sensitivity: args.sensitivity as string | undefined,
            fadeMs: args.fadeMs as number | undefined,
          });
        }
        case "step": return await dynamicEq.stepNow();
        default: throw new Error("Unknown Dynamic AI EQ action.");
      }
    });
    ipcMain.handle("resonance:chat", async (event, name: unknown, value: unknown) => {
      const owner = trusted(event);
      switch (name) {
        case "settings": return chat.settings();
        case "configure": return chat.configure(value);
        case "memory": return chat.saveMemory(value);
        case "clearLikedTunings": return chat.clearLikedTunings();
        case "feedback": {
          const vote = object(value);
          onlyKeys(vote, ["id", "liked"]);
          const id = shortText(vote.id, "Feedback identifier");
          if (typeof vote.liked !== "boolean") throw new Error("Choose a feedback response.");
          return controller.run(async () => {
            if (vote.liked) await chat.likeTuning(controller.likedTuning(id));
            else await chat.rejectTuning(controller.rejectedTuning(id));
            controller.finishFeedback(id);
            broadcast();
            return chat.settings();
          });
        }
        case "cancel": return chat.cancel();
        case "reset": return chat.reset();
        case "ask": return chat.ask(value, message => {
          if (!owner.isDestroyed()) owner.webContents.send("resonance:chat-progress", message);
        });
        case "source": {
          const url = webURL(value);
          if (!url) throw new Error("Invalid source link.");
          return shell.openExternal(url);
        }
        default: throw new Error("Unknown chat action.");
      }
    });
    ipcMain.handle("resonance:audition", async (event, name: unknown, value: unknown) => {
      const owner = trusted(event);
      if (name === "export") {
        const results = await controller.run(() => controller.trialResults());
        if (!results.trials.length) throw new Error("Complete a listening trial before exporting.");
        const path = await dialog.showSaveDialog(owner, {
          defaultPath: "resonance-listening-trials.json",
          filters: [{ name: "Listening results", extensions: ["json"] }],
        });
        if (path.canceled || !path.filePath) return false;
        await writeFile(path.filePath, JSON.stringify(results, null, 2) + "\n", { mode: 0o600 });
        return true;
      }
      return controller.run(async () => {
        try {
          switch (name) {
            case "start": return await controller.prepareTrial(value);
            case "record": return await controller.recordTrial(value);
            case "cancel": return controller.cancelTrial(shortText(value, "Trial ID"));
            default: throw new Error("Unknown listening action.");
          }
        } finally {
          broadcast();
        }
      });
    });
    ipcMain.handle("resonance:action", async (event, name: string, value: unknown) => {
      const owner = trusted(event);
      try {
        switch (name) {
          case "import":
            return await loadPreset(owner);
          case "importSignature":
            return await loadSignature(owner);
          case "export": {
            const preset = await controller.run(() => controller.snapshot().working);
            const resultPath = await dialog.showSaveDialog(owner, {
              defaultPath: preset.name.replace(/[^a-zA-Z0-9 ._-]/g, "-") + ".json",
              filters: [{ name: "Resonance preset", extensions: ["json"] }],
            });
            if (!resultPath.canceled && resultPath.filePath) {
              await writeFile(resultPath.filePath, JSON.stringify(preset, null, 2) + "\n");
            }
            return await controller.run(() => controller.snapshot());
          }
          case "copyMcp":
            if (!server) throw new Error("Local MCP access is unavailable.");
            clipboard.writeText(JSON.stringify({
              mcpServers: {
                resonance: {
                  command: process.execPath, args: [join(here, "mcp.js")],
                  env: { ELECTRON_RUN_AS_NODE: "1", RESONANCE_SOCKET: socketPath },
                },
              },
            }, null, 2));
            return await controller.run(() => controller.snapshot());
          case "spotifyAccess": {
            const result = await controller.run(() => controller.action(name, value));
            spotify.setEnabled(controller.spotifyEnabled);
            broadcastSpotify();
            pollSpotify();
            return result;
          }
          case "spotifySharing": {
            const result = await controller.run(() => controller.action(name, value));
            pollSpotify();
            return result;
          }
          case "openSpotify": {
            const track = spotify.snapshot;
            if (track.state !== "playing") throw new Error("No Spotify track is playing.");
            await shell.openExternal(track.url);
            return await controller.run(() => controller.snapshot());
          }
          case "spotifyTransport": {
            try { await spotify.transport(value); }
            finally { broadcastSpotify(); }
            return await controller.run(() => controller.snapshot());
          }
          default: {
            if (name === "selectOutput") controller.interruptProbeForOutput(value);
            if (name === "stop") audio.interruptProbe();
            return await controller.run(() => controller.action(name, value));
          }
        }
      } finally {
        broadcast();
      }
    });
    createTray();
    createWindow();
    spotifyTimer = setInterval(pollSpotify, 2_000);
    let polling = false;
    timer = setInterval(() => {
      if (polling) return;
      polling = true;
      void controller.run(async () => {
        await controller.tick();
        broadcast();
      }).catch(error => process.stderr.write(String(error) + "\n")).finally(() => { polling = false; });
    }, 1_000);
    let sampling = false;
    let lastBackgroundSample = 0;
    signalTimer = setInterval(() => {
      const target = window;
      const output = controller.monitoredOutput;
      const visible = Boolean(target && target.isVisible() && !target.isMinimized() && !target.webContents.isCrashed());
      if (sampling || !output) return;
      if (!visible) {
        if (!dynamicEq.active) return;
        const now = performance.now();
        if (now - lastBackgroundSample < 96) return;
        lastBackgroundSample = now;
      }
      sampling = true;
      void audio.readSignal().then(frame => {
        if (frame && output === controller.monitoredOutput) {
          controller.observeSignal(frame);
          if (target && !target.isDestroyed() && !target.webContents.isCrashed() && target.isVisible() && !target.isMinimized()) {
            target.webContents.send("resonance:signal", frame);
          }
        }
      }).catch(() => {}).finally(() => { sampling = false; });
    }, 32);
  }).catch(error => {
    process.stderr.write(String(error) + "\n");
    dialog.showErrorBox("Resonance could not start", (error as Error).message);
    app.quit();
  });
}
