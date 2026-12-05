# HOOK MIC PRO — Local Audio Bridge

This Native Host accepts already-processed PCM from the HOOK MIC PRO Panel and
reports per-channel levels. It does **not** play audio to an output device, install
a driver, or create a Windows microphone endpoint.

## Electron desktop

From the project root, run `npm install` and `npm run dev`. The Electron Main
Process starts this Host on demand, passes the encrypted-at-rest pairing token
to it, monitors its actual process state, and requests a clean shutdown when
the app exits. Do not start a second Host manually while the desktop app is
running; both use `127.0.0.1:9876`.

The desktop origin (`file://`) is accepted only when Electron sets
`HOOKMIC_ELECTRON_MODE=1`; normal extension-origin checks remain enabled for
the Chrome development path. In Electron, the token is protected with
`safeStorage` in the app's user-data directory. Packaged builds include the
Host and its `ws` dependency, so end users do not need Node.js.

The desktop host process and websocket have automated lifecycle/integration
coverage. This is not a physical-microphone, Windows endpoint, Discord, or OBS
test.

## Run on Windows

1. Install Node.js 18 or later for this developer-stage host.
2. Open PowerShell in this `native` folder and run `npm install`.
3. Run `npm start`. The terminal prints the localhost address and pairing token.
4. In Chrome, reload the unpacked extension, open HOOK MIC PRO, and select
   **Audio Bridge**.
5. Paste the token and select **Connect**. Start the microphone engine from the
   **Mic** tab. The bridge reports stereo levels and packet counters only after it
   receives processed AudioWorklet packets. The **Diagnostics** tab also reports
   queue pressure, packet gaps, and timing samples.
6. Select **Disconnect** to stop streaming. Stop the separately running Host
   with Ctrl+C when finished.

The host binds only to `127.0.0.1:9876`. It accepts a Chrome extension origin,
requires a random 256-bit pairing token, validates stereo interleaved Float32
little-endian packets, and caps packet size. The token is stored under the current
Windows user's `%LOCALAPPDATA%\Hook Mic Pro\bridge-token` so a running Panel can
reconnect after a Host restart. Treat it as a secret; delete that file to revoke
the current token. The Panel keeps the pasted token in memory only.

## Audio protocol

AudioWorklet processes and limits the microphone signal first, then transfers
1024-frame packets at the active AudioContext sample rate. Each binary WebSocket
message has a 20-byte little-endian diagnostic header (sequence number, packet
creation wall-clock timestamp, measured Worklet DSP time, and packet packaging
time), followed by interleaved `[L, R]` Float32 PCM. The Panel bounds queued
WebSocket data and drops whole packets under backpressure rather than blocking
the audio thread. Native Host checks format and reports frame count, packet
gaps, peak, and RMS independently for left and right. It does not convert the
stream to mono or open a speaker/output device.

`packet-to-Host transport` is the elapsed local wall-clock time from packet
creation to Host receipt. `input-window-to-Host estimate` adds the packet's
1024-frame duration to that value. These measurements exclude physical
microphone/driver/browser capture latency and are not end-to-end microphone
latency. The Panel's input-window-to-Host display adds the most recent local
WebSocket send enqueue duration; that enqueue duration is not a network
round-trip measurement and may correspond to a neighboring packet.

## Checks and limitations

Run `npm test` here or all three suites with
`node --test ..\tests\audio-engine.test.js ..\tests\audio-bridge.test.js ..\tests\device-manager.test.js`.
Unit tests use generated signals and mocked browser APIs. The bridge integration
test starts a real local Node.js Host process and WebSocket connection, but feeds
generated test tones through the AudioWorklet; it is not a physical-microphone
test.

This bridge is a local PCM receiver/diagnostic path only. There is no system
virtual microphone driver, no output endpoint, and no Discord/OBS/Zoom routing.
