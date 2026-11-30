import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, net, protocol, Tray } from "electron";
import { open, writeFile } from "node:fs/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, join } from "node:path";
import type { Server } from "node:net";
import { AudioBackend } from "./audio.js";
import { Controller } from "./controller.js";
import { endpoint, openControl } from "./control.js";
import { object, onlyKeys, shortText } from "./eq.js";

const here = dirname(fileURLToPath(import.meta.url));
protocol.registerSchemesAsPrivileged([
  { scheme: "resonance", privileges: { standard: true, secure: true, supportFetchAPI: true } },
]);
if (process.env.RESONANCE_PROFILE_DIR) app.setPath("userData", process.env.RESONANCE_PROFILE_DIR);
app.setName("Resonance");
const audio = new AudioBackend(process.resourcesPath, here);
const controller = new Controller(audio, join(app.getPath("userData"), "presets.json"));
const socketPath = endpoint(app.getPath("userData"));
let window: BrowserWindow | null = null;
let tray: Tray | null = null;
let server: Server | null = null;
let timer: NodeJS.Timeout | undefined;
let signalTimer: NodeJS.Timeout | undefined;
let quitting = false;
let lastSnapshot = "";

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

function createWindow() {
  const widget = new BrowserWindow({
    width: 1100, height: 930, minWidth: 740, minHeight: 650, show: false,
    backgroundColor: "#10141e", title: "Resonance",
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
  widget.once("ready-to-show", () => widget.show());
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
  const size = 36;
  const pixels = Buffer.alloc(size * size * 4);
  const heights = [9, 17, 27, 18, 10];
  for (let bar = 0; bar < heights.length; bar++) {
    const start = Math.floor((size - heights[bar]) / 2);
    for (let y = start; y < start + heights[bar]; y++) {
      for (let x = 5 + bar * 6; x < 9 + bar * 6; x++) {
        pixels.fill(process.platform === "darwin" ? 0 : 220, (y * size + x) * 4, (y * size + x) * 4 + 3);
        pixels[(y * size + x) * 4 + 3] = 255;
      }
    }
  }
  const icon = nativeImage.createFromBitmap(pixels, { width: size, height: size, scaleFactor: 2 });
  icon.setTemplateImage(process.platform === "darwin");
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
    server?.close();
    audio.close();
  });
  void app.whenReady().then(async () => {
    const staticDir = join(here, "..", "..", "desktop", "static");
    const assets = new Map([
      ["/", join(staticDir, "index.html")], ["/style.css", join(staticDir, "style.css")],
      ["/renderer.js", join(here, "renderer.js")], ["/eq.js", join(here, "eq.js")],
      ["/audition-ui.js", join(here, "audition-ui.js")],
      ["/audition-player.js", join(here, "audition-player.js")],
      ["/audition-dsp.js", join(here, "audition-dsp.js")],
      ["/signal-data.js", join(here, "signal-data.js")], ["/signal-view.js", join(here, "signal-view.js")],
    ]);
    protocol.handle("resonance", request => {
      const url = new URL(request.url);
      const target = url.host === "app" ? assets.get(url.pathname) : undefined;
      return target ? net.fetch(pathToFileURL(target).href) : new Response(null, { status: 404 });
    });
    await controller.load();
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
                resonance: { command: "node", args: [join(here, "mcp.js")], env: { RESONANCE_SOCKET: socketPath } },
              },
            }, null, 2));
            return await controller.run(() => controller.snapshot());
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
    signalTimer = setInterval(() => {
      const target = window;
      const output = controller.monitoredOutput;
      if (sampling || !output || !target || !target.isVisible() || target.isMinimized() || target.webContents.isCrashed()) return;
      sampling = true;
      void audio.readSignal().then(frame => {
        if (frame && !target.isDestroyed() && !target.webContents.isCrashed() && output === controller.monitoredOutput) {
          target.webContents.send("resonance:signal", frame);
        }
      }).catch(() => {}).finally(() => { sampling = false; });
    }, 32);
  }).catch(error => {
    process.stderr.write(String(error) + "\n");
    dialog.showErrorBox("Resonance could not start", (error as Error).message);
    app.quit();
  });
}
