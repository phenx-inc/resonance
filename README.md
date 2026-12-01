<p align="center">
  <img src="desktop/static/resonance.png" width="96" height="96" alt="Resonance icon" />
</p>

<h1 align="center">Resonance</h1>

<p align="center">
  <strong>System-wide parametric EQ, room reverb, and event-driven AI audio tuning for macOS.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/macOS-14.2%2B-111824?style=flat-square&logo=apple&logoColor=3ef2c8" alt="macOS 14.2+" />
  <img src="https://img.shields.io/badge/Node.js-22.12%2B-111824?style=flat-square&logo=nodedotjs&logoColor=3ef2c8" alt="Node.js 22.12+" />
  <img src="https://img.shields.io/badge/Swift-6.0-111824?style=flat-square&logo=swift&logoColor=a78bfa" alt="Swift 6" />
  <img src="https://img.shields.io/badge/License-MIT-111824?style=flat-square&color=3ef2c8" alt="MIT License" />
</p>

<p align="center">
  <img src="docs/screenshots/hero-dynamic-eq.png" alt="Resonance live frequency spectrum, feathered EQ transition animation, and Dynamic AI EQ pipeline" width="100%" />
</p>

---

## Overview

Resonance combines a native Core Audio system tap and lock-free C DSP engine with an Electron studio interface. It shapes all audio routed to your selected DAC or headphones with up to 24 stereo/per-channel biquad filters, FDN room reverb (**Space**), loudness-matched A/B previews, blind listening trials, and an optional AI listening assistant powered by your own OpenAI or Claude API key—plus a local MCP server for external clients.

## Features

- **Native macOS System-Wide Audio Engine** — Captures system output via a private Core Audio process tap (`Float32`, `Float64`, or 16/24/32-bit PCM at 32–384 kHz) with automatic preamp headroom (`≥ 1 dB`) and sample-accurate raised-cosine crossfades.
- **24-Band Parametric EQ & Room Space** — Bell, low-shelf, and high-shelf filters (`-18` to `+12 dB`, Q `0.3–6`, stereo or per-channel L/R), paired with **Chamber** and **Grand Hall** 4-line Hadamard FDN room reverb.
- **Live Spectrum & Morph Animations** — Mirrored 56-band FFT output analyzer overlaid with the EQ response curve, animated morph sweep, fading directional adjustment arrows, and peak/RMS stereo meters.
- **Event-Driven Dynamic AI EQ** — Continuously monitors a rolling pre-EQ 8-band spectral signature locally (de-embedded from active EQ so it never oscillates), confirms sustained musical section changes or track transitions, feathers EQ moves smoothly (`1.5s / 2.8s / 4.5s` S-curve), and displays live token & USD cost tracking.
- **Headphone Signatures & In-App Listening Assistant** — Built-in acoustic profiles (`Edition XS`, `Status Pro X`, `AirPods Pro 3`, `B&W Px8`), custom Squiglink / AutoEQ `.txt`/`.csv` frequency-response import (**Import FR**), full-preset visibility, loudness-matched live **Working audio vs. AI preview** comparison, optional web search with citations, and local preference memory.
- **Blind Listening Trials** — Level-matched (`ITU-R BS.1770` K-weighted RMS) randomized A/B comparison on local audio clips with optional sham pairs and JSON export.
- **Local MCP Server** — Exposes EQ reading, preset inspection, full/delta EQ proposals, and Space previews over stdio + owner-only Unix domain socket.

---

## Screenshots

### AI Listening Assistant & Live Preview Comparison
Compare presets against headphone measurements, audition loudness-matched full EQ curves or deltas, and track live session API cost.

<p align="center">
  <img src="docs/screenshots/assistant-chat.png" alt="Resonance Listening Assistant drawer beside the live frequency spectrum" width="100%" />
</p>

### Collapsible Parametric Equalizer & Band Inspector
Keep the Equalizer collapsed for a focused workspace or expand it for full 24-band control, preset import/export, and custom Squiglink/AutoEQ frequency-response import.

<p align="center">
  <img src="docs/screenshots/equalizer-expanded.png" alt="Resonance expanded Equalizer band table and inspector" width="100%" />
</p>

---

## Installation

### Requirements

- **macOS 14.2 or newer** (for system-wide Core Audio routing)
- **Node.js 22.12 or newer**
- **Xcode or Swift 6 Command Line Tools** (`xcode-select --install`)

> Windows and Linux can run `npm start` to use the preset editor, chat tools, and blind listening trials, while system-wide audio routing is currently implemented for macOS.

### Build and Run the macOS App

```bash
git clone https://github.com/phenx-inc/resonance.git
cd resonance
npm ci
npm run bundle:mac
open dist/Resonance.app
```

The app bundle is ad-hoc signed for local use.

1. **System Audio Recording permission:** On first launch, play audio and allow macOS **System Audio Recording** when prompted so Resonance can attach its private tap to the selected output device.
2. **Select an output:** Choose your DAC or headphones under **Output**. Resonance switches macOS playback and starts routing automatically. Click **Disable processing** at any time to release the tap and play directly to the device.

### Development Mode

```bash
npm ci
npm run build:audio
npm start
```

---

## Configuration & Usage

### In-App Listening Assistant & Dynamic AI EQ

1. Open **Settings**, choose **OpenAI** or **Claude**, enter your API key, and click **Save settings** to load available models.
2. Select a model and save. API keys are encrypted locally using the macOS Keychain via Electron’s `safeStorage`.
3. Click the floating chat button to open the **Listening assistant**, or enable **Auto-detect** in the **Dynamic AI EQ** panel:
   - **Auto-detect** watches the live pre-EQ spectrum locally and only triggers the LLM on sustained musical shifts (configurable **Sensitive**, **Balanced**, or **Subtle** thresholds) or track/preset changes.
   - Hover over the cost pill in **Dynamic AI EQ** or **Listening assistant** to inspect exact input, cached, and output token counts and estimated session USD cost.
   - Click **Adapt now** for an immediate feathered adjustment, or **Save preview** to keep any contour you like as a preset.

### Importing Custom Headphone Measurements

Expand **Equalizer** and click **Import FR** to load any two-column frequency-response measurement file (`.txt` or `.csv` exported from Squiglink, AutoEQ, or REW). Resonance normalizes the curve to 1 kHz and shares its octave-band summary with the assistant for that headphone profile.

### Local MCP Integration

Local MCP is enabled by default under **Connections**. Click **Copy MCP configuration** and paste it into your MCP client while Resonance is running. Available tools include:

- `get_listening_context` — Shared song metadata, headphone signature, active reference, available presets with full curves, and recent blind trials.
- `get_current_eq` / `get_output_device` / `list_presets` — Inspect active EQ, headroom, Space, and all presets with net curves.
- `recommend_preset` — Preview an existing preset immediately.
- `propose_track_eq` / `propose_full_eq` / `propose_space` — Stage delta EQ, full replacement EQ, or Space changes, applied via `apply_eq` in `preview` mode.
- `cancel_preview` / `restore_reference` — Dismiss a preview or revert to the saved reference.

### Spotify Now Playing (Optional)

On macOS, **Show Spotify** under **Connections** reads playback via macOS Automation (`osascript`). Allow the macOS Automation prompt if shown. You can also enter a song title and artist manually under **Connections** if you use another player.

### Blind Listening Trials

Select a reference preset, make an EQ/Space edit or apply an AI preview, then expand **Blind listening** and pick a local audio file (mono or stereo, up to 5 minutes / 128 MB). Resonance renders both arms offline, randomizes A/B labels, level-matches them via 48 kHz K-weighted RMS attenuation, and records your votes locally with JSON export.

---

## Architecture

```text
Sources/
  ResonanceDSP/        Lock-free C11 biquad EQ, FDN Space reverb, raised-cosine crossfader, Core Audio PCM router
  ResonanceAudio/      Swift 6 helper binary managing private Core Audio taps & JSON-RPC stdio control
desktop/
  eq.ts                Biquad synthesis, headroom preamp, K-weighted loudness estimation, curve summaries
  spectral-tracker.ts  Rolling 8-band pre-EQ spectral analyzer (de-embeds active EQ)
  dynamic-eq.ts        Event-driven musical section-change detector & feather scheduler
  headphone-profiles.ts Built-in headphone acoustic profiles & Squiglink/AutoEQ FR parser
  usage-cost.ts        Token usage & USD cost estimator for OpenAI and Claude
  controller.ts        Audio routing state machine, loudness-matched live A/B, presets, MCP handlers
  chat.ts              Listening assistant, tool execution, listening memory, feedback history
  signal-view.ts       60 FPS Canvas spectrum analyzer, morph sweep, and animated directional arrows
  main.ts / renderer.ts Electron main process, IPC bridge, and UI controller
scripts/
  build-audio.mjs      Compiles the Swift/C native helper
  bundle-mac.mjs       Packages and ad-hoc signs dist/Resonance.app
```

---

## Testing

Run the TypeScript build and Node unit test suite:

```bash
npm test
```

Compile and run the native C DSP test suite (macOS):

```bash
cc -std=c11 -O2 -I Sources/ResonanceDSP/include Sources/ResonanceDSP/dsp.c tests/dsp.c -framework CoreAudio -o build/dsp-test
./build/dsp-test
```

---

## License

Released under the [MIT License](LICENSE).
