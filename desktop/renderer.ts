import { channelTypes, filter, filterTypes, type Filter, type Preset } from "./eq.js";
import type { Snapshot } from "./controller.js";
import { setupAudition, type AuditionBridge } from "./audition-ui.js";
import { SpectrumPlot } from "./signal-view.js";
import type { SignalFrame } from "./signal-data.js";

declare global {
  interface Window {
    resonance: {
      snapshot(): Promise<Snapshot>;
      action(name: string, input?: unknown): Promise<Snapshot>;
      subscribe(callback: (state: Snapshot) => void): () => void;
      subscribeSignal(callback: (frame: SignalFrame) => void): () => void;
      audition: AuditionBridge;
    };
  }
}

function byId<T extends HTMLElement = HTMLElement>(id: string): T {
  const element = document.getElementById(id);
  if (!element) throw new Error("Missing element " + id);
  return element as T;
}

const plot = new SpectrumPlot(
  byId<HTMLCanvasElement>("spectrum"), byId("curve-readout"), byId("signal-mode"),
  [byId<HTMLMeterElement>("signal-left"), byId<HTMLMeterElement>("signal-right")],
  [byId("signal-left-value"), byId("signal-right-value")],
);
const bands = byId<HTMLTableSectionElement>("bands");
const route = byId<HTMLButtonElement>("route-action");
const status = byId("route-state");
const notice = byId("notice");
const output = byId<HTMLSelectElement>("output");
const preset = byId<HTMLSelectElement>("preset");
const bypass = byId<HTMLInputElement>("bypass");
const access = byId<HTMLInputElement>("agent-access");
const copy = byId<HTMLButtonElement>("copy-mcp");
const preamp = byId<HTMLInputElement>("preamp");
const saveForm = byId<HTMLFormElement>("save-form");
const presetName = byId<HTMLInputElement>("preset-name");
const approve = byId<HTMLButtonElement>("approve");
const dismiss = byId<HTMLButtonElement>("dismiss");
const undo = byId<HTMLButtonElement>("undo");
const add = byId<HTMLButtonElement>("add-band");
const types = ["Bell", "Low shelf", "High shelf"];
const channels = ["Stereo", "Left", "Right"];
let active: Snapshot | undefined;
let actionsPending = 0;
let lastEditor: string | undefined;

function setNotice(message: string, error = false) {
  notice.hidden = !message;
  notice.textContent = message;
  notice.classList.toggle("error", error);
}

function options(target: HTMLSelectElement, items: { value: string; label: string }[], selected: string) {
  if (target.options.length !== items.length || items.some((item, index) => {
    const option = target.options[index];
    return option.value !== item.value || option.text !== item.label;
  })) {
    target.replaceChildren(...items.map(item => new Option(item.label, item.value)));
  }
  if (target.value !== selected) target.value = selected;
}

function db(number: number) {
  return (number > 0 ? "+" : "") + number.toFixed(1) + " dB";
}

async function run(name: string, input?: unknown) {
  if (actionsPending && name !== "selectOutput") return false;
  actionsPending++;
  document.body.setAttribute("aria-busy", "true");
  const focused = document.activeElement;
  try {
    render(await window.resonance.action(name, input));
    if (name === "copyMcp") setNotice("MCP configuration copied.");
    return true;
  } catch (error) {
    if (active) {
      render(active);
      renderEditor(active, true);
    }
    setNotice((error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, ""), true);
    return false;
  } finally {
    if (--actionsPending === 0) document.body.removeAttribute("aria-busy");
    if (focused instanceof HTMLElement && !focused.isConnected && focused.id) {
      document.getElementById(focused.id)?.focus();
    }
  }
}

function edit(change: (preset: Preset) => void) {
  if (!active) return;
  const draft = structuredClone(active.working);
  change(draft);
  void run("edit", draft);
}

function renderEditor(state: Snapshot, force = false) {
  const key = JSON.stringify(state.working);
  if (!force && key === lastEditor) return;
  lastEditor = key;
  preamp.value = String(state.working.preamp_db);
  byId("empty").hidden = state.working.filters.length !== 0;
  bands.replaceChildren(...state.working.filters.map((band, index) => {
    const row = document.createElement("tr");
    const field = (element: HTMLElement, label: string) => {
      element.id = "band-" + index + "-" + label.replace(/\s/g, "-").toLowerCase();
      element.setAttribute("aria-label", "Band " + (index + 1) + " " + label);
      row.insertCell().append(element);
    };
    const update = <K extends keyof Filter>(key: K, value: Filter[K]) =>
      edit(preset => { preset.filters[index][key] = value; });

    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.checked = band.enabled;
    enabled.onchange = () => update("enabled", enabled.checked);
    field(enabled, "Enabled");
    const type = document.createElement("select");
    options(type, filterTypes.map((value, i) => ({ value, label: types[i] })), band.type);
    type.onchange = () => update("type", type.value as Filter["type"]);
    field(type, "Filter type");
    for (const [key, label, step, min, max] of [
      ["frequency_hz", "Frequency in Hz", "1", "20", String(Math.min(20_000, (state.device?.sampleRate ?? 48_000) * .45))],
      ["gain_db", "Gain in dB", "0.1", "-18", "6"],
      ["q", "Q", "0.01", "0.3", "6"],
    ] as const) {
      const input = document.createElement("input");
      input.type = "number"; input.step = step; input.min = min; input.max = max;
      input.value = String(band[key]);
      input.onchange = () => update(key, input.valueAsNumber);
      field(input, label);
    }
    const channel = document.createElement("select");
    options(channel, channelTypes.map((value, i) => ({ value, label: channels[i] })), band.channels);
    channel.onchange = () => update("channels", channel.value as Filter["channels"]);
    field(channel, "Channel");
    const remove = document.createElement("button");
    remove.type = "button";
    remove.className = "remove";
    remove.textContent = "×";
    remove.onclick = () => edit(preset => { preset.filters.splice(index, 1); });
    field(remove, "Remove");
    return row;
  }));
}

function render(state: Snapshot) {
  active = state;
  const mode = state.enablingEQ ? "probe" : state.route.mode;
  options(output, [
    ...(state.device ? [] : [{ value: "", label: "Choose an output" }]),
    ...state.devices.map(device => ({ value: device.uid, label: device.name + " · " + device.sampleRate / 1000 + " kHz" })),
  ], state.device?.uid ?? "");
  if (!state.device) output.options[0].disabled = true;
  output.disabled = state.devices.length === 0;
  options(preset, state.presets.map(item => ({
    value: item.id,
    label: item.id === "flat" || item.profile === "General" || item.name.startsWith(item.profile + " · ")
      ? item.name : item.profile + " · " + item.name,
  })), state.baseline.id);
  bypass.checked = state.bypass;
  access.checked = state.agentAccess;
  access.disabled = !state.mcpAvailable;
  copy.hidden = !state.agentAccess;
  byId("agent-note").textContent = state.mcpAvailable
    ? "An MCP client can propose small changes for you to audition."
    : "Local MCP is unavailable in this session.";
  status.dataset.mode = mode;
  status.textContent = !state.device ? "Preset editor" :
    state.enablingEQ ? "Starting EQ" : mode === "active" ? "EQ on" : "EQ off";
  route.textContent = state.enablingEQ ? "Cancel" : mode === "active" ? "Disable EQ" : "Enable EQ";
  route.disabled = !state.device || state.auditionActive;
  const message = state.auditionActive ? "System audio routing is off during the listening trial." : state.message || (state.enablingEQ
    ? "Waiting for audio on " + (state.device?.name ?? "the selected output") +
      ". Allow system audio recording if macOS asks."
    : state.profile === "Status Pro X" && state.baseline.id === "pro-x-mac"
      ? "Use the Mac approximation with the headphone’s onboard EQ turned off."
      : state.route.clippedFrames
        ? state.route.clippedFrames.toLocaleString() + " clipped frames observed since routing started."
        : !state.available ? state.audioUnavailableReason
          : !state.device ? state.outputDiagnostic || "No audio device is selected." : "");
  setNotice(message);
  byId("effective-preamp").textContent = db(state.preamp);
  byId("headroom").textContent = db(state.headroom);
  undo.disabled = !state.canUndo;
  add.disabled = state.working.filters.length >= 24;
  const pending = state.proposal?.requested ? state.proposal : undefined;
  const proposal = pending ?? state.preview;
  byId("proposal").hidden = !proposal;
  byId("rationale").textContent = proposal?.rationale ?? "";
  approve.hidden = !pending;
  dismiss.textContent = pending ? "Dismiss" : "End preview";
  renderEditor(state);
  plot.updateResponse(state.curve);
  plot.setMode(state.route.mode === "active", state.enablingEQ, state.auditionActive);
}

output.onchange = () => { if (output.value) void run("selectOutput", output.value); };
preset.onchange = () => { void run("selectPreset", preset.value); };
route.onclick = () => {
  if (active) void run(active.enablingEQ || active.route.mode === "active" ? "stop" : "enable");
};
bypass.onchange = () => { void run("bypass", bypass.checked); };
access.onchange = () => { void run("agentAccess", access.checked); };
copy.onclick = () => { void run("copyMcp"); };
preamp.onchange = () => edit(preset => { preset.preamp_db = preamp.valueAsNumber; });
undo.onclick = () => { void run("undo"); };
byId("restore").onclick = () => { void run("restore"); };
add.onclick = () => edit(preset => { preset.filters.push(filter("peak", 1000, 0, 1)); });
byId("import").onclick = () => { void run("import"); };
byId("export").onclick = () => { void run("export"); };
approve.onclick = () => { if (active?.proposal) void run("approve", active.proposal.id); };
dismiss.onclick = () => { void run("dismiss"); };
byId("save").onclick = () => {
  if (!active) return;
  saveForm.hidden = false;
  presetName.value = active.working.name === "Flat" ? "" : active.working.name;
  presetName.select();
  presetName.focus();
};
byId("cancel-save").onclick = () => { saveForm.hidden = true; };
saveForm.onsubmit = async event => {
  event.preventDefault();
  if (await run("savePreset", presetName.value)) saveForm.hidden = true;
};

setupAudition(window.resonance.audition);
window.resonance.subscribe(render);
window.resonance.subscribeSignal(frame => plot.updateSignal(frame));
window.resonance.snapshot().then(render).catch(error => setNotice(String(error), true));
