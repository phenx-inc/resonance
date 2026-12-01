import type { ChatResponse, ChatSettings } from "./chat.js";
import type { Citation, Provider, SearchActivity } from "./chat-provider.js";
import { spaceOff, spaceRooms } from "./eq.js";
import type { FeedbackPrompt, LikedTuning } from "./listening-feedback.js";
import { formatUsd } from "./usage-cost.js";

export interface ChatBridge {
  invoke(name: string, value?: unknown): Promise<unknown>;
  progress(callback: (message: string) => void): () => void;
}

const labels = { openai: "OpenAI", claude: "Claude" } as const;

function element<T extends HTMLElement>(id: string) {
  const result = document.getElementById(id);
  if (!result) throw new Error("Missing chat control " + id);
  return result as T;
}

function errorText(error: unknown) {
  return String((error as Error).message ?? error).replace(/^Error invoking remote method '[^']+': Error: /, "");
}

export function setupChat(bridge: ChatBridge) {
  const workspace = element("audio-workspace");
  const drawer = element("chat-drawer");
  const toggle = element<HTMLButtonElement>("chat-toggle");
  const drawerTitle = element("chat-title");
  const settingsPage = element("settings-page");
  const log = element("chat-log");
  const empty = element("chat-empty");
  const composer = element<HTMLFormElement>("chat-form");
  const message = element<HTMLTextAreaElement>("chat-message");
  const send = element<HTMLButtonElement>("chat-send");
  const stop = element<HTMLButtonElement>("chat-stop");
  const newChat = element<HTMLButtonElement>("chat-new");
  const chatStatus = element("chat-progress");
  const modelLabel = element("chat-model-label");
  const chatCost = element("chat-cost");
  const configure = element("chat-settings");
  const accountForm = element<HTMLFormElement>("chat-account-form");
  const provider = element<HTMLSelectElement>("chat-provider");
  const key = element<HTMLInputElement>("chat-key");
  const model = element<HTMLSelectElement>("chat-model");
  const reloadModels = element<HTMLButtonElement>("chat-refresh-models");
  const removeKey = element<HTMLButtonElement>("chat-remove-key");
  const accountStatus = element("chat-account-status");
  const memoryForm = element<HTMLFormElement>("chat-memory-form");
  const memoryField = element<HTMLTextAreaElement>("chat-memory");
  const memoryStatus = element("chat-memory-status");
  const likedHistory = element("liked-history");
  const likedList = element("liked-tunings");
  const feedbackCard = element("tuning-feedback");
  const audioFeedbackSlot = element("audio-feedback-slot");
  const chatFeedbackSlot = element("chat-feedback-slot");
  const feedbackSong = element("tuning-feedback-song");
  const feedbackAnnouncement = element("tuning-feedback-announcement");
  const feedbackStatus = element("tuning-feedback-status");
  const feedbackLike = element<HTMLButtonElement>("tuning-like");
  const feedbackSkip = element<HTMLButtonElement>("tuning-skip");
  const feedbackConfirmation = element("tuning-confirmation");
  let settings: ChatSettings | undefined;
  let pending = false;
  let saving = false;
  let memoryDirty = false;
  let displayedLikes = "";
  let feedback: FeedbackPrompt | null = null;
  let feedbackPending = false;
  let confirmationTimer: number | undefined;

  function status(target: HTMLElement, text: string, error = false) {
    target.textContent = text;
    target.classList.toggle("error", error);
    if (target === chatStatus) target.hidden = !text;
  }

  function setChatOpen(open: boolean) {
    workspace.toggleAttribute("data-chat-open", open);
    drawer.inert = !open;
    toggle.setAttribute("aria-expanded", String(open));
    const slot = open ? chatFeedbackSlot : audioFeedbackSlot;
    if (feedbackCard.parentElement !== slot) slot.append(feedbackCard, feedbackConfirmation);
    chatFeedbackSlot.hidden = !open;
    if (open) log.scrollTop = log.scrollHeight;
  }

  function showPage(page: "audio" | "settings") {
    workspace.hidden = page !== "audio";
    settingsPage.hidden = page !== "settings";
    if (workspace.hidden) setChatOpen(false);
    for (const button of document.querySelectorAll<HTMLButtonElement>(".app-nav [data-page]")) {
      if (button.dataset.page === page) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
    }
  }

  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-page]")) {
    button.onclick = () => {
      if (button.dataset.page === "settings") {
        showPage("settings");
        element("settings-title").focus();
      } else {
        showPage("audio");
      }
    };
  }

  function closeChat() {
    setChatOpen(false);
    toggle.focus({ preventScroll: true });
  }

  toggle.onclick = () => {
    if (!drawer.inert) {
      closeChat();
      return;
    }
    showPage("audio");
    setChatOpen(true);
    (message.disabled ? drawerTitle : message).focus({ preventScroll: true });
  };
  element<HTMLButtonElement>("chat-close").onclick = closeChat;
  document.addEventListener("keydown", event => {
    if (event.key === "Escape" && !event.defaultPrevented && !event.isComposing && !drawer.inert) {
      event.preventDefault();
      closeChat();
    }
  });

  function updateChat() {
    const active = settings?.provider;
    const account = active && settings?.accounts[active];
    const selected = account && account.models.find(item => item.id === account.model);
    const ready = !!account && account.configured && !!selected;
    modelLabel.textContent = ready ? labels[active] + " · " + selected.label : "Choose an API provider to start";
    modelLabel.title = modelLabel.textContent;
    const usage = settings?.sessionUsage;
    chatCost.hidden = !usage || usage.calls === 0;
    if (usage && usage.calls > 0) {
      const est = usage.estimated ? "~" : "";
      chatCost.textContent = `${est}${formatUsd(usage.costUsd)}`;
      chatCost.title = `Session chat cost: ${usage.inputTokens.toLocaleString()} in` +
        (usage.cachedInputTokens ? ` (${usage.cachedInputTokens.toLocaleString()} cached)` : "") +
        `, ${usage.outputTokens.toLocaleString()} out (${usage.calls} API ${usage.calls === 1 ? "round" : "rounds"})`;
    }
    configure.hidden = ready;
    message.disabled = pending;
    send.disabled = pending || !ready || !message.value.trim();
    stop.hidden = !pending;
    newChat.disabled = pending;
    composer.setAttribute("aria-busy", String(pending));
    drawer.toggleAttribute("data-replying", pending);
  }

  function updateProviderControls(selected?: string) {
    const account = settings?.accounts[provider.value as Provider];
    const saved = !!account?.configured;
    const models = account?.models ?? [];
    model.replaceChildren(...(models.length
      ? models.map(item => new Option(item.label, item.id))
      : [new Option("Connect a provider to load models", "")]));
    model.value = selected && models.some(item => item.id === selected) ? selected : account?.model ?? "";
    model.disabled = saving || !models.length;
    key.placeholder = saved ? "Key saved · enter a replacement" : "Enter an API key";
    reloadModels.disabled = saving || !saved;
    removeKey.disabled = saving || !saved;
  }

  function useSettings(next: ChatSettings, syncProvider = false) {
    settings = next;
    if (syncProvider) {
      provider.value = next.provider;
      updateProviderControls();
    }
    if (!memoryDirty) memoryField.value = next.memory;
    renderLikedTunings(next.likedTunings);
    updateChat();
  }

  function songName(song: FeedbackPrompt["song"]) {
    return song ? [song.title, song.artist].filter(Boolean).join(" · ") : "";
  }

  function renderLikedTunings(tunings: LikedTuning[]) {
    const key = tunings.map(item => item.id).join(" ");
    if (displayedLikes === key) return;
    displayedLikes = key;
    likedHistory.hidden = !tunings.length;
    likedList.replaceChildren(...tunings.map(({ song, preset, reference, effectivePreamp }) => {
      const details = document.createElement("details");
      details.className = "liked-tuning";
      const summary = document.createElement("summary");
      summary.textContent = songName(song) || "Session tuning";
      const context = document.createElement("p");
      context.textContent = [preset.profile, reference !== preset.profile ? reference : ""].filter(Boolean).join(" · ");
      const room = preset.space ?? spaceOff;
      const settings = document.createElement("p");
      settings.textContent = "Space " + spaceRooms[room.room].label + (room.room === "off" ? "" : " " + room.amount + "%") +
        " · Preamp " + effectivePreamp.toFixed(1) + " dB";
      details.append(summary, context, settings);
      const bands = preset.filters.filter(band => band.enabled && band.gain_db !== 0);
      const names = { peak: "Bell", low_shelf: "Low shelf", high_shelf: "High shelf" };
      if (bands.length) {
        const list = document.createElement("ul");
        for (const band of bands) {
          const item = document.createElement("li");
          item.textContent = `${names[band.type]} · ${band.frequency_hz} Hz · ${band.gain_db > 0 ? "+" : ""}${band.gain_db} dB · Q ${band.q}` +
            (band.channels === "both" ? "" : " · " + band.channels);
          list.append(item);
        }
        details.append(list);
      }
      return details;
    }));
  }

  function renderFeedback(next: FeedbackPrompt | null) {
    if (feedback?.id === next?.id) return;
    feedback = next;
    feedbackCard.hidden = !next;
    const song = songName(next?.song ?? null);
    feedbackSong.hidden = !song;
    feedbackSong.textContent = song;
    feedbackAnnouncement.textContent = next ? "How does this tuning sound?" + (song ? " " + song : "") : "";
    status(feedbackStatus, "");
  }

  async function voteFeedback(liked: boolean) {
    const id = feedback?.id;
    if (!id || feedbackPending) return;
    const hadFocus = feedbackCard.contains(document.activeElement);
    feedbackPending = feedbackLike.disabled = feedbackSkip.disabled = true;
    status(feedbackStatus, liked ? "Saving to listening memory…" : "");
    try {
      useSettings(await bridge.invoke("feedback", { id, liked }) as ChatSettings);
      if (feedback?.id === id) renderFeedback(null);
      if (liked) {
        feedbackConfirmation.hidden = false;
        window.clearTimeout(confirmationTimer);
        confirmationTimer = window.setTimeout(() => { feedbackConfirmation.hidden = true; }, 3_000);
      }
      if (hadFocus && document.activeElement === document.body) {
        (drawer.inert ? toggle : message.disabled ? drawerTitle : message).focus({ preventScroll: true });
      }
    } catch (error) {
      if (feedback?.id === id) status(feedbackStatus, errorText(error), true);
    } finally {
      feedbackPending = feedbackLike.disabled = feedbackSkip.disabled = false;
    }
  }

  feedbackLike.onclick = () => { void voteFeedback(true); };
  feedbackSkip.onclick = () => { void voteFeedback(false); };

  function addMessage(role: "user" | "assistant", text: string, citations: Citation[] = [], previewed = false,
                      search?: SearchActivity | null) {
    empty.hidden = true;
    const row = document.createElement("article");
    row.className = "chat-message " + role;
    const label = document.createElement("h3");
    label.className = "sr-only";
    label.textContent = role === "user" ? "You" : "Listening assistant";
    const body = document.createElement("p");
    const seen = new Map<string, number>();
    const locations = new Set<string>();
    let cursor = 0;
    for (const citation of [...citations].sort((a, b) => a.offset - b.offset)) {
      let offset = Math.min(text.length, Math.max(cursor, citation.offset));
      while (offset < text.length && /[a-z0-9]/i.test(text[offset - 1] ?? "") && /[a-z0-9]/i.test(text[offset])) offset++;
      const location = offset + " " + citation.url;
      if (locations.has(location)) continue;
      locations.add(location);
      body.append(document.createTextNode(text.slice(cursor, offset)));
      cursor = offset;
      const index = seen.get(citation.url) ?? seen.size + 1;
      seen.set(citation.url, index);
      const link = document.createElement("button");
      link.type = "button";
      link.className = "chat-citation";
      link.textContent = "[" + index + "]";
      link.title = citation.title;
      link.setAttribute("aria-label", "Open source " + index + ", " + citation.title);
      link.onclick = () => { void bridge.invoke("source", citation.url).catch(error => status(chatStatus, errorText(error), true)); };
      body.append(link);
    }
    body.append(document.createTextNode(text.slice(cursor)));
    row.append(label, body);
    if (search) {
      const summary = search.completed === search.attempted && search.completed ? `${search.completed} completed` :
        search.completed ? `${search.completed} of ${search.attempted} completed` :
        search.attempted ? "No completed searches" : "Unused";
      const activity = document.createElement(search.queries.length ? "details" : "div");
      activity.className = "chat-web-activity";
      const caption = document.createElement(search.queries.length ? "summary" : "span");
      caption.textContent = "Web search · " + summary;
      activity.append(caption);
      if (search.queries.length) {
        const queries = document.createElement("ul");
        for (const query of search.queries) {
          const item = document.createElement("li");
          item.textContent = query;
          queries.append(item);
        }
        activity.append(queries);
      }
      row.append(activity);
    }
    if (previewed) {
      const compare = document.createElement("button");
      compare.type = "button";
      compare.textContent = "Compare audio preview";
      compare.onclick = () => {
        if (window.matchMedia("(max-width: 700px)").matches) closeChat();
        const panel = document.getElementById("active-preview");
        if (panel && !panel.hidden) {
          panel.scrollIntoView({ block: "center" });
          element<HTMLInputElement>("preview-enabled").focus({ preventScroll: true });
        }
      };
      row.append(compare);
    }
    log.append(row);
    log.scrollTop = log.scrollHeight;
  }

  for (const button of document.querySelectorAll<HTMLButtonElement>("[data-prompt]")) {
    button.onclick = () => {
      if (pending) return;
      message.value = button.dataset.prompt ?? "";
      updateChat();
      message.focus();
    };
  }

  bridge.progress(text => { if (pending) status(chatStatus, text); });
  message.oninput = updateChat;
  message.onkeydown = event => {
    if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!send.disabled) composer.requestSubmit();
  };
  composer.onsubmit = async event => {
    event.preventDefault();
    const prompt = message.value.trim();
    if (!prompt || send.disabled) return;
    pending = true;
    addMessage("user", prompt);
    message.value = "";
    status(chatStatus, "Starting response…");
    updateChat();
    stop.focus({ preventScroll: true });
    try {
      const reply = await bridge.invoke("ask", {
        message: prompt, web: element<HTMLInputElement>("chat-web").checked,
        nowPlaying: element<HTMLInputElement>("chat-now-playing").checked,
      }) as ChatResponse;
      addMessage("assistant", reply.text, reply.citations, reply.previewed, reply.webSearch);
      useSettings(reply.settings);
      status(chatStatus, "");
    } catch (error) {
      status(chatStatus, errorText(error), true);
    } finally {
      const focusComposer = !drawer.inert && document.activeElement === stop;
      pending = false;
      stop.disabled = false;
      updateChat();
      if (focusComposer) message.focus({ preventScroll: true });
    }
  };

  stop.onclick = () => {
    stop.disabled = true;
    void bridge.invoke("cancel").catch(error => status(chatStatus, errorText(error), true));
  };
  newChat.onclick = async () => {
    try {
      await bridge.invoke("reset");
      log.replaceChildren(empty);
      empty.hidden = false;
      message.value = "";
      status(chatStatus, "");
      updateChat();
      if (!drawer.inert && document.activeElement === newChat) message.focus({ preventScroll: true });
    } catch (error) { status(chatStatus, errorText(error), true); }
  };

  provider.onchange = () => {
    key.value = "";
    status(accountStatus, "");
    updateProviderControls();
  };

  async function saveAccount(action: "save" | "refresh" | "remove") {
    if (saving) return;
    const value = { provider: provider.value, model: model.value, ...(action === "save" && key.value.trim() ? { key: key.value.trim() } : {}),
      ...(action === "refresh" ? { refresh: true } : {}), ...(action === "remove" ? { remove: true } : {}) };
    key.value = "";
    saving = true;
    for (const control of accountForm.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button")) {
      control.disabled = true;
    }
    status(accountStatus, action === "refresh" || "key" in value ? "Loading models…" : "Saving settings…");
    try {
      useSettings(await bridge.invoke("configure", value) as ChatSettings, true);
      status(accountStatus, action === "remove" ? "API key removed." : "Settings saved.");
    } catch (error) {
      status(accountStatus, errorText(error), true);
    } finally {
      saving = false;
      for (const control of accountForm.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLButtonElement>("input, select, button")) {
        control.disabled = false;
      }
      updateProviderControls();
    }
  }

  accountForm.onsubmit = event => { event.preventDefault(); void saveAccount("save"); };
  reloadModels.onclick = () => { void saveAccount("refresh"); };
  removeKey.onclick = () => { void saveAccount("remove"); };

  async function saveMemory(value: string) {
    try {
      memoryDirty = false;
      useSettings(await bridge.invoke("memory", value) as ChatSettings);
      status(memoryStatus, value.trim() ? "Listening memory saved." : "Listening memory cleared.");
    } catch (error) {
      memoryDirty = true;
      status(memoryStatus, errorText(error), true);
    }
  }

  memoryField.oninput = () => { memoryDirty = true; };
  memoryForm.onsubmit = event => { event.preventDefault(); void saveMemory(memoryField.value); };
  element<HTMLButtonElement>("chat-clear-memory").onclick = () => { void saveMemory(""); };
  const clearLiked = element<HTMLButtonElement>("chat-clear-liked");
  clearLiked.onclick = async () => {
    clearLiked.disabled = true;
    try {
      useSettings(await bridge.invoke("clearLikedTunings") as ChatSettings);
      status(memoryStatus, "Liked tuning history cleared.");
      memoryField.focus();
    } catch (error) { status(memoryStatus, errorText(error), true); }
    finally { clearLiked.disabled = false; }
  };

  updateChat();
  void bridge.invoke("settings").then(value => useSettings(value as ChatSettings, true))
    .catch(error => status(accountStatus, errorText(error), true));
  return renderFeedback;
}
