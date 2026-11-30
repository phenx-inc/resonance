# Resonance

Resonance is an Electron desktop EQ editor with a native macOS system audio backend. The first build covers stereo parametric EQ, saved headphone references, and bounded tuning previews from a local MCP client.

## Run

On macOS 14.2 or newer, install Node.js 22.12 or newer and Xcode or Swift 6 command-line tools. Run these commands from the project directory.

```sh
npm ci
npm run bundle:mac
open dist/Resonance.app
```

The bundle is ad-hoc signed for local use. EQ starts automatically when Resonance opens and detects audio on the current output. Selecting a device in **Output** switches macOS playback and starts EQ for that device. Play a local file and allow system audio recording if macOS asks. **Disable EQ** releases the system tap for the current session so playback goes directly to the selected device.

For macOS development with `npm start`, run `npm run build:audio` first to compile the native helper.

Use **Reference preset** to choose a headphone tuning or a flat starting point. **Frequency spectrum** overlays live output levels with the EQ response on a shared frequency axis. Teal marks boosted bands and coral marks cuts. Move the pointer or use the arrow keys to inspect filter gain and the difference from the saved preset. The chart shows preamp separately from filter gain.

Use **Bypass EQ** to audition the unfiltered signal and **Restore reference** to revert the working curve. Presets are stored locally and can be imported or exported as Resonance JSON. The Status Pro X software preset approximates the onboard tuning and is intended for use with onboard EQ disabled.

On Windows and Linux, `npm start` opens the preset editor and local listening tools. System audio routing is implemented for macOS. Windows and Linux audio backends require separate work.

## Agent previews

Turn on **Enable local MCP**, copy the configuration into a compatible MCP client, and keep Resonance running. The client needs Node.js on its executable path. `get_current_eq` returns a context revision. `propose_track_eq` validates filter-only adjustments, and `apply_eq` with mode `preview` asks the listener to accept a temporary preview in the app. `restore_reference` clears the working changes. Turning MCP off revokes access and ends the active agent preview.

The app handles the audio locally. The MCP CLI receives EQ and output settings over an owner-only socket on macOS and Linux. It does not receive PCM, track metadata, system volume controls, or API credentials.

## Blind listening trials

Choose a reference preset. Edit an EQ band or approve an agent preview, then open **Blind listening** and select a local mono or stereo audio file up to five minutes and 128 MB. Pick a start time and run the trial. Playback goes to the system default output and stops any Resonance system-wide routing for the trial.

The app renders up to 20 seconds of the same clip for both arms and switches between them on one playback clock. It randomizes the labels and matches their estimated loudness by attenuation using 48 kHz K-weighted RMS. **Include occasional identical pairs** makes roughly one in five trials compare the reference with itself. [ITU-R BS.1770 K-weighting coefficients](https://www.itu.int/rec/R-REC-BS.1770-5-202311-I/en)

Play both samples and record your preference and optional comfort rating. Results include the EQ settings, clip offset, listening durations, and a local file fingerprint. **Export results** reveals the A/B assignments and writes the completed trials as JSON. The source audio and filenames stay out of the results file.

## Verify

```sh
npm test
cc -std=c11 -O2 -I Sources/ResonanceDSP/include Sources/ResonanceDSP/dsp.c tests/dsp.c -framework CoreAudio -o build/dsp-test
./build/dsp-test
```

The hardware compatibility check still needs real playback on the target Mac and DAC. Resonance anchors a private system tap to the selected output stream when both stereo channels share a stream. The tap and playback can use Float32, Float64, or signed 16-, 24-, or 32-bit PCM at the selected output’s sample rate. For multichannel devices it uses the preferred stereo pair. [Core Audio device channel configuration](https://developer.apple.com/documentation/coreaudio/audiohardwaredevice?language=ob_3)

Automatic song-aware adaptation remains a separate milestone.
