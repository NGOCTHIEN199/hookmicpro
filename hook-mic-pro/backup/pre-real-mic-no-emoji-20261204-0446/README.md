# ⚡ HOOK MIC PRO
### NGUYEN NGOC THIEN — All-in-One Real-time Audio Engine & Voice Changer

---

## Install (Chrome Extension)

1. Open Chrome → `chrome://extensions`
2. Enable **Developer Mode** (top right)
3. Click **Load unpacked**
4. Select the `hook-mic-pro/` folder
5. Click the ⚡ icon in your toolbar

---

## Current status

This repository is a Chrome extension prototype, not a standalone Windows desktop
application. The AudioWorklet produces an in-page `MediaStream`; it is not a
Windows recording device and cannot be selected in Discord, OBS, Zoom, or other
desktop applications.

| Module | Status |
|---|---|
| Audio Engine (AudioWorklet) | Lifecycle handling and live L/R meters implemented; browser/hardware runtime verification still required |
| Gain / Noise Gate / Compressor / Limiter | Implemented in the worklet |
| 15 voice preset definitions | Present; pitch uses a dual-head delay shifter; formant is a broad fixed-band spectral-envelope approximation |
| Effects / 10-band EQ | Implemented with independent left/right filter and effect state; hardware listening tests remain necessary |
| Soundboard / visualizer / hotkeys | UI and source modules present |
| System virtual microphone | Not implemented |
| Electron EXE / installer / driver | Not implemented |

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

The latency display reports worklet DSP/package time, WebSocket enqueue time,
and packet-to-Host timing. Its input-window-to-Host estimate adds the 1024-frame
packet window, measured DSP/package and local transport time, plus the latest
WebSocket send enqueue time (which may be from a neighboring packet). It does
**not** include microphone, driver, browser capture, or operating-system
latency, so it is not a microphone-to-output measurement.

## Developer checks

Run `node --test tests\audio-engine.test.js tests\audio-bridge.test.js tests\device-manager.test.js`
from the project root. Unit tests use generated samples and mock browser APIs.
The bridge integration test starts a real local Node.js Host and WebSocket,
but feeds generated samples through the Worklet. These checks do not replace
manual Chrome testing with a physical microphone, subjective audio-quality
evaluation, target-hardware performance measurement, or Discord/OBS testing.

---

## MADE BY NGUYEN NGOC THIEN
