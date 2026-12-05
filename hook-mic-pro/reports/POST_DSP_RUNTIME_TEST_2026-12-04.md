# HOOK MIC PRO — Post-DSP Runtime Test

**Captured:** 2026-12-04 06:41 (+07:00)  
**Environment:** Windows x64; unpacked Electron build  
**Important:** Input state below was supplied by the user. It was not independently read from the live Panel in this session. No capture was started, stopped, or restarted by the test operator.

## Results

| Area | Result | Evidence |
|---|---|---|
| Microphone permission / capture | PASS — user-reported | User reports permission `Granted`, Cirrus Logic CS4208 capture successful, live input track, running AudioContext, ready AudioWorklet, and nonzero input peak/RMS. Exact meter values were not available to this session. |
| Audio graph wiring | PASS — static source review only | `AudioEngine` connects the physical source to the input analyser and Worklet; Worklet output connects to the post-DSP analyser and processed `MediaStreamDestination`. This does not prove runtime node health. |
| Post-DSP output level | FAIL — user-reported | User reports output peak/RMS at 0%. No live numerical output meter could be independently read. |
| Gain / mute / noise gate state | NOT TESTED | Current runtime values were unavailable. Zero post-DSP output may result from mute, zero gain, or input below the configured gate threshold; the cause is not confirmed. |
| Mute UI synchronization | FAIL — source-level finding | `applyCurrentSettings()` applies the saved `muted` setting to the engine but does not restore the `micMute` checkbox and Home mute label. A saved mute can therefore be active while the UI appears unmuted. This is a possible cause, not proof of the current zero output. |
| Physical speaker monitoring | NOT TESTED | The engine initializes `monitorGain` to 0. This intentionally prevents processed audio from reaching the Windows default playback device unless Mic Monitor is enabled. It is separate from the processed stream and post-DSP meter. |
| Audio Bridge / localhost listener | FAIL — observed | `Get-NetTCPConnection -LocalPort 9876` returned no listener or connection. The user also reports Bridge disconnected and Host not connected. |
| Native Host startup through the Panel | NOT TESTED | No Host start was attempted. The current Panel controls were not exposed by the UI accessibility provider, and its screenshot capture failed; no shell-based bypass was used. |
| Pairing token / WebSocket authentication | NOT TESTED | No authenticated connection was established. No token was read or logged. |
| PCM stereo interleaved at Host | NOT TESTED | User reports 0 packets sent/received. No Host packet was observed. |
| Soundboard / Visualizer with real signal | NOT TESTED | No playback was started. The Visualizer could not be verified against a live signal. |
| Start/Stop and device removal | NOT TESTED | Capture was left untouched to avoid stopping or restarting the user’s live session. |
| Windows virtual microphone endpoint | NOT TESTED in this run | Host PCM and a localhost listener would not prove a Windows microphone endpoint. No driver was installed and no endpoint was created. |

## Runtime and source evidence

- The user reports live input, but no exact input/output peaks, RMS, sample rate, or channel count were available for independent capture.
- Local port `9876` had no listener at the time checked.
- The latest existing `startup.log` records Electron 45.6.1 x64 and a successful Panel load at approximately 06:37 (+07:00). The Native Host manager was created with `hostStarted: false`; the log does not show a subsequent Host start.
- Source routing reviewed:
  - physical input → input analyser → AudioWorklet;
  - AudioWorklet output → post-DSP analyser and processed `MediaStreamDestination`;
  - post-DSP analyser → monitor gain (default 0) → `AudioContext.destination`;
  - Worklet meters are calculated from the processed samples after mute, gain, gate, effects, compressor, and limiter.
- Therefore, a zero post-DSP meter is distinct from the default-zero physical monitor gain. Current mute, gain, and gate values are required to identify the cause.
- The app accessibility tree exposed only a disabled legacy web-area container; screen capture failed with a GraphicsCaptureItem interop error. The Bridge button could not be safely activated through the app UI.

## Safety

No microphone capture changes, recording, driver installation, Windows default-device changes, VB-Audio Cable/VoiceMeeter use, or audio transmission to another application were performed. The live capture state reported by the user was not stopped or restarted.

## Required continuation

Keep the current capture running. In the Panel, verify the mute toggle and input gain/noise-gate controls, then enable Bridge using its normal **Start and Connect** control. Once Host is actually connected and the Worklet acknowledges its PCM format, Diagnostics should show packet counts and Host-side L/R peaks. Stop capture only with the Panel Stop control when finished.

## Follow-up implementation and automated verification

The reported zero post-DSP level could not be tied to a specific runtime setting in this session: live Engine and AudioWorklet settings were not independently available. Changes below add observable evidence for a subsequent user-driven runtime check; they do not claim that the hardware silence issue is resolved.

### Changes

- `panel/app.js` now restores the Mute checkbox, Home icon, and label from the Engine's effective saved setting during `applyCurrentSettings()`. User toggles update the same controls from Engine state.
- `audio/audio-engine.js` exposes the configured Engine settings separately from settings acknowledged by the running AudioWorklet, reports graph-node presence and records Worklet meter/diagnostic messages. It only requests a Worklet snapshot while the Engine is already running; it does not start, stop, or restart capture.
- `audio/audio-worklet-processor.js` reports its applied DSP settings on request and meters signal after mute/gain, after the noise gate, before the final limiter, and at final processed output. The stage meters are measured from Worklet samples, not synthesized values.
- `panel/index.html` and `panel/style.css` add DSP state, stage meters, and a compact Engine-vs-Worklet settings view.
- Added `panel/mute-state.js` and focused tests; added stage-meter and Worklet-acknowledgement tests in `tests/audio-engine.test.js`. The test command in `package.json` includes the new Mute test.

### Verification

| Check | Result | Evidence |
|---|---|---|
| Focused Engine/Worklet/Mute tests | PASS | 25/25 tests passed with `node --test tests/audio-engine.test.js tests/mute-state.test.js`. Includes nonzero stereo stage measurements, mute/gate attenuation, and applied-settings acknowledgement. |
| Changed JavaScript syntax | PASS | `node --check` passed for `audio/audio-engine.js`, `audio/audio-worklet-processor.js`, `panel/app.js`, `panel/mute-state.js`, and `tests/audio-engine.test.js`. |
| Full automated suite | PASS | `npm test`: 55/55 passed, 0 failed. These are automated/unit/integration tests, not physical-device verification. |
| Live microphone and post-DSP signal | NOT TESTED in this follow-up | No UI session was operated and no capture was started, stopped, or restarted. |
| Runtime mute/gain/gate values and stage levels | NOT TESTED in this follow-up | The new diagnostics need to be observed in the live Panel while the user-controlled capture is running. |
| Native Host, authenticated Bridge, real PCM packets | NOT TESTED in this follow-up | No Host or Bridge was started; packet counts from tests are simulated integration-test traffic. |
| Installer / Portable build | NOT RUN | No packaging changes were requested or needed. |

### Current conclusion

The saved-Mute UI mismatch is corrected in source and covered by tests. The original zero-output root cause remains **unconfirmed**; the stage meters and Worklet-acknowledged settings now provide the evidence needed to distinguish mute/zero gain, gate attenuation, downstream DSP changes, and final output behavior during a user-authorized live check. No hardware PASS is claimed.

## Diagnostics visibility follow-up — 2026-12-04 11:54 (+07:00)

### Finding: the running unpacked build is stale

- The running HOOK MIC PRO processes were observed with executable path `dist\win-unpacked\HOOK MIC PRO.exe`; the main process started at 11:52:59 (+07:00). No process was restarted or stopped.
- Electron Main loads `panel\index.html` from `app.getAppPath()`. For this unpacked packaged build, renderer resources are read from `dist\win-unpacked\resources\app.asar`, not directly from the workspace source directory.
- The workspace Diagnostics source files were modified at approximately 06:47–06:48 (+07:00), while `app.asar` was last written at 05:37 (+07:00). Static extraction confirmed the current ASAR does not contain `diagAfterGain`, `afterGainPeakL`, or `audioWorkletApplied`; the corresponding workspace files do contain the UI and meter fields.
- Therefore this running package cannot render the newer fields. This is a package freshness issue, not missing markup in current workspace source. The current Main code's `loadFile(panelPath)` path and the app.asar contents were inspected statically; the running renderer's in-memory source was not queried through DevTools.

### State and update path

- AudioWorklet posts a meter message every 256 processed frames. Its message includes input, after-mute/gain, after-gate, pre-limiter, and final output peak/RMS values.
- `AudioEngine.workletNode.port.onmessage` replaces `this.meters` for each meter message and emits both `meters` and `diagnostics`. The Panel's `engine.on('meters')` handler calls `updateDiagnostics()` on each received meter window.
- Runtime Mute/Gain/Gate settings are not sent through Electron IPC. The path is AudioWorklet `MessagePort` → AudioEngine state snapshot → Panel renderer. The Panel requests the Worklet-applied settings snapshot every 500 ms only while `engine.running`; it does not start or restart capture.
- Current workspace `panel/index.html` contains the fields, and `panel/app.js` updates them. No additional UI change was required. The stale ASAR must be rebuilt and the app relaunched before those workspace changes can appear in the packaged Panel; neither was done, per the no-build/no-restart constraint.

### Verification

| Check | Result | Evidence |
|---|---|---|
| Current source markup and update bindings | PASS | Source contains runtime mute/gain/gate, after gain/mute, after gate, pre-limiter, and output peak/RMS IDs with corresponding renderer updates. |
| Current unpacked ASAR contains the new fields | FAIL — stale package | ASAR extraction reports all relevant field tokens absent; its modification time predates the changed sources. |
| Meter propagation regression test | PASS | Repeated Worklet meter messages replace the Engine diagnostic snapshot and reach listeners: 1/1 test. |
| Diagnostics UI binding regression test | PASS | Required diagnostic IDs and renderer update references are present: 1/1 test. |
| Full automated suite | FAIL | 57 tests: 55 passed, 1 failed, 1 cancelled. The unrelated `tests/audio-bridge.test.js` integration test received a metrics event with `framesReceived=0` instead of 1024 (`0 !== 1024`); its nested Electron-origin test was cancelled with the parent. This task did not modify Bridge or Host behavior. |
| JavaScript syntax checks | PASS | Changed test and the involved Engine, Worklet, and Panel JavaScript passed `node --check`. |
| Live capture, meter display after package update | NOT TESTED | No capture controls or app windows were touched. |

No DSP changes, EXE build, Host launch, capture restart/stop, or recording occurred. The reported input/output figures remain user-provided; the post-DSP zero has not been diagnosed at runtime.
