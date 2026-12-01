import { channelTypes, filter, filterTypes, spaceOff, spaceRooms, type Filter, type Preset, type Space } from "./eq.js";
import type { Snapshot } from "./controller.js";
import { setupAudition, type AuditionBridge } from "./audition-ui.js";
import { SpectrumPlot } from "./signal-view.js";
import type { SignalFrame } from "./signal-data.js";
import type { SpotifyPlayback } from "./spotify.js";
import type { DynamicEQState } from "./dynamic-eq.js";
import { formatUsd } from "./usage-cost.js";
import { setupChat, type ChatBridge } from "./chat-ui.js";

interface SpotifyDisplay { playback: SpotifyPlayback; icon: string | null }

declare global {
  interface Window {
    resonance: {
      snapshot(): Promise<Snapshot>;
      action(name: string, input?: unknown): Promise<Snapshot>;
      subscribe(callback: (state: Snapshot) => void): () => void;
      subscribeSignal(callback: (frame: SignalFrame) => void): () => void;
      spotify(): Promise<SpotifyDisplay>;
      subscribeSpotify(callback: (state: SpotifyDisplay) => void): () => void;
      dynamic: {
        invoke(name: string, value?: unknown): Promise<DynamicEQState>;
        subscribe(callback: (state: DynamicEQState) => void): () => void;
      };
      audition: AuditionBridge;
      chat: ChatBridge;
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
const bandWorkspace = byId("band-workspace");
const bandEmpty = byId("empty");
const bandTitle = byId("band-title");
const bandFilter = byId<HTMLSelectElement>("band-filter");
const bandChannel = byId<HTMLSelectElement>("band-channel");
const bandFrequency = byId<HTMLInputElement>("band-frequency");
const bandGain = byId<HTMLInputElement>("band-gain");
const bandQ = byId<HTMLInputElement>("band-q");
const removeBand = byId<HTMLButtonElement>("remove-band");
const route = byId<HTMLButtonElement>("route-action");
const status = byId("route-state");
const notice = byId("notice");
const output = byId<HTMLSelectElement>("output");
const preset = byId<HTMLSelectElement>("preset");
const bypass = byId<HTMLInputElement>("bypass");
const spaceRoom = byId<HTMLSelectElement>("space-room");
const spaceAmount = byId<HTMLInputElement>("space-amount");
const spaceValue = byId<HTMLOutputElement>("space-value");
const spacePreviewLabel = byId("space-preview-label");
const access = byId<HTMLInputElement>("agent-access");
const copy = byId<HTMLButtonElement>("copy-mcp");
const connectionFeedback = byId("connection-feedback");
const songForm = byId<HTMLFormElement>("mcp-song-form");
const songStatus = byId("mcp-song-status");
const songTitle = byId<HTMLInputElement>("mcp-song-title");
const songArtist = byId<HTMLInputElement>("mcp-song-artist");
const clearSong = byId<HTMLButtonElement>("mcp-song-clear");
const spotifySharing = byId<HTMLInputElement>("mcp-spotify-sharing");
const preamp = byId<HTMLInputElement>("preamp");
const editor = byId("equalizer");
const equalizerToggle = byId<HTMLButtonElement>("equalizer-toggle");
const equalizerBody = byId("equalizer-body");
const equalizerContent = byId("equalizer-content");
const equalizerSummary = byId("equalizer-summary");
const save = byId<HTMLButtonElement>("save");
const savePreview = byId<HTMLButtonElement>("save-preview");
const saveForm = byId<HTMLFormElement>("save-form");
const presetName = byId<HTMLInputElement>("preset-name");
const previewPanel = byId("active-preview");
const previewTitle = byId("preview-title");
const previewStatus = byId("preview-status");
const previewEnabled = byId<HTMLInputElement>("preview-enabled");
const previewWorking = byId<HTMLInputElement>("preview-working");
const previewMatchLoudness = byId<HTMLInputElement>("preview-match-loudness");
const previewRationale = byId("preview-rationale");
const importSignature = byId<HTMLButtonElement>("import-signature");
const previewSpace = byId("preview-space");
const previewBands = byId<HTMLUListElement>("preview-bands");
const undo = byId<HTMLButtonElement>("undo");
const add = byId<HTMLButtonElement>("add-band");
const spotifyAccess = byId<HTMLInputElement>("spotify-access");
const spotifyStatus = byId("spotify-status");
const spotifyTrack = byId<HTMLButtonElement>("spotify-open");
const spotifyIcon = byId<HTMLImageElement>("spotify-icon");
const spotifyTransport = byId("spotify-transport");
const spotifyToggle = byId<HTMLButtonElement>("spotify-toggle");
const dynamicPanel = byId("dynamic-panel");
const dynamicStatus = byId("dynamic-status");
const dynamicCost = byId("dynamic-cost");
const dynamicEnabled = byId<HTMLInputElement>("dynamic-enabled");
const dynamicSensitivity = byId<HTMLSelectElement>("dynamic-sensitivity");
const dynamicFade = byId<HTMLSelectElement>("dynamic-fade");
const dynamicStep = byId<HTMLButtonElement>("dynamic-step");
const dynamicPipelineWrap = byId("dynamic-pipeline-wrap");
const dynamicSigBars = byId("dynamic-sig-bars");
const dynamicSigMetrics = byId("dynamic-sig-metrics");
const dynamicTrend = byId("dynamic-trend");
const dynamicLlmModel = byId("dynamic-llm-model");
const dynamicLlmState = byId("dynamic-llm-state");
const dynamicEqDetail = byId("dynamic-eq-detail");
const dynamicEqSub = byId("dynamic-eq-sub");
const dynamicProgressFill = byId("dynamic-progress-fill");
const types = ["Bell", "Low shelf", "High shelf"];
const channels = ["Stereo", "Left", "Right"];
const rooms = Object.entries(spaceRooms).map(([value, room]) => ({ value, label: room.label }));
const bandNumber = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
let active: Snapshot | undefined;
let actionsPending = 0;
let actionError = "";
let lastEditor: string | undefined;
let selectedBand = 0;
let lastPreviewId: string | undefined;
let lastSpace: Space | undefined;
let savePreviewId: string | null = null;
let saveReferenceId: string | undefined;
let saveTrigger: HTMLButtonElement | undefined;

function setNotice(message: string, error = false) {
  notice.hidden = !message;
  if (notice.textContent !== message) notice.textContent = message;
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

function renderSpotify({ playback, icon }: SpotifyDisplay) {
  spotifyTrack.hidden = playback.state !== "playing";
  spotifyStatus.hidden = playback.state === "playing";
  spotifyTransport.hidden = !["playing", "paused", "unavailable"].includes(playback.state);
  const [label, glyph] = playback.state === "playing" ? ["Pause", "Ⅱ"]
    : playback.state === "unavailable" ? ["Play or pause", "⏯︎"] : ["Play", "▶︎"];
  spotifyToggle.title = label;
  spotifyToggle.setAttribute("aria-label", label);
  spotifyToggle.textContent = glyph;
  const title = byId("spotify-title");
  const description = byId("spotify-description");
  if (playback.state !== "playing") {
    title.textContent = title.title = "";
    description.textContent = description.title = "";
    spotifyStatus.textContent = {
      off: "Spotify display is off. Turn it on in Connections.",
      checking: "Checking Spotify…", closed: "Open Spotify to show what’s playing.", paused: "Spotify is paused or stopped.",
      unavailable: "No shareable Spotify track is playing.",
      denied: "Allow Resonance to control Spotify in macOS Privacy & Security → Automation, then toggle Show Spotify.",
      error: "Spotify playback is temporarily unavailable.",
    }[playback.state];
    return;
  }
  spotifyStatus.textContent = "";
  title.textContent = title.title = playback.title;
  description.textContent = description.title = [playback.artist, playback.album].filter(Boolean).join(" · ");
  spotifyTrack.setAttribute("aria-label", "Open " + [playback.title, playback.artist].filter(Boolean).join(" by ") + " in Spotify");
  spotifyIcon.hidden = !icon;
  if (icon && spotifyIcon.getAttribute("src") !== icon) spotifyIcon.src = icon;
}

async function run(name: string, input?: unknown) {
  if (actionsPending && name !== "selectOutput") return false;
  actionsPending++;
  actionError = "";
  if (name === "copyMcp") connectionFeedback.hidden = true;
  document.body.setAttribute("aria-busy", "true");
  const focused = document.activeElement;
  try {
    render(await window.resonance.action(name, input));
    if (name === "copyMcp") {
      connectionFeedback.hidden = false;
      connectionFeedback.textContent = "MCP configuration copied.";
    }
    return true;
  } catch (error) {
    actionError = (error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, "");
    if (active) {
      render(active);
      renderEditor(active, true);
    } else setNotice(actionError, true);
    return false;
  } finally {
    if (--actionsPending === 0) document.body.removeAttribute("aria-busy");
    if (focused instanceof HTMLElement && !focused.isConnected && focused.id) {
      document.getElementById(focused.id)?.focus();
    }
  }
}

async function edit(change: (preset: Preset) => void) {
  if (!active) return false;
  if (actionsPending) {
    renderEditor(active, true);
    return false;
  }
  const draft = structuredClone(active.working);
  change(draft);
  return run("edit", draft);
}

function renderSpace(state: Snapshot, force = false) {
  const space = state.activeSpace;
  spacePreviewLabel.hidden = !state.preview?.enabled;
  if (!force && lastSpace?.room === space.room && lastSpace.amount === space.amount) return;
  lastSpace = space;
  options(spaceRoom, rooms, space.room);
  spaceAmount.disabled = space.room === "off";
  spaceAmount.value = String(space.amount);
  spaceValue.value = space.amount + "%";
}

async function changeSpace(room: Space["room"], amount: number) {
  if (!active) return;
  const edited = await run("setSpace", {
    space: { room, amount }, revision: active.revision, previewId: active.preview?.enabled ? active.preview.id : null,
  });
  if (!edited && active) renderSpace(active, true);
}

function renderBandSelection(state: Snapshot) {
  const band = state.working.filters[selectedBand];
  if (!band) return;
  for (const [index, row] of Array.from(bands.rows).entries()) {
    const selected = index === selectedBand;
    row.dataset.selected = String(selected);
    const select = row.querySelector<HTMLButtonElement>(".band-select")!;
    const enabled = row.querySelector<HTMLInputElement>("input")!;
    select.setAttribute("aria-pressed", String(selected));
    select.tabIndex = enabled.tabIndex = selected ? 0 : -1;
  }
  bandTitle.textContent = "Band " + (selectedBand + 1);
  options(bandFilter, filterTypes.map((value, index) => ({ value, label: types[index] })), band.type);
  options(bandChannel, channelTypes.map((value, index) => ({ value, label: channels[index] })), band.channels);
  bandFrequency.max = String(Math.min(20_000, (state.device?.sampleRate ?? 48_000) * .45));
  bandFrequency.value = String(band.frequency_hz);
  bandGain.value = String(band.gain_db);
  bandQ.value = String(band.q);
}

function selectBand(index: number, focus = false) {
  if (!active?.working.filters[index]) return;
  if (selectedBand !== index) {
    selectedBand = index;
    renderBandSelection(active);
  }
  if (focus) bands.rows[index]?.querySelector<HTMLButtonElement>(".band-select")?.focus();
}

function setEqualizerCollapsed(collapsed: boolean, persist = true) {
  editor.dataset.collapsed = String(collapsed);
  equalizerToggle.setAttribute("aria-expanded", String(!collapsed));
  equalizerBody.inert = collapsed;
  if (persist) {
    try { localStorage.setItem("resonance.eqCollapsed", collapsed ? "1" : "0"); } catch { /* ignore */ }
  }
}

equalizerToggle.onclick = () => {
  setEqualizerCollapsed(editor.dataset.collapsed !== "true");
};

try {
  const savedState = localStorage.getItem("resonance.eqCollapsed");
  setEqualizerCollapsed(savedState === null ? true : savedState === "1", false);
} catch {
  setEqualizerCollapsed(true, false);
}

function renderEditor(state: Snapshot, force = false) {
  const key = JSON.stringify([state.working, state.device?.sampleRate]);
  if (!force && key === lastEditor) return;
  lastEditor = key;
  preamp.value = String(state.working.preamp_db);
  const filters = state.working.filters;
  const activeBands = filters.filter(band => band.enabled && band.gain_db !== 0).length;
  equalizerSummary.textContent = !filters.length ? "Flat"
    : activeBands === filters.length ? `${filters.length} ${filters.length === 1 ? "band" : "bands"}`
    : `${activeBands}/${filters.length} active`;
  bandWorkspace.hidden = !filters.length;
  bandEmpty.hidden = !!filters.length;
  selectedBand = Math.min(selectedBand, Math.max(0, filters.length - 1));
  bands.replaceChildren(...filters.map((band, index) => {
    const row = document.createElement("tr");
    row.dataset.enabled = String(band.enabled);
    const enabled = document.createElement("input");
    enabled.type = "checkbox";
    enabled.id = "band-enabled-" + index;
    enabled.checked = band.enabled;
    enabled.setAttribute("aria-label", "Enable band " + (index + 1));
    enabled.onchange = () => { void edit(preset => { preset.filters[index].enabled = enabled.checked; }); };
    row.insertCell().append(enabled);

    const type = types[filterTypes.indexOf(band.type)];
    const frequency = bandNumber.format(band.frequency_hz) + " Hz";
    const choose = document.createElement("button");
    choose.type = "button";
    choose.id = "select-band-" + index;
    choose.className = "band-select";
    choose.textContent = type;
    choose.setAttribute("aria-label", "Select band " + (index + 1) + ", " + type + ", " + frequency);
    choose.setAttribute("aria-keyshortcuts", "ArrowUp ArrowDown Home End");
    choose.onclick = () => selectBand(index);
    choose.onkeydown = event => {
      const keys: Record<string, number | undefined> = { ArrowUp: index - 1, ArrowDown: index + 1, Home: 0, End: filters.length - 1 };
      const destination = keys[event.key];
      if (destination === undefined) return;
      event.preventDefault();
      selectBand(destination, true);
    };
    row.onclick = event => {
      if (event.target !== enabled && event.target !== choose) selectBand(index, true);
    };
    row.insertCell().append(choose);
    row.insertCell().textContent = frequency;
    const gain = row.insertCell();
    gain.dataset.gain = band.gain_db > 0 ? "boost" : band.gain_db < 0 ? "cut" : "flat";
    gain.textContent = (band.gain_db > 0 ? "+" : band.gain_db < 0 ? "−" : "") +
      bandNumber.format(Math.abs(band.gain_db)) + " dB";
    row.insertCell().textContent = bandNumber.format(band.q);
    row.insertCell().textContent = channels[channelTypes.indexOf(band.channels)];
    return row;
  }));
  renderBandSelection(state);
}

function renderPreview(state: Snapshot) {
  const preview = state.preview;
  const focused = document.activeElement;
  const returnFocus = previewPanel.contains(focused) && !saveForm.contains(focused);
  previewPanel.hidden = !preview;
  if (!preview) {
    lastPreviewId = undefined;
    if (returnFocus) bypass.focus();
    return;
  }
  previewEnabled.checked = preview.enabled;
  previewWorking.checked = !preview.enabled;
  previewMatchLoudness.checked = state.matchPreviewLoudness;
  previewEnabled.disabled = savePreview.disabled = !!preview.unavailableReason;
  const status = preview.unavailableReason ?? (state.route.mode !== "active" ? "Processing off" : state.bypass ? "Processing bypassed" : "");
  previewStatus.hidden = !status;
  if (previewStatus.textContent !== status) previewStatus.textContent = status;
  const room = preview.space ?? (preview.kind === "preset"
    ? preview.preset.space ?? (state.working.space?.amount ? spaceOff : undefined) : undefined);
  previewSpace.hidden = !room;
  const spaceText = room ? `Space · ${spaceRooms[room.room].label}${room.room === "off" ? "" : ` · ${room.amount}%`}` : "";
  if (previewSpace.textContent !== spaceText) previewSpace.textContent = spaceText;
  if (lastPreviewId === preview.id) return;
  lastPreviewId = preview.id;
  previewTitle.textContent = preview.kind === "preset" ? preview.preset.name
    : preview.kind === "full" ? "AI full EQ"
    : preview.dynamic ? "Dynamic AI EQ" : "AI tuning";
  previewRationale.textContent = preview.rationale;
  const filters = (preview.kind === "preset" ? [...preview.preset.filters, ...(preview.filters ?? [])] : preview.filters)
    .filter(band => band.enabled && band.gain_db !== 0);
  previewBands.hidden = filters.length === 0;
  previewBands.replaceChildren(...filters.map(band => {
    const row = document.createElement("li");
    const gain = document.createElement("strong");
    gain.textContent = (band.gain_db > 0 ? "+" : "") + bandNumber.format(band.gain_db) + " dB";
    const detail = document.createElement("span");
    detail.textContent = [
      types[filterTypes.indexOf(band.type)], bandNumber.format(band.frequency_hz) + " Hz",
      "Q " + bandNumber.format(band.q), channels[channelTypes.indexOf(band.channels)],
    ].join(" · ");
    row.append(gain, detail);
    return row;
  }));
}

function closeSave(restoreFocus: boolean) {
  saveForm.hidden = true;
  if (restoreFocus) {
    const trigger = saveTrigger && !saveTrigger.closest("[hidden]") ? saveTrigger : active?.preview ? savePreview : save;
    trigger.focus();
  }
  saveTrigger = undefined;
}

function render(state: Snapshot) {
  if (state.auditionActive && !active?.auditionActive) byId<HTMLDetailsElement>("blind-listening").open = true;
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
  output.title = output.selectedOptions[0]?.text ?? "";
  preset.title = preset.selectedOptions[0]?.text ?? "";
  bypass.checked = state.bypass;
  access.checked = state.agentAccess;
  byId("now-playing").hidden = !state.spotifyAvailable;
  byId("spotify-settings").hidden = !state.spotifyAvailable;
  spotifyAccess.checked = state.spotifyEnabled;
  access.disabled = !state.mcpAvailable;
  copy.hidden = !state.agentAccess;
  songForm.hidden = !state.agentAccess;
  if (!state.agentAccess) {
    connectionFeedback.hidden = true;
    songForm.reset();
  }
  byId("mcp-spotify").hidden = !state.spotifyAvailable;
  byId("mcp-spotify-hint").hidden = state.spotifyEnabled;
  spotifySharing.disabled = !state.spotifyEnabled;
  spotifySharing.checked = state.spotifySharingEnabled;
  clearSong.hidden = !state.sharedSong;
  const songLabel = state.spotifySharingEnabled ? "Fallback song · " : "Shared with MCP · ";
  const songLabelText = state.sharedSong
    ? songLabel + [state.sharedSong.title, state.sharedSong.artist].filter(Boolean).join(" · ")
    : state.spotifySharingEnabled ? "Share a fallback song for when Spotify has no playing track."
      : "Enter a song to share with connected MCP clients for this session.";
  if (songStatus.textContent !== songLabelText) songStatus.textContent = songLabelText;
  byId("agent-note").hidden = state.mcpAvailable;
  status.dataset.mode = mode;
  const routeLabel = !state.device ? "Preset editor" : state.enablingEQ ? "Starting audio" :
    mode === "active" ? state.bypass ? "Processing bypassed" : "Processing on" : "Processing off";
  if (status.textContent !== routeLabel) status.textContent = routeLabel;
  const routeAction = state.enablingEQ ? "Cancel start" : mode === "active" ? "Disable processing" : "Enable processing";
  if (route.textContent !== routeAction) route.textContent = routeAction;
  route.classList.toggle("primary", !state.enablingEQ && mode !== "active");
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
  setNotice(actionError || message, !!actionError);
  byId("effective-preamp").textContent = db(state.preamp);
  byId("headroom").textContent = db(state.headroom);
  importSignature.title = state.headphoneSignature
    ? `Active FR (${state.profile}): ${state.headphoneSignature.source}. Click to import a custom Squiglink/AutoEQ file.`
    : "Import a Squiglink or AutoEQ frequency-response measurement (.txt or .csv) for this headphone";
  undo.disabled = !state.canUndo;
  add.disabled = state.working.filters.length >= 24;
  const saveHasFocus = saveForm.contains(document.activeElement);
  renderPreview(state);
  save.hidden = !!state.preview;
  if (!saveForm.hidden && ((state.preview?.id ?? null) !== savePreviewId || state.baseline.id !== saveReferenceId)) {
    closeSave(saveHasFocus);
  }
  renderSpace(state);
  renderFeedback(state.feedbackPrompt);
  renderEditor(state);
  plot.updateResponse(state.curve, state.transitionMs);
  plot.setMode(state.route.mode === "active", state.enablingEQ, state.auditionActive);
}

function renderDynamic(state: DynamicEQState) {
  dynamicPanel.dataset.phase = state.phase;
  dynamicPipelineWrap.setAttribute("aria-hidden", String(state.phase === "off"));
  dynamicEnabled.checked = state.enabled;
  dynamicSensitivity.value = state.sensitivity;
  dynamicFade.value = String(state.fadeMs);
  dynamicStep.disabled = state.phase === "analyzing";
  dynamicStatus.textContent = state.phase === "off"
    ? `Watches the live spectrum locally and triggers the LLM only on musical changes (${state.cooldownSeconds}s min cooldown).`
    : state.status;

  // Live API cost & token breakdown pill.
  const u = state.usage;
  const est = u.estimated ? "~" : "";
  dynamicCost.textContent = `${est}${formatUsd(u.costUsd)} · ${u.calls} ${u.calls === 1 ? "call" : "calls"}`;
  const lastText = state.lastCallUsage
    ? ` | Last call: ${est}${formatUsd(state.lastCallUsage.costUsd)} (${state.lastCallUsage.inputTokens.toLocaleString()} in, ${state.lastCallUsage.outputTokens.toLocaleString()} out)`
    : "";
  dynamicCost.title = `Session Dynamic AI EQ usage: ${u.inputTokens.toLocaleString()} input` +
    (u.cachedInputTokens ? ` (${u.cachedInputTokens.toLocaleString()} cached)` : "") +
    `, ${u.outputTokens.toLocaleString()} output tokens${u.estimated ? " (estimated rate)" : ""}${lastText}`;

  // Update 8-band pre-EQ spectral signature bars & acoustic telemetry.
  const spec = state.liveSpectral ?? state.spectral;
  const bars = dynamicSigBars.querySelectorAll<HTMLElement>(".sig-bar");
  for (const bar of bars) {
    const key = bar.dataset.band as keyof NonNullable<DynamicEQState["liveSpectral"]>["bandsRelativeDb"] | undefined;
    const fill = bar.querySelector("i");
    if (!key || !fill) continue;
    const dbValue = spec?.bandsRelativeDb[key];
    if (dbValue === undefined) {
      fill.style.height = "16%";
      bar.title = key;
    } else {
      const pct = Math.max(12, Math.min(100, Math.round(((dbValue + 12) / 24) * 100)));
      fill.style.height = pct + "%";
      bar.title = `${key}: ${dbValue > 0 ? "+" : ""}${dbValue.toFixed(1)} dB`;
    }
  }
  if (spec) {
    const trendLabels = { building: "↗ Building", steady: "→ Steady", dropping: "↘ Dropping" };
    const shiftTag = state.currentShiftDb !== null ? ` · Δ${state.currentShiftDb.toFixed(1)} dB` : "";
    dynamicTrend.textContent = trendLabels[spec.energyTrend] + shiftTag;
    dynamicSigMetrics.textContent = `Tilt ${spec.spectralTiltDbPerOctave > 0 ? "+" : ""}${spec.spectralTiltDbPerOctave.toFixed(1)} dB/oct · Crest ${spec.crestDb.toFixed(1)} dB`;
  } else {
    dynamicTrend.textContent = state.phase === "paused" ? "Paused" : "Listening";
    dynamicSigMetrics.textContent = "Tilt — · Crest —";
  }

  // Update LLM & Feathered EQ pipeline nodes.
  dynamicLlmModel.textContent = state.modelLabel || "LLM";
  dynamicLlmModel.title = state.modelLabel || "LLM";
  dynamicLlmState.textContent = state.phase === "analyzing" ? "Reading signature…"
    : state.phase === "confirming" ? "Shift confirming…"
    : state.phase === "feathering" ? "Contour sent"
    : state.lastCallUsage ? `Last ${est}${formatUsd(state.lastCallUsage.costUsd)} · #${state.stepCount}`
    : state.stepCount > 0 ? `Trigger #${state.stepCount}` : "Idle (local watch)";
  dynamicEqDetail.textContent = state.phase === "feathering"
    ? `Morphing ${state.lastBandCount} ${state.lastBandCount === 1 ? "band" : "bands"}`
    : state.stepCount === 0 ? "Standby"
    : state.lastHold ? "Holding contour"
    : `${state.lastBandCount} ${state.lastBandCount === 1 ? "band" : "bands"} active`;
  dynamicEqSub.textContent = `${(state.fadeMs / 1_000).toFixed(1)}s S-curve`;
  dynamicProgressFill.style.width = `${Math.round(Math.max(0, Math.min(1, state.changeScore)) * 100)}%`;
}

async function runDynamic(name: string, value?: unknown) {
  try {
    renderDynamic(await window.resonance.dynamic.invoke(name, value));
  } catch (error) {
    dynamicPanel.dataset.phase = "error";
    dynamicStatus.textContent = String((error as Error).message ?? error)
      .replace(/^Error invoking remote method '[^']+': Error: /, "");
    void window.resonance.dynamic.invoke("state").then(state => {
      dynamicEnabled.checked = state.enabled;
      dynamicSensitivity.value = state.sensitivity;
      dynamicFade.value = String(state.fadeMs);
      dynamicStep.disabled = state.phase === "analyzing";
    }).catch(() => {});
  }
}

dynamicEnabled.onchange = () => { void runDynamic("configure", { enabled: dynamicEnabled.checked }); };
dynamicSensitivity.onchange = () => { void runDynamic("configure", { sensitivity: dynamicSensitivity.value }); };
dynamicFade.onchange = () => { void runDynamic("configure", { fadeMs: Number(dynamicFade.value) }); };
dynamicStep.onclick = () => { void runDynamic("step"); };

output.onchange = () => { if (output.value) void run("selectOutput", output.value); };
preset.onchange = () => { void run("selectPreset", preset.value); };
route.onclick = () => {
  if (active) void run(active.enablingEQ || active.route.mode === "active" ? "stop" : "enable");
};
bypass.onchange = () => { void run("bypass", bypass.checked); };
spaceRoom.onchange = () => {
  const room = spaceRoom.value as Space["room"];
  void changeSpace(room, spaceRooms[room].amount);
};
spaceAmount.oninput = () => { spaceValue.value = spaceAmount.value + "%"; };
spaceAmount.onchange = () => { void changeSpace(spaceRoom.value as Space["room"], spaceAmount.valueAsNumber); };
access.onchange = () => { void run("agentAccess", access.checked); };
spotifyAccess.onchange = () => { void run("spotifyAccess", spotifyAccess.checked); };
spotifySharing.onchange = () => { void run("spotifySharing", spotifySharing.checked); };
spotifyTrack.onclick = () => { void run("openSpotify"); };
byId("spotify-previous").onclick = () => { void run("spotifyTransport", "previous"); };
spotifyToggle.onclick = () => { void run("spotifyTransport", "toggle"); };
byId("spotify-next").onclick = () => { void run("spotifyTransport", "next"); };
copy.onclick = () => { void run("copyMcp"); };
songForm.onsubmit = async event => {
  event.preventDefault();
  if (await run("shareSong", { title: songTitle.value.trim(), artist: songArtist.value.trim() })) songForm.reset();
};
clearSong.onclick = async () => { if (await run("clearSong")) songForm.reset(); };
preamp.onchange = () => { void edit(preset => { preset.preamp_db = preamp.valueAsNumber; }); };
function editBand<K extends keyof Filter>(field: K, value: Filter[K]) {
  const index = selectedBand;
  if (!active?.working.filters[index]) return;
  void edit(draft => { draft.filters[index][field] = value; });
}
bandFilter.onchange = () => editBand("type", bandFilter.value as Filter["type"]);
bandChannel.onchange = () => editBand("channels", bandChannel.value as Filter["channels"]);
bandFrequency.onchange = () => editBand("frequency_hz", bandFrequency.valueAsNumber);
bandGain.onchange = () => editBand("gain_db", bandGain.valueAsNumber);
bandQ.onchange = () => editBand("q", bandQ.valueAsNumber);
removeBand.onclick = async () => {
  const index = selectedBand;
  const focused = document.activeElement === removeBand;
  if (await edit(draft => { draft.filters.splice(index, 1); }) && focused &&
      (document.activeElement === removeBand || document.activeElement === document.body)) {
    if (bands.rows.length) selectBand(selectedBand, true);
    else add.focus();
  }
};
undo.onclick = () => { void run("undo"); };
byId("restore").onclick = () => { void run("restore"); };
add.onclick = async () => {
  if (!active) return;
  setEqualizerCollapsed(false);
  const index = active.working.filters.length;
  if (await edit(draft => { draft.filters.push(filter("peak", 1000, 0, 1)); })) {
    selectBand(index);
    bands.rows[index]?.scrollIntoView({ block: "nearest" });
    bandFrequency.focus();
  }
};
importSignature.onclick = () => { void run("importSignature"); };
byId("import").onclick = () => { void run("import"); };
byId("export").onclick = () => { void run("export"); };
async function comparePreview(enabled: boolean) {
  if (active?.preview) {
    await run("setPreviewEnabled", { previewId: active.preview.id, enabled });
    if (active) renderPreview(active);
  }
}
previewEnabled.onchange = () => { if (previewEnabled.checked) void comparePreview(true); };
previewWorking.onchange = () => { if (previewWorking.checked) void comparePreview(false); };
previewMatchLoudness.onchange = () => { void run("matchPreviewLoudness", previewMatchLoudness.checked); };
byId("end-preview").onclick = () => { if (active?.preview) void run("dismiss", active.preview.id); };
save.onclick = savePreview.onclick = event => {
  if (!active) return;
  if (!active.preview) setEqualizerCollapsed(false);
  saveTrigger = event.currentTarget as HTMLButtonElement;
  savePreviewId = active.preview?.id ?? null;
  saveReferenceId = active.baseline.id;
  (active.preview ? previewPanel : equalizerContent).append(saveForm);
  saveForm.hidden = false;
  const source = active.preview?.kind === "preset" ? active.preview.preset : active.working;
  presetName.value = source.name === "Flat" ? "" : source.name;
  presetName.select();
  presetName.focus();
};
byId("cancel-save").onclick = () => closeSave(true);
saveForm.onkeydown = event => {
  if (event.key !== "Escape") return;
  event.preventDefault();
  closeSave(true);
};
saveForm.onsubmit = async event => {
  event.preventDefault();
  if (await run("savePreset", { name: presetName.value, previewId: savePreviewId }) && !saveForm.hidden) closeSave(true);
};

setupAudition(window.resonance.audition);
const renderFeedback = setupChat(window.resonance.chat);
window.resonance.subscribe(render);
window.resonance.subscribeSignal(frame => plot.updateSignal(frame));
window.resonance.subscribeSpotify(renderSpotify);
window.resonance.dynamic.subscribe(renderDynamic);
void window.resonance.spotify().then(renderSpotify).catch(() => {});
void window.resonance.dynamic.invoke("state").then(renderDynamic).catch(() => {});
window.resonance.snapshot().then(render).catch(error => setNotice(String(error), true));
