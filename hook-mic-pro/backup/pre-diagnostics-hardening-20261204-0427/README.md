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
| Audio Engine (AudioWorklet) | Prototype; requires runtime verification |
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

## Developer checks

Run `node --test tests\audio-engine.test.js` from the project root and `npm test`
from `native\`. These use generated test tones and mock browser audio APIs; they
do not verify physical microphone capture, subjective voice quality, CPU headroom
on target hardware, or a Windows driver.

---

## MADE BY NGUYEN NGOC THIEN
