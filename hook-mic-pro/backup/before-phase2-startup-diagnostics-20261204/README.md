# HOOK MIC PRO
### NGUYEN NGOC THIEN — All-in-One Real-time Audio Engine & Voice Changer

---

## Install (Chrome Extension)

1. Open Chrome, then navigate to `chrome://extensions`
2. Enable **Developer Mode** (top right)
3. Click **Load unpacked**
4. Select the `hook-mic-pro/` folder
5. Click the HOOK MIC PRO icon in your toolbar

---

## Current status

The existing Panel and AudioWorklet are reused by a new Electron desktop
architecture. The Windows x64 installer and portable targets are configured;
runtime smoke tests and physical-microphone validation remain separate
requirements. The AudioWorklet produces an in-app stream, not a Windows
recording device, and cannot be selected in Discord, OBS, Zoom, or other desktop
applications.

| Module | Status |
|---|---|
| Audio Engine (AudioWorklet) | Lifecycle handling and live L/R meters implemented; browser/hardware runtime verification still required |
| Gain / Noise Gate / Compressor / Limiter | Implemented in the worklet |
| 15 voice preset definitions | Present; pitch uses a dual-head delay shifter; formant is a broad fixed-band spectral-envelope approximation |
| Effects / 10-band EQ | Implemented with independent left/right filter and effect state; hardware listening tests remain necessary |
| Soundboard / visualizer / hotkeys | Existing UI and source modules retained |
| System virtual microphone | Not implemented |
| Electron desktop / Windows x64 packages | Installer and portable artifacts build; packaged startup is not yet verified |
| Driver | Not implemented |

---

## Electron desktop

The desktop shell loads the existing Panel, applies a restricted preload API,
and runs the localhost Native Host as an Electron utility process. The renderer
uses `contextIsolation`, sandboxing, and disabled Node.js integration. The
pairing token is stored with Electron `safeStorage`; the Native Host remains a
PCM receiver/diagnostic service, not a microphone endpoint.

Once `electron/main.js` starts, diagnostics are written to `startup.log` inside
Electron's `userData` directory. They include startup milestones, resolved
resources, preload/load errors, renderer console errors, crashes, and Host
status; pairing tokens and audio data are redacted. The Native Host is not
spawned until the user starts the Audio Bridge, so it is not a prerequisite for
creating the app window.

Development and Windows x64 packaging:

```powershell
npm install
npm run dev
npm test
npm run build:win
```

For development DevTools, run `HOOKMIC_DEBUG=1 npm run dev` from a shell that
sets that environment variable. On PowerShell, use
`$env:HOOKMIC_DEBUG='1'; npm run dev`.

The build command creates `HOOK MIC PRO SETUP.exe` and
`HOOK MIC PRO PORTABLE.exe` in `dist\`.
Packaged users do not need to install Chrome or Node.js. The current build is
unsigned; Windows may show an unknown-publisher warning. Build success does not
prove that the packaged application runs correctly on every Windows release.
The installer and portable artifacts were built on Windows 10 Enterprise LTSC
build 17763, and their packaged resources were inspected. Previous portable
and unpacked launches produced no visible window. The latest instrumented
unpacked launch also produced no window and did not create `startup.log` in the
configured or checked default user-data locations. The failure therefore
appears to happen before the Main Process logging checkpoint; the cause remains
undetermined. Packaged startup, microphone permissions, and packaged Native
Host lifecycle are unverified. No physical microphone, Discord, or OBS test
has been performed.

The Panel continues to support the Chrome-extension development path described
below. Electron builds reuse the same Audio Engine, DSP, Diagnostics, presets,
and A/B recording UI.

---

## Native audio bridge

The Panel can stream processed, interleaved stereo Float32 PCM to the authenticated
localhost receiver in `native/`. See [native/README.md](./native/README.md) for
setup and test instructions. The receiver only validates and meters PCM; it does
not play audio or create/install a Windows microphone endpoint. Desktop apps
cannot select this bridge as a microphone.

## Diagnostics and physical microphone check

The **Diagnostics** tab displays live AudioContext/worklet/device states, track
format, stereo levels, input clipping and silence indicators, bridge queue/drop
counters, Native Host packet counters, reconnects, and packet timing. **Test
Physical Mic** captures real input through the current AudioWorklet for 1.5
seconds; it is not a synthetic test. **Copy Debug Report** copies state and
error metadata only, never audio samples or pairing tokens.

### Manual Chrome and real-microphone validation

Automated tests cannot prove that a physical microphone or a specific Chrome
installation is working. Run these checks on the target computer and record the
results as manual hardware testing:

1. Start the Native Host as described in [native/README.md](./native/README.md).
   Copy its pairing token into the Audio Bridge tab and connect. Confirm the
   status is connected before continuing.
2. Open Diagnostics, choose a physical input in the Microphone tab, and press
   **Start Engine**. Approve Chrome's microphone permission prompt. Speak into
   the microphone and confirm the input L/R meters change; the Native Host
   packet count and output peaks should also update.
3. In Diagnostics, press **Test Physical Mic**. This samples live AudioWorklet
   meters for 1.5 seconds and reports levels; it does not save audio.
4. With the engine running, press **Record A/B Test** and speak for a few
   seconds. The recording ends automatically after 10 seconds or can be stopped
   earlier. Use the Original and Processed players to compare. Recording is
   opt-in, local to the current tab, not uploaded, and not copied into the
   diagnostics report. Clear it when finished.
5. Change among Original, Deep Voice, High Pitch, Robot, Demon Voice,
   Chipmunk, Radio Voice, and the remaining presets. Repeat short A/B recordings
   as needed; compare the processed recording and observe the bridge meters.
   Check EQ, gate, compressor, pitch/formant, and other effects separately.
6. For stability, run the engine and bridge for at least 10 minutes. Note
   dropped/lost packets, clipping, stale metrics, and buffer/backpressure
   counters. Stop and start the engine several times, change the input device,
   and stop/restart the Native Host; confirm bridge reconnect and live meters.
7. Copy the Debug Report after a failure. It contains diagnostic state and
   error metadata, not audio or the pairing token. Include the Chrome version,
   operating system, selected input device, and whether the microphone was
   physically tested when reporting results.

Audio playback in the A/B players happens only after the user presses a player
control. The capture graph itself is not routed to speakers. The Native Host is
only a localhost PCM receiver/meter, not a virtual microphone. Discord, OBS,
Zoom, and other desktop applications cannot select HOOK MIC PRO as an input.

The latency display reports worklet DSP/package time, WebSocket enqueue time,
and packet-to-Host timing. Its input-window-to-Host estimate adds the 1024-frame
packet window, measured DSP/package and local transport time, plus the latest
WebSocket send enqueue time (which may be from a neighboring packet). It does
**not** include microphone, driver, browser capture, or operating-system
latency, so it is not a microphone-to-output measurement.

## Developer checks

Run `npm test` from the project root. Unit tests use generated samples and mock
browser APIs. The bridge integration test starts a real local Node.js Host and
WebSocket, but feeds generated samples through the Worklet. These checks do not replace
manual Chrome testing with a physical microphone, subjective audio-quality
evaluation, target-hardware performance measurement, or Discord/OBS testing.

---

## MADE BY NGUYEN NGOC THIEN
