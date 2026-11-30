import { auditionRate, auditionSeconds } from "./audition-dsp.js";
import { loadAudioFile, preparePlayback, type AuditionPlayer } from "./audition-player.js";
import type { TrialInput, TrialSetup, TrialVote } from "./trials.js";

export interface AuditionBridge {
  start(clip: TrialInput): Promise<TrialSetup>;
  record(vote: TrialVote): Promise<void>;
  cancel(id: string): Promise<void>;
  exportResults(): Promise<boolean>;
}

export function setupAudition(bridge: AuditionBridge) {
  const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
  const file = element<HTMLInputElement>("audition-file");
  const start = element<HTMLButtonElement>("audition-start");
  const startAt = element<HTMLInputElement>("audition-start-at");
  const shams = element<HTMLInputElement>("audition-shams");
  const setup = element("audition-setup");
  const controls = element("audition-controls");
  const play = element<HTMLButtonElement>("audition-play");
  const rewind = element<HTMLButtonElement>("audition-rewind");
  const a = element<HTMLButtonElement>("audition-a");
  const b = element<HTMLButtonElement>("audition-b");
  const progress = element<HTMLProgressElement>("audition-progress");
  const volume = element<HTMLInputElement>("audition-volume");
  const level = element<HTMLOutputElement>("audition-level");
  const vote = element<HTMLFormElement>("audition-vote");
  const choice = element<HTMLSelectElement>("audition-choice");
  const comfort = element<HTMLSelectElement>("audition-comfort");
  const record = element<HTMLButtonElement>("audition-record");
  const cancel = element<HTMLButtonElement>("audition-cancel");
  const exportButton = element<HTMLButtonElement>("audition-export");
  const info = element("audition-info");
  const clipLabel = element("audition-clip");
  let clip: Awaited<ReturnType<typeof loadAudioFile>> | undefined;
  let trial: { id: string; player: AuditionPlayer } | undefined;
  let pending = false;
  let frame = 0;

  function report(text: string, error = false) {
    info.classList.toggle("error", error);
    info.textContent = text;
  }

  function reportError(error: unknown) {
    report((error as Error).message.replace(/^Error invoking remote method '[^']+': Error: /, ""), true);
  }

  function updatePlayback() {
    cancelAnimationFrame(frame);
    const player = trial?.player;
    if (!player) return;
    play.textContent = player.playing ? "Pause" : "Play";
    a.setAttribute("aria-pressed", String(player.selected === 0));
    b.setAttribute("aria-pressed", String(player.selected === 1));
    progress.value = player.position;
    record.disabled = pending || player.listenedSeconds.some(seconds => seconds === 0);
    if (player.playing) frame = requestAnimationFrame(updatePlayback);
  }

  function update() {
    const active = trial !== undefined;
    file.disabled = pending || active;
    start.disabled = !clip || pending;
    setup.hidden = active || !clip;
    controls.hidden = !active;
    record.disabled = pending;
    cancel.disabled = pending;
    play.disabled = pending;
    rewind.disabled = pending;
    exportButton.disabled = pending || active;
    updatePlayback();
  }

  function clearTrial() {
    trial?.player.close();
    trial = undefined;
  }

  file.onchange = async () => {
    const selected = file.files?.[0];
    if (!selected || pending || trial) return;
    pending = true;
    clip = undefined;
    report("Opening local audio…");
    update();
    try {
      clip = await loadAudioFile(selected);
      const duration = clip.audio.duration;
      clipLabel.textContent = clip.name + " · " + duration.toFixed(1) + " s";
      startAt.value = "0";
      startAt.max = String(Math.max(0, Math.floor((duration - 0.5) * 10) / 10));
      report("Compare up to " + auditionSeconds + " seconds through the system default output.");
    } catch (error) {
      reportError(error);
    } finally {
      pending = false;
      file.value = "";
      update();
    }
  };

  start.onclick = async () => {
    if (!clip || pending || trial) return;
    const offsetFrames = Math.round(startAt.valueAsNumber * auditionRate);
    if (!startAt.reportValidity() || !Number.isFinite(offsetFrames)) return;
    pending = true;
    update();
    report("Preparing the two listening samples…");
    const input = {
      fileKey: clip.key, offsetFrames, includeShams: shams.checked,
      frames: Math.min(auditionSeconds * auditionRate, clip.audio.length - offsetFrames),
    };
    let started: TrialSetup | undefined;
    try {
      started = await bridge.start(input);
      const player = await preparePlayback(clip.audio, input, started);
      trial = { id: started.id, player };
      player.onEnded = updatePlayback;
      progress.max = player.duration;
      progress.value = 0;
      volume.value = String(player.levelDb);
      level.value = player.levelDb + " dB";
      vote.reset();
      report("Samples matched by estimated loudness. Play both A and B before saving.");
    } catch (error) {
      if (started) {
        try { await bridge.cancel(started.id); } catch { /* A renderer restart clears pending trials. */ }
      }
      reportError(error);
    } finally {
      pending = false;
      update();
      if (trial) play.focus();
    }
  };

  play.onclick = async () => {
    const player = trial?.player;
    if (!player) return;
    if (player.playing) player.pause();
    else {
      play.disabled = true;
      try { await player.play(); } catch (error) { reportError(error); }
      finally { play.disabled = pending; }
    }
    updatePlayback();
  };

  rewind.onclick = () => { trial?.player.rewind(); updatePlayback(); };
  a.onclick = () => { trial?.player.select(0); updatePlayback(); };
  b.onclick = () => { trial?.player.select(1); updatePlayback(); };
  volume.oninput = () => {
    trial?.player.setVolume(volume.valueAsNumber);
    level.value = volume.value + " dB";
  };

  vote.onsubmit = async event => {
    event.preventDefault();
    if (!trial || pending) return;
    pending = true;
    trial.player.pause();
    update();
    try {
      await bridge.record({
        id: trial.id, choice: choice.value as TrialVote["choice"], comfort: comfort.value as TrialVote["comfort"],
        attenuationDb: trial.player.attenuationDb, listenedSeconds: trial.player.listenedSeconds,
        playbackDb: trial.player.levelDb,
      });
      clearTrial();
      report("Result saved. Start another trial when ready.");
    } catch (error) {
      reportError(error);
    } finally {
      pending = false;
      update();
      if (!trial) start.focus();
    }
  };

  cancel.onclick = async () => {
    if (!trial || pending) return;
    pending = true;
    trial.player.pause();
    update();
    try {
      await bridge.cancel(trial.id);
      clearTrial();
      report("Trial canceled.");
    } catch (error) {
      reportError(error);
    } finally {
      pending = false;
      update();
      if (!trial) start.focus();
    }
  };

  exportButton.onclick = async () => {
    if (pending || trial) return;
    pending = true;
    update();
    try {
      if (await bridge.exportResults()) report("Listening results exported.");
    } catch (error) {
      reportError(error);
    } finally {
      pending = false;
      update();
    }
  };

  document.addEventListener("visibilitychange", () => {
    if (document.hidden) {
      trial?.player.pause();
      updatePlayback();
    }
  });
  update();
}
