# HOOK MIC PRO — Microphone Permission Flow

**Date:** 2026-12-04  
**Scope:** Electron/Chromium consent, microphone capture status, and Windows Settings guidance.

## Findings

- The previous Main Process permission request handler returned `true` for trusted audio requests without asking the user. This silently granted Electron/Chromium permission.
- The previous Diagnostics field combined permission state and successful capture into `Granted (capture succeeded)`, obscuring the distinction between consent and an active capture.
- Windows desktop-app microphone privacy is not directly queryable by this Electron app. A Windows per-app prompt is not guaranteed for traditional desktop apps; the global desktop-app access control is managed in Windows Privacy Settings.
- `navigator.permissions.query()` does not initiate capture or display a prompt.

## Implemented behavior

1. App startup only queries the Electron permission manager; it does not call `getUserMedia()` or start capture.
2. The existing Start action calls `AudioEngine.start()`, which calls `getUserMedia()`. For a trusted audio-only request without a saved grant, the Main Process displays an explicit native Electron consent dialog.
3. Choosing **Allow** stores the app consent under Electron `userData`. Later capture requests do not show the consent dialog again. Choosing **Don't allow** rejects that request and displays Denied; a later user-initiated Start can ask again.
4. The app consent and capture result are displayed separately. If capture is denied, Diagnostics explains that Electron cannot determine whether the cause was app consent or Windows privacy, and exposes a fixed, validated IPC action to open `ms-settings:privacy-microphone`.
5. The Settings IPC accepts no renderer-provided URL and validates the sender. No permission is granted by the Settings action.

## Popup behavior and limits

- **Electron app consent dialog:** expected on the first user-initiated Start when no saved grant exists; not at application launch. After an explicit Allow is saved, it is not shown again.
- **After app consent is denied:** the current capture is rejected and Diagnostics shows Denied. Starting again is a new user request and may show the consent dialog again.
- **Windows desktop-app privacy:** Windows 10 may deny capture without showing a per-app dialog. The app cannot reliably tell this apart from another `NotAllowedError`; the user can open Settings and enable desktop-app access.
- The consent UI is an Electron native dialog controlled by the app; it is not claimed to be a Windows system permission dialog.

## Verification

| Check | Result |
|---|---|
| Microphone permission manager, explicit Allow/Deny, persisted grant, retry after denial, and untrusted/video rejection | PASS — simulated tests |
| AudioEngine requesting/denied/granted status regression | PASS — automated tests |
| Permission status and Windows Settings IPC sender/argument validation | PASS — automated tests |
| Preload allowlist and invalid permission response handling | PASS — automated tests |
| Device enumeration/query does not start capture | PASS — automated test |
| Focused permission/IPC/preload/device/audio regression set | PASS — 40/40 tests |
| JavaScript syntax checks for changed runtime/test files | PASS |
| Actual native consent dialog appearance on Windows 10 | NOT TESTED |
| Windows Privacy Settings launch and actual policy-denied capture | NOT TESTED |
| Physical microphone capture after consent | NOT TESTED |
| Installer/Portable build | NOT RUN during initial permission verification; the NSIS build is recorded below. |

Automated tests use fake Electron handlers and fake media streams; they are not hardware or visual runtime verification. No microphone capture was started, no Windows setting was changed, and the EXE was not launched.

## NSIS build follow-up — 2026-12-04

The Bridge integration test intermittently consumed the Native Host's first 0-frame heartbeat as if it were the PCM result. Its listener now waits for the expected received-frame threshold, then retains the exact 1024-frame assertion. The Electron-origin test was moved out of another test's body so it runs and cleans up independently. No Bridge or Native Host implementation was changed.

| Check | Result |
|---|---|
| Full `npm test` | PASS — 62 passed, 0 failed, 0 cancelled |
| Isolated Bridge/Native Host tests | PASS — 4/4 |
| Windows x64 NSIS build | PASS — electron-builder 26.18.1, Electron 45.6.1, 3m 14.497s |
| Installer | `dist\HOOK MIC PRO SETUP.exe`, 121,753,692 bytes (116.11 MiB) |
| SHA-256 | `CF4A949C627C60B7E17A21067C061AC704A7FA9E4821AEAA8C76B430088578DB` |
| Authenticode | NotSigned; no signing certificate configured |
| Permission sources in `app.asar` | PASS — `electron/microphone-permission.js`, `electron/main.js`, `electron/ipc-handlers.js`, `electron/preload.js`, `panel/app.js`, and `panel/index.html` all present and byte-identical to source |
| Application launch / permission runtime | NOT TESTED — app was not launched; no microphone capture or recording occurred |

This package build does not verify that the consent dialog appears or that Windows grants microphone access.
