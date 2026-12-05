# HOOK MIC PRO
### NGUYEN NGOC THIEN — All-in-One Real-time Audio Engine & Voice Changer

---

## Windows desktop application

Build/install the Electron Windows x64 application with `npm run build:win`.
The NSIS installer is configured for a per-machine installation under the
standard Windows installation location. Installation may request administrator
approval; the running application itself does not require elevation. The
portable target is also produced. Neither package includes VB-Audio Virtual
Cable or any third-party audio driver.

The Panel continues to support the browser development path where available;
this is not the recommended way to provide system-wide routing.

---

## Current status

The Electron desktop app reuses the existing Panel, AudioWorklet, and DSP. It
routes the post-DSP `MediaStreamDestination` stream to a selected Windows
playback endpoint using Chromium's `HTMLAudioElement.setSinkId()`. Select
`CABLE Input (VB-Audio Virtual Cable)` for playback; Windows applications
receive it from the separate `CABLE Output` recording endpoint.

The app does not create its own Windows recording endpoint. Endpoint presence
and renderer playback state do not prove physical loopback or reception in
Discord, OBS, or another application. That end-to-end hardware check remains
unverified. VB-Audio Virtual Cable must be installed manually from its official
website.

| Module | Status |
|---|---|
| Audio Engine (AudioWorklet) | Lifecycle handling and live L/R meters implemented; browser/hardware runtime verification still required |
| Gain / Noise Gate / Compressor / Limiter | Implemented in the worklet |
| 15 voice preset definitions | Present; pitch uses a dual-head delay shifter; formant is a broad fixed-band spectral-envelope approximation |
| Effects / 10-band EQ | Implemented with independent left/right filter and effect state; hardware listening tests remain necessary |
| Soundboard / visualizer / hotkeys | Existing UI and source modules retained |
| Processed output device routing | `HTMLAudioElement.setSinkId()` uses the post-DSP stream; physical loopback remains unverified |
| VB-CABLE endpoints | Playback/recording endpoint detection and selection are implemented; an installed driver is required |
| Tray / Windows startup | Tray controls and per-user startup preference are implemented; startup never begins capture |
| Installer | NSIS is configured for per-machine installation and an optional VB-CABLE notice; new package build must be verified |
| Driver | HOOK MIC PRO does not implement, bundle, or install a driver |

---

## Electron desktop

The desktop shell loads the existing Panel, applies a restricted preload API,
and runs the localhost Native Host as an Electron utility process only when the
user starts the Audio Bridge. The renderer uses `contextIsolation`, sandboxing,
and disabled Node.js integration. The pairing token is stored with Electron
`safeStorage`; each Host requests an available local port to avoid collisions
between Windows user sessions. The Host remains a PCM receiver/diagnostic
service and is separate from the VB-CABLE playback path.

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
`HOOK MIC PRO PORTABLE.exe` in `dist\`. Packaged users do not need to install
Chrome or Node.js. The current build is unsigned; Windows may show an
unknown-publisher warning. Build success does not prove that the packaged
application runs correctly on every Windows release. The target includes
Windows 10 LTSC 2019 x64 (build 17763), but audio routing and installer behavior
must be tested on each target system. No physical microphone, cable loopback,
Discord, or OBS reception test is claimed.

### External startup diagnosis

`tools\diagnose-electron-startup.ps1` writes local diagnostics under
`%LOCALAPPDATA%\HOOK MIC PRO\StartupDiagnostics`, independently of Electron's
`userData` logger. Without `-Run`, it only inspects the unpacked executable and
its expected resources. It never launches an executable by default. After
review and approval, `-Run` starts only the unpacked app with Chromium logging
enabled, observes it for 30 seconds, and does not terminate a process that
remains active. The script does not install anything, access the microphone,
change Defender settings, or make network requests. Windows security may still
evaluate or submit files independently. Do not click any capture control during
a controlled run. Do not proceed if Windows displays a Defender, SmartScreen,
or other security warning; do not bypass the warning. The `-Run` launch phase
has not been executed; the default static-only mode was validated.

Electron builds reuse the same Audio Engine, DSP, Diagnostics, presets, and
A/B recording UI. Closing the window hides the app to the system tray; use the
tray's Exit action to stop the Native Host and quit. Tray Start is an explicit
user action and does not run on application launch. Start with Windows is a
per-user setting and opens the app without starting microphone capture.

---

## Native audio bridge

The Panel can stream processed, interleaved stereo Float32 PCM to the authenticated
localhost receiver in `native/`. See [native/README.md](./native/README.md) for
setup and test instructions. The receiver only validates and meters PCM; it does
not play audio or create/install a Windows microphone endpoint. Desktop apps
cannot select this bridge as a microphone.

## Processed output device

The Microphone tab can route the post-DSP `MediaStreamDestination` stream to a
Windows playback endpoint using Chromium's `HTMLAudioElement.setSinkId()`.
Output devices are refreshed on device-change events, and the selected device
is saved in Panel settings. When present and no saved choice exists, the Panel
prefers `CABLE Input (VB-Audio Virtual Cable)`; otherwise it uses the system
default output. Local monitoring remains a separate AudioContext path and is
suppressed when it would duplicate playback through the default output.

VB-Audio Virtual Cable is an external dependency. HOOK MIC PRO does not bundle,
download, install, or redistribute its driver. Install it manually from
<https://vb-audio.com/Cable/>, restart or refresh the device list, select
**CABLE Input** as the processed output, then select **CABLE Output** as the
microphone in Discord or OBS. The installer only checks for active Windows
endpoints and can open the official site at the user's request. Diagnostics
report endpoint detection, renderer playback state, and pre-device DSP levels;
they cannot prove hardware loopback or reception by another application.
Physical cable, Discord, and OBS testing has not been performed.

## Diagnostics and physical microphone check

The **Diagnostics** tab displays live AudioContext/worklet/device states, track
format, stereo levels, input clipping and silence indicators, bridge queue/drop
counters, Native Host packet counters, reconnects, and packet timing. **Test
Physical Mic** captures real input through the current AudioWorklet for 1.5
seconds; it is not a synthetic test. **Copy Debug Report** copies state and
error metadata only, never audio samples or pairing tokens.

Chromium may hide microphone names before capture permission is granted.
Enumerating devices never prompts for access. After a user starts capture
successfully, HOOK MIC PRO refreshes the device list and can use the live input
track's reported label and device ID if `enumerateDevices()` still omits them.
If capture is denied, it keeps the device name unknown and does not retry or
start capture automatically.

### Manual Windows and real-microphone validation

Automated tests cannot prove that a physical microphone or a specific Chrome
installation is working. Run these checks on the target computer and record the
results as manual hardware testing:

1. Install VB-Audio Virtual Cable manually from its official site if it is not
   installed. Confirm Windows lists both **CABLE Input** under playback and
   **CABLE Output** under recording. Do not change the Windows default device.
2. Open the HOOK MIC PRO desktop app, choose a physical input in the Microphone
   tab, and press **Start Microphone**. Approve the microphone request if
   Windows/Electron presents one. Speak into
   the microphone and confirm the input L/R meters change; the Native Host
   counters are unrelated unless the user explicitly connects the Audio Bridge.
3. Select **CABLE Input** in Processed System Output and confirm the output
   status indicates renderer playback. In Discord or OBS, select
   **CABLE Output** and verify that the processed voice is actually received.
   This external-app check is the proof of end-to-end routing; device detection
   and an output meter alone are not.
4. In Diagnostics, press **Test Physical Mic**. This samples live AudioWorklet
   meters for 1.5 seconds and reports levels; it does not save audio.
5. With the engine running, press **Record A/B Test** and speak for a few
   seconds. The recording ends automatically after 10 seconds or can be stopped
   earlier. Use the Original and Processed players to compare. Recording is
   opt-in, local to the current tab, not uploaded, and not copied into the
   diagnostics report. Clear it when finished.
6. Change among Original, Deep Voice, High Pitch, Robot, Demon Voice,
   Chipmunk, Radio Voice, and the remaining presets. Repeat short A/B recordings
   as needed; compare the processed recording and observe the bridge meters.
   Check EQ, gate, compressor, pitch/formant, and other effects separately.
7. If bridge diagnostics are needed, explicitly start the Audio Bridge from its
   tab. For stability, run the engine and bridge for at least 10 minutes. Note
   dropped/lost packets, clipping, stale metrics, and buffer/backpressure
   counters. Stop and start the engine several times, change the input device,
   and stop/restart the Native Host; confirm bridge reconnect and live meters.
8. Copy the Debug Report after a failure. It contains diagnostic state and
   error metadata, not audio or the pairing token. Include the Chrome version,
   operating system, selected input device, and whether the microphone was
   physically tested when reporting results.

Audio playback in the A/B players happens only after the user presses a player
control. The processed microphone graph is routed to the selected output device
only while the Audio Engine is running; local monitoring is a separate optional
path. The Native Host is an optional localhost PCM receiver/meter, not a
virtual microphone.

The latency display reports worklet DSP/package time, WebSocket enqueue time,
and packet-to-Host timing. Its input-window-to-Host estimate adds the 1024-frame
packet window, measured DSP/package and local transport time, plus the latest
WebSocket send enqueue time (which may be from a neighboring packet). It does
**not** include microphone, driver, browser capture, or operating-system
latency, so it is not a microphone-to-output measurement.

## Developer checks

Run `npm test` from the project root. Unit tests use generated samples and mock
browser APIs. The bridge integration test starts a real local Node.js Host and
WebSocket, but feeds generated samples through the Worklet. These checks do not
replace manual Windows testing with a physical microphone, subjective
audio-quality evaluation, target-hardware performance measurement, or
Discord/OBS testing.

---

## MADE BY NGUYEN NGOC THIEN
