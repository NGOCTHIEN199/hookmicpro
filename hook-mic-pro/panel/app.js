// ============================================================
// HOOK MIC PRO — Main App Controller
// ============================================================

import { AudioEngine }   from '../audio/audio-engine.js';
import { AudioBridge }  from '../audio/audio-bridge.js';
import { VoiceChanger, VOICE_PRESETS } from '../audio/voice-changer.js';
import { Soundboard }    from '../audio/soundboard.js';
import {
  DeviceManager,
  detectVbAudioCableEndpoints,
  getPreferredOutputDevice
} from '../audio/device-manager.js';
import { Visualizer }    from '../audio/visualizer.js';
import { HotkeySystem, HOTKEY_ACTIONS } from '../audio/hotkeys.js';
import { VoicePresetToggle } from './voice-preset-toggle.js';
import { syncMuteControls } from './mute-state.js';
import { mergeSettings, readSettings } from './settings-storage.js';

// ── Core instances ────────────────────────────────────────
const engine      = new AudioEngine();
const audioBridge = new AudioBridge(engine);
const desktopApi  = window.hookMicDesktop || null;
const deviceMgr   = new DeviceManager();
let outputPreferenceExplicit = false;
let vbCableEndpoints = {
  playback: { status: 'unknown', device: null },
  recording: { status: 'unknown', device: null }
};
const hotkeys     = new HotkeySystem();
const visualizer  = new Visualizer();
let   voiceChanger = null;
let   soundboard   = null;
const voicePresetToggle = new VoicePresetToggle(key => {
  voiceChanger?.apply(key);
  updateVoicePresetUI(key);
});
document.getElementById('chooseAudioOutput').addEventListener('click', async event => {
  const chooseButton = event.currentTarget;
  if (typeof navigator.mediaDevices?.selectAudioOutput !== 'function') {
    const error = new Error('This Electron runtime does not support the output-device chooser.');
    recordDiagnosticError('Choose audio output', error);
    toast(error.message, 'error', 6000);
    return;
  }

  chooseButton.disabled = true;
  try {
    const selected = await navigator.mediaDevices.selectAudioOutput();
    if (!selected?.deviceId) throw new Error('The output chooser returned no device ID.');
    await refreshDevices();
    const outputSelect = document.getElementById('audioOutputSelect');
    if (![...outputSelect.options].some(option => option.value === selected.deviceId)) {
      throw new Error(
        `The selected output "${selected.label || selected.deviceId}" was not returned by device enumeration.`
      );
    }
    outputPreferenceExplicit = true;
    outputSelect.value = selected.deviceId;
    saveSettings({ outputDeviceId: selected.deviceId });
    const connected = await engine.setOutputDevice(selected.deviceId);
    updateOutputUI();
    if (!connected) {
      throw new Error(engine.getDiagnostics().output.error ||
        `Could not connect to ${selected.label || selected.deviceId}.`);
    }
  } catch (error) {
    recordDiagnosticError('Choose audio output', error);
    toast(`Could not choose audio output: ${error.message}`, 'error', 7000);
  } finally {
    chooseButton.disabled = false;
  }
});

document.getElementById('openSoundSettings').addEventListener('click', async () => {
  if (!desktopApi?.window?.openSoundSettings) {
    toast('Windows Sound Settings are available in the desktop app.', 'error');
    return;
  }
  try {
    await desktopApi.window.openSoundSettings();
  } catch (error) {
    recordDiagnosticError('Open Windows Sound Settings', error);
    toast(`Could not open Windows Sound Settings: ${error.message}`, 'error', 5000);
  }
});

document.getElementById('openVbAudioWebsite').addEventListener('click', async () => {
  if (!desktopApi?.window?.openVbAudioWebsite) {
    toast('Open https://vb-audio.com/Cable/ to download VB-CABLE.', 'info', 6000);
    return;
  }
  try {
    await desktopApi.window.openVbAudioWebsite();
  } catch (error) {
    recordDiagnosticError('Open VB-Audio download page', error);
    toast(`Could not open the VB-Audio website: ${error.message}`, 'error', 5000);
  }
});
const diagnosticErrors = [];
let deviceEnumerationStatus = {
  state: 'not-run',
  completedAt: null,
  inputCount: 0,
  labeledInputCount: 0,
  error: null
};
let latestHostMetrics = null;
let latestNativeHostStatus = { status: 'stopped', detail: 'Native Host has not been started.' };
let silentInputWindows = 0;
let totalMeterWindows = 0;
let lastMeterReceivedAt = 0;
let microphonePermission = 'unknown';
let recordingSession = null;
let recordingTimeout = null;
let recordingUrls = [];
let removeNativeHostStatusListener = null;
let removeTrayMicrophoneActionListener = null;

const presetIconIds = new Set(['mic', 'wave', 'activity', 'link', 'star', 'play', 'stop', 'trash', 'close']);
function iconMarkup(iconId, className = 'ui-icon') {
  const safeIconId = presetIconIds.has(iconId) ? iconId : 'activity';
  return `<svg class="${className}" aria-hidden="true"><use href="#icon-${safeIconId}"></use></svg>`;
}

function endpointDiagnosticLabel(endpoint) {
  const status = playbackStatusLabel(endpoint);
  return endpoint.device?.id ? `${status} (ID ${endpoint.device.id})` : status;
}

function playbackStatusLabel(endpoint) {
  return endpoint.status === 'detected'
    ? 'detected'
    : endpoint.status === 'unknown' ? 'unknown' : 'not detected';
}

if (desktopApi) {
  document.getElementById('bridgeTokenRow').hidden = true;
  document.getElementById('bridgeInstructions').textContent =
    'Connect starts the bundled localhost Native Host. Its pairing token is stored encrypted by Windows and is not shown in the Panel.';
  document.getElementById('bridgeConnect').textContent = 'Start and Connect';
} else {
  document.getElementById('diagOpenMicSettings').hidden = true;
}

// ── Settings storage ──────────────────────────────────────
function loadSettings() {
  return readSettings(localStorage);
}
function saveSettings(patch) {
  mergeSettings(localStorage, patch);
}

// ── Toast ─────────────────────────────────────────────────
function toast(msg, type = 'info', duration = 3000) {
  const el = document.createElement('div');
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById('toastContainer').appendChild(el);
  setTimeout(() => {
    el.style.animation = 'fadeOut .3s forwards';
    setTimeout(() => el.remove(), 300);
  }, duration);
}

// ── Ripple ────────────────────────────────────────────────
document.addEventListener('click', (e) => {
  const btn = e.target.closest('button');
  if (!btn) return;
  const r  = document.createElement('span');
  r.className = 'ripple';
  const rect = btn.getBoundingClientRect();
  const size = Math.max(rect.width, rect.height);
  r.style.cssText = `width:${size}px;height:${size}px;left:${e.clientX-rect.left-size/2}px;top:${e.clientY-rect.top-size/2}px`;
  btn.style.position = 'relative';
  btn.appendChild(r);
  r.addEventListener('animationend', () => r.remove());
});

// ── Tabs ──────────────────────────────────────────────────
document.querySelectorAll('.tab').forEach(tab => {
  tab.addEventListener('click', () => {
    document.querySelectorAll('.tab').forEach(t => t.classList.remove('active'));
    document.querySelectorAll('.tab-panel').forEach(p => p.classList.remove('active'));
    tab.classList.add('active');
    document.getElementById(`tab-${tab.dataset.tab}`).classList.add('active');
    if (tab.dataset.tab === 'visualizer') visualizer.start();
    else visualizer.stop();
  });
});

// ── Snow ──────────────────────────────────────────────────
(function initSnow() {
  const canvas = document.getElementById('snowCanvas');
  const ctx    = canvas.getContext('2d');
  let flakes   = [];
  let enabled  = true;

  function resize() { canvas.width = window.innerWidth; canvas.height = window.innerHeight; }
  window.addEventListener('resize', resize); resize();

  for (let i = 0; i < 80; i++) {
    flakes.push({
      x: Math.random() * window.innerWidth,
      y: Math.random() * window.innerHeight,
      r: Math.random() * 2 + 1,
      d: Math.random() + 0.5,
      s: Math.random() * 0.5 + 0.2
    });
  }

  function drawSnow() {
    if (!enabled) { ctx.clearRect(0,0,canvas.width,canvas.height); return; }
    ctx.clearRect(0,0,canvas.width,canvas.height);
    ctx.fillStyle = 'rgba(0,220,255,0.4)';
    flakes.forEach(f => {
      ctx.beginPath();
      ctx.arc(f.x, f.y, f.r, 0, Math.PI*2);
      ctx.fill();
    });
    flakes.forEach(f => {
      f.y += f.d; f.x += Math.sin(Date.now()*0.001 + f.s) * 0.5;
      if (f.y > canvas.height) { f.y = -5; f.x = Math.random()*canvas.width; }
    });
    requestAnimationFrame(drawSnow);
  }
  drawSnow();

  window._snowEnabled = (v) => { enabled = v; };
})();

// ── Engine toggle ─────────────────────────────────────────
let engineRunning = false;
let engineTransition = false;

async function toggleEngine() {
  if (engineTransition) return;
  engineTransition = true;
  updateAllEngineButtons();
  try {
    await toggleEngineCore();
  } finally {
    engineTransition = false;
    updateAllEngineButtons();
    updateDiagnostics();
  }
}

async function toggleEngineCore() {
  if (engineRunning) {
    try {
      await engine.stop();
      toast('Engine stopped', 'info');
    } catch (err) {
      console.error('[Panel] Engine stop failed:', err);
      toast(`Failed to stop engine: ${err.message}`, 'error', 5000);
    } finally {
      engineRunning = false;
      updateEngineBadge(false);
    }
  } else {
    try {
      const devId = document.getElementById('micDeviceSelect').value;
      await engine.start(devId || 'default');
      refreshMicrophonePermission();
      try {
        await refreshDevices();
      } catch (refreshError) {
        recordDiagnosticError('Device refresh after microphone permission', refreshError);
        toast(
          `Microphone capture started, but device enumeration failed (${refreshError.name || 'Error'}): ${refreshError.message}`,
          'error',
          7000
        );
      }
      engineRunning = true;
      voiceChanger  = new VoiceChanger(engine);
      if (voicePresetToggle.activeKey !== 'none') {
        voiceChanger.apply(voicePresetToggle.activeKey);
      }
      soundboard    = new Soundboard(engine.ctx, engine.getOutputStream());
      buildSoundboardUI();
      visualizer.attach(engine.getAnalyserOut(), document.getElementById('visCanvas'));
      updateEngineBadge(true);
      toast('Engine started', 'success');
      applyCurrentSettings();
    } catch (err) {
      refreshMicrophonePermission();
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        toast(
          'Microphone access was denied. Allow the HOOK MIC PRO request. If Windows blocks desktop apps, open Diagnostics > Windows Microphone Settings and enable access in Settings > Privacy > Microphone.',
          'error',
          9000
        );
      } else {
        toast(`Microphone start failed (${err.name || 'Error'}): ${err.message}`, 'error', 6000);
      }
      console.error(err);
    }
  }
  updateAllEngineButtons();
}

function updateEngineBadge(on) {
  const badge = document.getElementById('engineBadge');
  badge.textContent = on ? 'ONLINE' : 'OFFLINE';
  badge.className   = 'title-badge' + (on ? ' online' : '');
  document.getElementById('homeEngineIndicator').textContent = on ? 'ONLINE'  : 'OFFLINE';
  document.getElementById('homeEngineIndicator').className   = 'hsc-indicator' + (on ? ' online' : '');
  updateVbCableUi();
}

function updateAllEngineButtons() {
  document.getElementById('homeToggleEngine').innerHTML = engineRunning
    ? `${iconMarkup('activity')} Stop Engine`
    : `${iconMarkup('play')} Start Engine`;
  document.getElementById('micToggleEngine').innerHTML = engineRunning
    ? `${iconMarkup('activity')} Stop Microphone`
    : `${iconMarkup('play')} Start Microphone`;
  document.getElementById('homeToggleEngine').disabled = engineTransition;
  document.getElementById('micToggleEngine').disabled = engineTransition;
  document.getElementById('micDeviceSelect').disabled = engineTransition;
  document.getElementById('diagRestartEngine').disabled = engineTransition;
  document.getElementById('diagTestPhysicalMic').disabled = engineTransition;
}

document.getElementById('homeToggleEngine').addEventListener('click', toggleEngine);
document.getElementById('micToggleEngine').addEventListener('click',  toggleEngine);
if (desktopApi?.tray?.onMicrophoneAction) {
  removeTrayMicrophoneActionListener = desktopApi.tray.onMicrophoneAction(action => {
    if (engineTransition) return;
    if (action === 'start' && !engineRunning) toggleEngine();
    if (action === 'stop' && engineRunning) toggleEngine();
  });
}

// ── Engine events ─────────────────────────────────────────
engine.on('meters', (data) => {
  totalMeterWindows++;
  lastMeterReceivedAt = Date.now();
  if (Math.max(data.inRmsL || 0, data.inRmsR || 0) < 0.0001) {
    silentInputWindows++;
  } else {
    silentInputWindows = 0;
  }
  updateDiagnostics();
  const inPct  = Math.round(data.inPeak  * 100);
  const outPct = Math.round(data.outPeak * 100);
  document.getElementById('meterIn').style.width    = `${inPct}%`;
  document.getElementById('meterOut').style.width   = `${outPct}%`;
  document.getElementById('meterInVal').textContent  = `${inPct}%`;
  document.getElementById('meterOutVal').textContent = `${outPct}%`;
  // Visualizer meters
  document.getElementById('visMeterIn').style.width  = `${inPct}%`;
  document.getElementById('visMeterOut').style.width = `${outPct}%`;
  const inDb  = data.inPeak  > 0 ? Math.round(20 * Math.log10(data.inPeak))  : -Infinity;
  const outDb = data.outPeak > 0 ? Math.round(20 * Math.log10(data.outPeak)) : -Infinity;
  document.getElementById('visMeterInVal').textContent  = isFinite(inDb)  ? `${inDb} dB`  : '-inf';
  document.getElementById('visMeterOutVal').textContent = isFinite(outDb) ? `${outDb} dB` : '-inf';
  updateOutputUI();
});

engine.on('deviceDisconnected', ({ deviceId } = {}) => {
  recordDiagnosticError(
    'Physical microphone disconnected',
    new Error(deviceId ? `Input device ${deviceId} disconnected.` : 'The active input track ended.')
  );
  toast('Microphone disconnected', 'error');
  engineRunning = false;
  updateEngineBadge(false);
  updateAllEngineButtons();
});

engine.on('error', ({ error, phase }) => {
  recordDiagnosticError('Audio Engine', error);
  if (engineRunning) {
    engineRunning = false;
    updateEngineBadge(false);
    updateAllEngineButtons();
  }
  if (phase !== 'start') toast(error.message, 'error', 5000);
  updateDiagnostics();
});
engine.on('warning', ({ error }) => recordDiagnosticError('Audio Engine warning', error));
engine.on('outputError', error => {
  recordDiagnosticError('Audio output', error);
  toast(`Audio output error: ${error.message}`, 'error', 6000);
});
engine.on('outputStatus', () => updateOutputUI());
engine.on('contextState', () => updateDiagnostics());
engine.on('inputTrackState', ({ state }) => {
  document.getElementById('diagDevice').dataset.trackState = state;
  updateDiagnostics();
});
engine.on('started', () => {
  deviceMgr.setActiveStream(engine.stream);
  silentInputWindows = 0;
  totalMeterWindows = 0;
  lastMeterReceivedAt = 0;
  updateDiagnostics();
});
engine.on('stopped', () => {
  deviceMgr.setActiveStream(null);
  if (recordingSession) stopRecordingTest('Audio Engine stopped.');
  engineRunning = false;
  updateEngineBadge(false);
  updateAllEngineButtons();
  updateDiagnostics();
});
engine.on('deviceListChanged', () => {
  refreshDevices().catch(error => recordDiagnosticError('Device refresh', error));
});

function updateBridgeStatus({ status, detail, droppedFrames }) {
  if (status === 'connecting' || status === 'reconnecting') latestHostMetrics = null;
  const statusEl = document.getElementById('bridgeStatus');
  const labels = {
    connecting: 'Connecting',
    connected: 'Connected',
    disconnected: 'Disconnected',
    reconnecting: 'Reconnecting',
    error: 'Error'
  };
  statusEl.textContent = labels[status] || status;
  statusEl.className = `bridge-status ${status}`;
  document.getElementById('bridgeDetail').textContent = detail;
  document.getElementById('bridgeConnect').disabled =
    ['connecting', 'connected', 'reconnecting'].includes(status);
  document.getElementById('bridgeDisconnect').disabled = status === 'disconnected';
  document.getElementById('bridgeDropped').textContent = String(droppedFrames || 0);
  updateDiagnostics();
}

audioBridge.on('status', updateBridgeStatus);
audioBridge.on('error', error => {
  recordDiagnosticError('Audio Bridge', error);
  toast(error.message, 'error', 5000);
});
audioBridge.on('metrics', metrics => {
  latestHostMetrics = { ...metrics, receivedAt: Date.now() };
  document.getElementById('bridgeSampleRate').textContent = `${metrics.sampleRate} Hz`;
  document.getElementById('bridgeChannels').textContent = String(metrics.channels);
  document.getElementById('bridgeFrames').textContent = String(metrics.framesReceived);
  document.getElementById('bridgePeaks').textContent =
    `${(metrics.channelPeaks[0] * 100).toFixed(1)}% / ${(metrics.channelPeaks[1] * 100).toFixed(1)}%`;
  updateDiagnostics();
});
audioBridge.on('backpressure', diagnostics => {
  document.getElementById('bridgeDropped').textContent = String(diagnostics.droppedFrames);
  updateDiagnostics();
});

function updateNativeHostStatus(status) {
  if (!desktopApi) return;
  latestNativeHostStatus = {
    status: status.status || 'unknown',
    detail: status.detail || `Native Host is ${status.status || 'unknown'}.`
  };
  const hostDetail = document.getElementById('diagNativeHostDetail');
  if (hostDetail) {
    hostDetail.textContent = `${latestNativeHostStatus.status}: ${latestNativeHostStatus.detail}`;
  }
  const detail = status.detail || `Native Host is ${status.status}.`;
  if (status.status === 'error') {
    recordDiagnosticError('Native Host', new Error(detail));
    toast(`Native Host error: ${detail}`, 'error', 5000);
    return;
  }
  if (audioBridge.status === 'disconnected' || audioBridge.status === 'error') {
    document.getElementById('bridgeDetail').textContent = detail;
  }
}

if (desktopApi) {
  removeNativeHostStatusListener = desktopApi.nativeHost.onStatus(updateNativeHostStatus);
  desktopApi.nativeHost.status()
    .then(updateNativeHostStatus)
    .catch(error => recordDiagnosticError('Native Host status', error));
}

function recordDiagnosticError(source, error) {
  const message = error?.message || String(error);
  diagnosticErrors.push({
    at: new Date().toISOString(),
    source,
    errorName: error?.name || 'Error',
    message,
    stack: error?.stack || ''
  });
  if (diagnosticErrors.length > 50) diagnosticErrors.shift();
  document.getElementById('diagErrors').textContent = diagnosticErrors.length
    ? diagnosticErrors.map(entry =>
      `[${entry.at}] ${entry.source}: ${entry.errorName}: ${entry.message}`).join('\n')
    : 'No errors recorded.';
  updateDiagnostics();
}

function formatPeak(left, right) {
  return `${(left * 100).toFixed(3)}% / ${(right * 100).toFixed(3)}%`;
}

function updateOutputUI() {
  const info = engine.getDiagnostics().output;
  const select = document.getElementById('audioOutputSelect');
  if (!select) return;
  const selectedLabel = select.selectedOptions[0]?.textContent ||
    info.deviceLabel || (info.deviceId === 'default' ? 'System default output' : 'No output selected');
  document.getElementById('audioOutputSelected').textContent = selectedLabel;
  document.getElementById('audioOutputStatus').textContent =
    info.status === 'connected' ? 'Playback started; hardware loopback not verified' :
      info.status === 'connecting' ? 'Connecting' :
        info.status === 'unavailable' ? 'Selected device unavailable' :
          info.status === 'error' ? 'Output error' :
            info.status === 'selected' ? 'Selected; starts with Audio Engine' :
              info.status === 'stopped' ? 'Audio Engine stopped' :
                info.status === 'unselected' ? 'Select an output device to route processed audio' :
                  'Not connected';
  document.getElementById('audioOutputError').textContent = info.error || '';
  document.getElementById('micMonitorStatus').textContent =
    engine.monitorStatus === 'suppressed to prevent duplicate default-device playback'
      ? 'Monitoring suppressed to avoid duplicate playback on the default output'
      : engine.monitorStatus === 'active' ? 'Monitoring active on the system default output' : 'Disabled';
  const peak = Math.min(1, info.peak || 0);
  document.getElementById('audioOutputMeter').style.width = `${peak * 100}%`;
  document.getElementById('audioOutputMeterValue').textContent =
    engine.running ? `${(peak * 100).toFixed(1)}%` : 'Not measured';
  updateVbCableUi();
  updateDiagnostics();
}

function endpointStatusText(endpoint, name) {
  if (endpoint.status === 'detected') return `Detected: ${endpoint.device.label}`;
  if (endpoint.status === 'unknown') return `${name} name is not exposed yet`;
  return 'Not detected';
}

function updateVbCableUi() {
  const playback = vbCableEndpoints.playback;
  const recording = vbCableEndpoints.recording;
  const playbackText = endpointStatusText(playback, 'CABLE Input');
  const recordingText = endpointStatusText(recording, 'CABLE Output');
  const playbackStatus = document.getElementById('vbCableInputStatus');
  const recordingStatus = document.getElementById('vbCableOutputStatus');
  if (playbackStatus) playbackStatus.textContent = playbackText;
  if (recordingStatus) recordingStatus.textContent = recordingText;

  const selectedCableInput = playback.device &&
    engine.outputDeviceId === playback.device.id;
  const routing = engine.running && engine.outputStatus === 'connected' && selectedCableInput
    ? 'Renderer playback to CABLE Input started; application loopback is not verified'
    : playback.status === 'detected' && recording.status === 'detected'
      ? 'Endpoints detected; select CABLE Input and verify reception in the target application'
      : playback.status === 'unknown' || recording.status === 'unknown'
        ? 'Endpoint names are not fully available; refresh device list after permission is granted'
        : 'VB-CABLE endpoints are missing or unavailable';
  const routingStatus = document.getElementById('vbCableRoutingStatus');
  if (routingStatus) routingStatus.textContent = routing;

  const homeStatus = document.getElementById('homeVirtualStatus');
  if (homeStatus) {
    homeStatus.textContent = engine.running && engine.outputStatus === 'connected' && selectedCableInput
      ? 'Processed playback is routed to CABLE Input; external application reception is unverified'
      : playback.status === 'detected' && recording.status === 'detected'
        ? 'VB-CABLE endpoints detected; choose CABLE Input for processed audio'
        : playback.status === 'unknown' || recording.status === 'unknown'
          ? 'VB-CABLE status is not yet known; refresh devices when names are available'
          : 'VB-CABLE is not detected; install it separately to route audio system-wide';
  }
}

function formatMilliseconds(value) {
  return Number.isFinite(value) ? `${value.toFixed(2)} ms` : '-';
}

function permissionLabel(state) {
  switch (state) {
    case 'granted': return 'Granted by user; Electron access enabled';
    case 'denied': return 'Denied by user';
    case 'prompt': return 'Not requested; Start will ask';
    case 'unsupported': return 'Permission API unavailable';
    default: return 'Unknown';
  }
}

function refreshMicrophonePermission() {
  const query = desktopApi
    ? desktopApi.window.getMicrophonePermission()
    : deviceMgr.getMicrophonePermission();
  query.then(state => {
    microphonePermission = state;
    updateDiagnostics();
  }).catch(error => recordDiagnosticError('Microphone permission query', error));
}

function updateDiagnostics() {
  const engineInfo = engine.getDiagnostics();
  document.getElementById('diagRecordTest').disabled =
    !engineInfo.running || Boolean(recordingSession) || typeof MediaRecorder === 'undefined';
  document.getElementById('diagStopRecordTest').disabled = !recordingSession;
  const meters = engineInfo.meters;
  const engineSettings = engineInfo.processingSettings;
  const workletSettings = engineInfo.workletSettings;
  const graph = engineInfo.graph;
  const output = engineInfo.output;
  const selected = document.getElementById('micDeviceSelect');
  const outputSelect = document.getElementById('audioOutputSelect');
  const selectedLabel = selected.selectedOptions[0]?.textContent || 'No input selected';
  const selectedOutputLabel = outputSelect.selectedOptions[0]?.textContent ||
    output.deviceLabel ||
    (output.deviceId === 'default' ? 'System default output' : 'No output selected');
  document.getElementById('diagPermission').textContent = permissionLabel(microphonePermission);
  const captureStatus = engineInfo.running
    ? `Engine running; getUserMedia ${engineInfo.captureStatus}`
    : engineInfo.captureStatus === 'requesting' ? 'Waiting for permission / device'
      : engineInfo.captureStatus === 'denied' ? 'Denied; capture not started'
        : engineInfo.captureStatus === 'unavailable' ? 'No available microphone'
          : engineInfo.captureStatus === 'failed' ? 'Capture failed'
            : engineInfo.captureStatus === 'cancelled' ? 'Capture request cancelled'
              : engineInfo.captureStatus === 'stopped' ? 'Capture stopped'
                : engineInfo.captureStatus === 'resolved' ? 'Capture acquired; engine not running'
                  : engineInfo.permission === 'granted' ? 'Previously granted; not capturing'
                    : 'Not requested';
  document.getElementById('diagCaptureStatus').textContent = captureStatus;
  const deviceRefresh = deviceEnumerationStatus;
  const deviceRefreshAt = deviceRefresh.completedAt
    ? new Date(deviceRefresh.completedAt).toLocaleTimeString()
    : '';
  document.getElementById('diagDeviceRefresh').textContent =
    `${deviceRefresh.state}${deviceRefreshAt ? ` at ${deviceRefreshAt}` : ''}${
      deviceRefresh.state === 'complete'
        ? `; ${deviceRefresh.labeledInputCount}/${deviceRefresh.inputCount} named inputs`
        : ''
    }${deviceRefresh.error ? `; ${deviceRefresh.error}` : ''}`;
  const captureDenied =
    engineInfo.permission === 'denied' || microphonePermission === 'denied';
  document.getElementById('diagWindowsPermission').textContent = captureDenied
    ? 'The denial may be from app consent or Windows privacy; Electron cannot identify which.'
    : 'Windows may not show a per-app desktop prompt; access state is not exposed to Electron.';
  document.getElementById('diagOpenMicSettings').hidden = !desktopApi || !captureDenied;
  document.getElementById('diagDevice').textContent = engineInfo.running
    ? `${engineInfo.inputDevice || 'Capturing; device label unavailable'} [${
      engineInfo.inputDeviceId || 'device ID unavailable'
    }]`
    : `Not streaming (selected: ${selectedLabel}; ID: ${selected.value || 'unavailable'})`;
  document.getElementById('diagInputFormat').textContent = engineInfo.running
    ? `${engineInfo.inputSampleRate || 'unknown'} Hz / ${engineInfo.inputChannels || 'unknown'} ch (context ${engineInfo.sampleRate} Hz)`
    : '-';
  document.getElementById('diagOutputDevice').textContent =
    `${selectedOutputLabel} [${output.deviceId || 'device ID unavailable'}]`;
  document.getElementById('diagOutputAvailability').textContent =
    output.available === null ? 'Not checked' : output.available ? 'Available' : 'Unavailable';
  document.getElementById('diagOutputConnection').textContent =
    `${output.status}${output.sinkId ? ` (${output.sinkId})` : ''}${
      output.playback
        ? `; playback ${output.playback.paused ? 'paused' : 'playing'}, processed stream ${
          output.playback.hasProcessedStream ? 'attached' : 'not attached'
        }`
        : '; playback not started'
    }`;
  document.getElementById('diagOutputFormat').textContent =
    `${output.sampleRate || '-'} Hz / ${output.channels || '-'} ch`;
  document.getElementById('diagOutputError').textContent = output.error || 'None';
  document.getElementById('diagVbCable').textContent =
    `CABLE Input: ${endpointDiagnosticLabel(vbCableEndpoints.playback)}; CABLE Output: ${
      endpointDiagnosticLabel(vbCableEndpoints.recording)
    }`;
  document.getElementById('diagVbCableRouting').textContent =
    output.status === 'connected' && vbCableEndpoints.playback.device?.id === output.deviceId
      ? 'Renderer playback connected; receiver loopback not verified'
      : output.status === 'error' || output.status === 'unavailable'
        ? `Output route ${output.status}: ${output.error || 'selected endpoint unavailable'}`
        : 'No verified route to CABLE Input';
  document.getElementById('diagMonitor').textContent =
    `${engineInfo.monitoring.status}; ${Math.round(engineInfo.monitoring.volume * 100)}%`;
  document.getElementById('diagTrackState').textContent = engineInfo.inputTrackState;
  document.getElementById('diagCaptureTrace').textContent = JSON.stringify({
    captureStatus: engineInfo.captureStatus,
    permission: engineInfo.permission,
    stream: engineInfo.inputStream,
    contextState: engineInfo.contextState,
    graph: engineInfo.graph,
    lastError: engineInfo.lastError
  }, null, 2);
  document.getElementById('diagContext').textContent = engineInfo.contextState;
  document.getElementById('diagWorklet').textContent = engineInfo.workletStatus;
  document.getElementById('diagMute').textContent =
    `Engine: ${engineSettings.muted ? 'MUTED' : 'unmuted'}; Worklet: ${
      workletSettings ? (workletSettings.muted ? 'MUTED' : 'unmuted') : 'awaiting report'
    }`;
  document.getElementById('diagGain').textContent =
    `Engine: ${engineSettings.gain}x; Worklet: ${workletSettings?.gain ?? 'awaiting report'}`;
  document.getElementById('diagGate').textContent =
    `Engine: ${engineSettings.noiseGate}; Worklet: ${
      workletSettings?.noiseGateThreshold ?? 'awaiting report'
    }`;
  document.getElementById('diagEffect').textContent = workletSettings
    ? `${workletSettings.effectType}; wet/dry ${workletSettings.wetDry}`
    : 'Awaiting AudioWorklet report';
  document.getElementById('diagGraph').textContent = graph.connectedByEngine
    ? `Wired; source ${graph.inputSource ? 'yes' : 'no'}, Worklet ${graph.worklet ? 'yes' : 'no'}, processed stream ${graph.processedStream ? 'yes' : 'no'}`
    : 'Not wired';
  document.getElementById('diagDspSettings').textContent = JSON.stringify({
    engineConfigured: engineSettings,
    audioWorkletApplied: workletSettings || 'Awaiting report'
  }, null, 2);
  document.getElementById('diagBridge').textContent = audioBridge.status;
  document.getElementById('diagNativeHostDetail').textContent =
    `${latestNativeHostStatus.status}: ${latestNativeHostStatus.detail}`;
  const hostMetricsAge = latestHostMetrics
    ? Date.now() - latestHostMetrics.receivedAt
    : Infinity;
  document.getElementById('diagHost').textContent =
    audioBridge.status === 'connected' && audioBridge.audioConfigured && hostMetricsAge > 1000
      ? 'Connected; metrics stale'
      : audioBridge.status === 'connected' ? 'Authenticated over localhost WebSocket' :
      audioBridge.status === 'reconnecting' ? 'Reconnecting' :
        audioBridge.status === 'error' ? 'Error' : 'Not connected';

  const bridge = audioBridge.getDiagnostics();
  document.getElementById('diagConnectionTime').textContent =
    `${(bridge.connectedForMs / 1000).toFixed(1)} s / ${bridge.reconnectCount}`;
  document.getElementById('diagInputPeak').textContent = engineInfo.running
    ? formatPeak(meters.inPeakL, meters.inPeakR) : '-';
  document.getElementById('diagInputRms').textContent = engineInfo.running
    ? formatPeak(meters.inRmsL, meters.inRmsR) : '-';
  document.getElementById('diagAfterGain').textContent = engineInfo.running
    ? formatPeak(meters.afterGainPeakL, meters.afterGainPeakR) : '-';
  document.getElementById('diagAfterGate').textContent = engineInfo.running
    ? formatPeak(meters.afterGatePeakL, meters.afterGatePeakR) : '-';
  document.getElementById('diagPreLimiter').textContent = engineInfo.running
    ? formatPeak(meters.preLimiterPeakL, meters.preLimiterPeakR) : '-';
  document.getElementById('diagOutputPeak').textContent = engineInfo.running
    ? formatPeak(meters.outPeakL, meters.outPeakR) : '-';
  document.getElementById('diagOutputRms').textContent = engineInfo.running
    ? formatPeak(meters.outRmsL, meters.outRmsR) : '-';
  document.getElementById('diagClipping').textContent = engineInfo.running
    ? `${meters.inputClippedSamples} / ${meters.limiterHits}` : '-';
  document.getElementById('diagSilence').textContent = !engineInfo.running
    ? 'Not measured'
    : totalMeterWindows === 0 ? 'Awaiting live meter'
      : Date.now() - lastMeterReceivedAt > 1000 ? 'Stale (no meter >1 s)'
        : silentInputWindows > 375 ? 'Silent for >2 s'
          : silentInputWindows > 0 ? 'Below silence threshold'
            : 'Above silence threshold';

  const host = latestHostMetrics;
  document.getElementById('diagPackets').textContent =
    `${bridge.packetsSent} / ${host?.packetsReceived ?? 0}`;
  document.getElementById('diagLostPackets').textContent =
    `${host?.packetsLost ?? 0} / ${host?.outOfOrderPackets ?? 0}`;
  document.getElementById('diagDropped').textContent =
    `${bridge.droppedPackets} / ${bridge.droppedFrames}`;
  document.getElementById('diagQueue').textContent =
    `${bridge.bufferedBytes} / ${bridge.maxQueuedBytes} bytes`;
  document.getElementById('diagBackpressure').textContent = String(bridge.backpressureEvents);
  document.getElementById('diagLatePackets').textContent = String(host?.latePackets ?? 0);

  const timing = host?.latestPacketTiming;
  document.getElementById('diagDspTime').textContent = formatMilliseconds(timing?.dspMs);
  document.getElementById('diagPackagingTime').textContent = formatMilliseconds(timing?.packagingMs);
  document.getElementById('diagSendTime').textContent =
    `${formatMilliseconds(bridge.lastSendEnqueueMs)} / ${formatMilliseconds(bridge.averageSendEnqueueMs)}`;
  document.getElementById('diagTransportTime').textContent =
    formatMilliseconds(timing?.transportMs);
  document.getElementById('diagTransportStats').textContent =
    `${formatMilliseconds(host?.averageTransportMs)} / ${formatMilliseconds(host?.maxTransportMs)}`;
  document.getElementById('diagInputHostTime').textContent =
    formatMilliseconds(Number.isFinite(timing?.estimatedInputToHostMs)
      ? timing.estimatedInputToHostMs + bridge.lastSendEnqueueMs
      : null);
}

async function runPhysicalMicrophoneTest() {
  if (engineTransition) return;
  engineTransition = true;
  updateAllEngineButtons();
  const button = document.getElementById('diagTestPhysicalMic');
  const result = document.getElementById('diagTestResult');
  const wasRunning = engine.running;
  const samples = [];
  let removeMeterListener = null;
  button.disabled = true;
  result.className = 'diag-result';
  result.textContent = 'Capturing real microphone input for 1.5 seconds...';
  try {
    if (!wasRunning) {
      await engine.start(document.getElementById('micDeviceSelect').value || 'default');
      engineRunning = true;
      updateEngineBadge(true);
      updateAllEngineButtons();
    }
    removeMeterListener = engine.on('meters', meter => samples.push(meter));
    await new Promise(resolve => setTimeout(resolve, 1500));
    if (!engine.running) throw new Error('Audio Engine stopped before the microphone test completed.');
    if (!samples.length) throw new Error('No live AudioWorklet meter data was received.');

    const peakL = Math.max(...samples.map(meter => meter.inPeakL));
    const peakR = Math.max(...samples.map(meter => meter.inPeakR));
    const rmsL = samples.reduce((sum, meter) => sum + meter.inRmsL, 0) / samples.length;
    const rmsR = samples.reduce((sum, meter) => sum + meter.inRmsR, 0) / samples.length;
    const clipped = samples.reduce((sum, meter) => sum + meter.inputClippedSamples, 0);
    result.className = 'diag-result success';
    result.textContent = `Physical capture observed: ${samples.length} meter windows; peak L/R ${formatPeak(peakL, peakR)}; average-window RMS L/R ${formatPeak(rmsL, rmsR)}; clipped input samples ${clipped}.`;
    if (Math.max(rmsL, rmsR) < 0.0001) {
      result.className = 'diag-result error';
      result.textContent += ' Input was silent during this test.';
    }
  } catch (error) {
    result.className = 'diag-result error';
    result.textContent = `Physical microphone test failed: ${error.message}`;
    recordDiagnosticError('Physical microphone test', error);
    toast(error.message, 'error', 5000);
  } finally {
    removeMeterListener?.();
    if (!wasRunning && engine.running) {
      try {
        await engine.stop();
      } catch (error) {
        recordDiagnosticError('Microphone test cleanup', error);
      }
    }
    button.disabled = false;
    engineTransition = false;
    updateAllEngineButtons();
    updateDiagnostics();
  }
}

function clearRecordingComparison() {
  for (const url of recordingUrls) URL.revokeObjectURL(url);
  recordingUrls = [];
  for (const id of ['diagOriginalPlayback', 'diagProcessedPlayback']) {
    const audio = document.getElementById(id);
    audio.pause();
    audio.removeAttribute('src');
    audio.load();
  }
  document.getElementById('diagRecordingPlayback').hidden = true;
  document.getElementById('diagRecordingStatus').textContent = 'No A/B recording yet.';
  document.getElementById('diagRecordingStatus').className = 'diag-result';
}

function finishRecordingTest(session) {
  if (recordingSession !== session) return;
  clearTimeout(recordingTimeout);
  recordingTimeout = null;
  recordingSession = null;

  const status = document.getElementById('diagRecordingStatus');
  if (session.failureMessage) {
    status.className = 'diag-result error';
    status.textContent = `Recording failed: ${session.failureMessage}`;
  } else {
    const [original, processed] = session.recorders;
    if (!session.chunks[0].length || !session.chunks[1].length) {
      status.className = 'diag-result error';
      status.textContent = 'Recording failed: browser did not provide audio data for both streams.';
    } else {
      clearRecordingComparison();
      const blobs = session.chunks.map((chunks, index) =>
        new Blob(chunks, { type: session.recorders[index].mimeType || 'audio/webm' }));
      recordingUrls = blobs.map(blob => URL.createObjectURL(blob));
      document.getElementById('diagOriginalPlayback').src = recordingUrls[0];
      document.getElementById('diagProcessedPlayback').src = recordingUrls[1];
      document.getElementById('diagRecordingPlayback').hidden = false;
      status.className = 'diag-result success';
      status.textContent = `A/B recording ready (${session.reason || 'capture ended'}). Choose either player to listen; playback is not automatic.`;
    }
  }
  updateDiagnostics();
}

function stopRecordingTest(reason) {
  if (!recordingSession) return;
  recordingSession.reason = reason;
  clearTimeout(recordingTimeout);
  recordingTimeout = null;
  const status = document.getElementById('diagRecordingStatus');
  status.textContent = reason;
  for (const recorder of recordingSession.recorders) {
    if (recorder.state !== 'inactive') recorder.stop();
  }
}

function startRecordingTest() {
  if (!engine.running || recordingSession) return;
  const status = document.getElementById('diagRecordingStatus');
  const originalStream = engine.getOriginalStream();
  const processedStream = engine.getOutputStream();
  if (typeof MediaRecorder === 'undefined') {
    status.className = 'diag-result error';
    status.textContent = 'Recording is unavailable in this browser.';
    return;
  }
  if (!originalStream?.getAudioTracks().some(track => track.readyState === 'live') ||
      !processedStream?.getAudioTracks().some(track => track.readyState === 'live')) {
    status.className = 'diag-result error';
    status.textContent = 'Both live original and processed audio streams are required. Start the Audio Engine and check microphone permission.';
    return;
  }

  clearRecordingComparison();
  const streams = [originalStream, processedStream];
  const options = MediaRecorder.isTypeSupported?.('audio/webm;codecs=opus')
    ? { mimeType: 'audio/webm;codecs=opus' }
    : undefined;
  const recorders = [];
  const session = {
    recorders,
    chunks: [[], []],
    stopped: new Set(),
    expectedStops: 0,
    reason: '',
    failureMessage: ''
  };
  recordingSession = session;
  try {
    streams.forEach((stream, index) => {
      const recorder = new MediaRecorder(stream, options);
      recorders.push(recorder);
      recorder.addEventListener('dataavailable', event => {
        if (event.data?.size) session.chunks[index].push(event.data);
      });
      recorder.addEventListener('error', event => {
        session.failureMessage = event.error?.message || 'MediaRecorder encountered an error.';
        recordDiagnosticError('A/B microphone recording', event.error || session.failureMessage);
        stopRecordingTest('Recording stopped after a browser recording error.');
      });
      recorder.addEventListener('stop', () => {
        session.stopped.add(index);
        if (session.stopped.size === session.expectedStops) finishRecordingTest(session);
      });
    });
    recorders.forEach(recorder => {
      recorder.start(250);
      session.expectedStops++;
    });
    status.className = 'diag-result';
    status.textContent = 'Recording original and processed microphone audio locally (maximum 10 seconds).';
    recordingTimeout = setTimeout(() => {
      stopRecordingTest('Maximum 10-second recording reached.');
    }, 10000);
  } catch (error) {
    session.failureMessage = error.message;
    recordDiagnosticError('Start A/B microphone recording', error);
    stopRecordingTest('Recording could not be started.');
    if (session.expectedStops === 0) {
      finishRecordingTest(session);
    }
  }
  updateDiagnostics();
}

document.getElementById('diagTestPhysicalMic').addEventListener('click', runPhysicalMicrophoneTest);
document.getElementById('diagRecordTest').addEventListener('click', startRecordingTest);
document.getElementById('diagStopRecordTest').addEventListener('click', () => {
  stopRecordingTest('Recording stopped by user.');
});
document.getElementById('diagClearRecording').addEventListener('click', clearRecordingComparison);
document.getElementById('diagRestartEngine').addEventListener('click', async () => {
  if (engineTransition) return;
  engineTransition = true;
  updateAllEngineButtons();
  try {
    await engine.stop();
    engineRunning = false;
    updateEngineBadge(false);
    await toggleEngineCore();
  } catch (error) {
    recordDiagnosticError('Audio Engine restart', error);
    toast(error.message, 'error', 5000);
  } finally {
    engineTransition = false;
    updateAllEngineButtons();
    updateDiagnostics();
  }
});
document.getElementById('diagCopyReport').addEventListener('click', async () => {
  const report = {
    generatedAt: new Date().toISOString(),
    userAgent: navigator.userAgent,
    audio: engine.getDiagnostics(),
    deviceEnumeration: deviceEnumerationStatus,
    bridge: audioBridge.getDiagnostics(),
    nativeHost: latestHostMetrics,
    nativeHostStatus: latestNativeHostStatus,
    meterWindows: totalMeterWindows,
    recentErrors: diagnosticErrors
  };
  try {
    await navigator.clipboard.writeText(JSON.stringify(report, null, 2));
    toast('Diagnostics report copied (no audio data included).', 'success');
  } catch (error) {
    recordDiagnosticError('Copy diagnostics report', error);
    toast(`Could not copy report: ${error.message}`, 'error', 5000);
  }
});
const diagnosticsTimer = setInterval(() => {
  if (engine.running) engine.requestWorkletDiagnostics();
  updateDiagnostics();
}, 500);
refreshMicrophonePermission();
updateDiagnostics();

document.getElementById('diagOpenMicSettings').addEventListener('click', async () => {
  if (!desktopApi?.window?.openMicrophoneSettings) return;
  try {
    await desktopApi.window.openMicrophoneSettings();
  } catch (error) {
    recordDiagnosticError('Open Windows Microphone Settings', error);
    toast(`Could not open Windows Microphone Settings: ${error.message}`, 'error', 6000);
  }
});

document.getElementById('bridgeConnect').addEventListener('click', () => {
  connectToNativeHost();
});
document.getElementById('bridgeDisconnect').addEventListener('click', () => {
  audioBridge.disconnect();
  if (desktopApi) {
    desktopApi.nativeHost.stop().catch(error => {
      recordDiagnosticError('Stop Native Host', error);
      toast(error.message, 'error', 5000);
    });
  }
});

async function connectToNativeHost() {
  const tokenInput = document.getElementById('bridgeToken');
  if (!desktopApi) {
    if (audioBridge.connect(tokenInput.value)) tokenInput.value = '';
    return;
  }

  const button = document.getElementById('bridgeConnect');
  button.disabled = true;
  try {
    const host = await desktopApi.nativeHost.start();
    audioBridge.disconnect();
    if (!audioBridge.connect(host.pairingToken, host.port)) {
      throw new Error('Audio Bridge rejected the Native Host pairing token.');
    }
  } catch (error) {
    if (document.getElementById('bridgeStatus').textContent !== 'Error') {
      recordDiagnosticError('Start Native Host', error);
      updateBridgeStatus({
        status: 'error',
        detail: error.message,
        droppedFrames: audioBridge.droppedFrames
      });
      toast(error.message, 'error', 5000);
    }
  } finally {
    button.disabled = ['connecting', 'connected', 'reconnecting'].includes(audioBridge.status);
  }
}

async function reconnectNativeHost() {
  if (!desktopApi) {
    audioBridge.reconnect();
    return;
  }
  try {
    const host = await desktopApi.nativeHost.start();
    audioBridge.disconnect();
    if (!audioBridge.connect(host.pairingToken, host.port)) {
      throw new Error('Audio Bridge rejected the Native Host pairing token.');
    }
  } catch (error) {
    if (document.getElementById('bridgeStatus').textContent !== 'Error') {
      recordDiagnosticError('Reconnect Native Host', error);
      toast(error.message, 'error', 5000);
    }
  }
}

document.getElementById('diagReconnectHost').addEventListener('click', reconnectNativeHost);
document.getElementById('btnMinimize').addEventListener('click', () => {
  desktopApi?.window.minimize().catch(error => {
    recordDiagnosticError('Minimize window', error);
  });
});
document.getElementById('btnClose').addEventListener('click', () => {
  if (desktopApi) {
    desktopApi.window.close().catch(error => {
      recordDiagnosticError('Close window', error);
      toast(error.message, 'error', 5000);
    });
  } else {
    window.close();
  }
});

// ── Device Manager ────────────────────────────────────────
async function refreshDevices() {
  deviceEnumerationStatus = {
    ...deviceEnumerationStatus,
    state: 'refreshing',
    error: null
  };
  updateDiagnostics();
  try {
    const devices = await deviceMgr.enumerate();
    renderDevices(devices);
    deviceEnumerationStatus = {
      state: 'complete',
      completedAt: new Date().toISOString(),
      inputCount: devices.inputs.length,
      labeledInputCount: devices.inputs.filter(device => device.labelAvailable).length,
      error: null
    };
    updateDiagnostics();
    return devices;
  } catch (error) {
    deviceEnumerationStatus = {
      ...deviceEnumerationStatus,
      state: 'failed',
      completedAt: new Date().toISOString(),
      error: `${error.name || 'Error'}: ${error.message}`
    };
    updateDiagnostics();
    throw error;
  }
}

function renderDevices(devices) {
  const select = document.getElementById('micDeviceSelect');
  const activeInputDeviceId = engine.running
    ? engine.getDiagnostics().inputDeviceId
    : '';
  const previous = activeInputDeviceId || select.value || engine.deviceId;
  select.replaceChildren();
  devices.inputs.forEach(device => {
    const option = document.createElement('option');
    option.value = device.id;
    option.textContent = device.label;
    select.appendChild(option);
  });
  if ([...select.options].some(option => option.value === previous)) {
    select.value = previous;
  } else if (select.options.length) {
    select.selectedIndex = 0;
  }
  if (!engine.running) engine.deviceId = select.value || 'default';
  vbCableEndpoints = detectVbAudioCableEndpoints(devices);

  const inList  = document.getElementById('inputDeviceList');
  const outList = document.getElementById('outputDeviceList');
  const appendDevices = (container, entries) => {
    container.replaceChildren();
    entries.forEach(device => {
      const item = document.createElement('div');
      item.className = 'device-item';
      const name = document.createElement('div');
      name.className = 'device-name';
      name.textContent = device.label;
      const id = document.createElement('div');
      id.className = 'device-id';
      id.textContent = device.id ? `${device.id.slice(0, 16)}...` : 'Device ID hidden';
      item.append(name, id);
      container.appendChild(item);
    });
  };
  appendDevices(inList, devices.inputs);
  appendDevices(outList, devices.outputs);
  renderOutputDeviceSelector(devices.outputs);
  updateVbCableUi();
  updateDiagnostics();
}

function renderOutputDeviceSelector(outputs) {
  const select = document.getElementById('audioOutputSelect');
  const savedOutputDeviceId = loadSettings().outputDeviceId;
  if (!outputPreferenceExplicit && typeof savedOutputDeviceId === 'string' &&
      savedOutputDeviceId.length > 0 && savedOutputDeviceId !== 'default') {
    engine.outputDeviceId = savedOutputDeviceId;
    outputPreferenceExplicit = true;
  }
  const preferred = getPreferredOutputDevice(
    outputs,
    outputPreferenceExplicit ? engine.outputDeviceId : null
  );
  if (preferred !== engine.outputDeviceId) {
    engine.setOutputDevice(preferred)
      .then(() => updateOutputUI())
      .catch(error => recordDiagnosticError('Automatic output selection', error));
  }
  if (!outputPreferenceExplicit && vbCableEndpoints.playback.device?.id === preferred) {
    outputPreferenceExplicit = true;
    saveSettings({ outputDeviceId: preferred });
  }

  select.replaceChildren();
  const placeholder = document.createElement('option');
  placeholder.value = '';
  placeholder.textContent = outputs.some(device =>
    /\bCABLE Input\b.*\bVB-Audio Virtual Cable\b/i.test(device.label))
    ? 'Select an output device'
    : 'No output selected (VB-CABLE not detected)';
  placeholder.disabled = true;
  select.appendChild(placeholder);
  outputs.forEach(device => {
    const option = document.createElement('option');
    option.value = device.id;
    option.textContent = device.label;
    select.appendChild(option);
  });
  if (!outputs.some(device => device.id === engine.outputDeviceId)) {
    if (engine.outputDeviceId) {
      const unavailable = document.createElement('option');
      unavailable.value = engine.outputDeviceId;
      unavailable.textContent = `Saved output device unavailable (${engine.outputDeviceId.slice(0, 16)})`;
      unavailable.disabled = true;
      select.appendChild(unavailable);
    }
  }
  select.value = engine.outputDeviceId || '';
  engine.setAvailableOutputDevices(outputs);
  updateOutputUI();
}

document.getElementById('refreshDevices').addEventListener('click', () => {
  refreshDevices().catch(error => {
    recordDiagnosticError('Device enumeration', error);
    toast(error.message, 'error');
  });
});
document.getElementById('refreshOutputDevices').addEventListener('click', () => {
  refreshDevices().catch(error => {
    recordDiagnosticError('Output device enumeration', error);
    toast(error.message, 'error');
  });
});
deviceMgr.startWatching();
deviceMgr.on('deviceChanged', devices => {
  deviceEnumerationStatus = {
    state: 'complete',
    completedAt: new Date().toISOString(),
    inputCount: devices.inputs.length,
    labeledInputCount: devices.inputs.filter(device => device.labelAvailable).length,
    error: null
  };
  const previous = {
    playback: vbCableEndpoints.playback,
    recording: vbCableEndpoints.recording
  };
  renderDevices(devices);
  const current = vbCableEndpoints;
  for (const [role, label] of [
    ['playback', 'CABLE Input'],
    ['recording', 'CABLE Output']
  ]) {
    const before = previous[role];
    const after = current[role];
    if (before.device && !after.device) {
      recordDiagnosticError(
        'Audio endpoint disconnected',
        new Error(`${label} (${before.device.id}) is no longer available.`)
      );
    } else if (before.device && after.device &&
        before.device.id !== after.device.id) {
      recordDiagnosticError(
        'Audio endpoint changed',
        new Error(`${label} changed from ${before.device.id} to ${after.device.id}.`)
      );
    } else if (!before.device && after.device && before.status === 'not-detected') {
      recordDiagnosticError(
        'Audio endpoint reconnected',
        new Error(`${label} (${after.device.id}) is available again.`)
      );
    }
  }
});
deviceMgr.on('error', error => {
  deviceEnumerationStatus = {
    ...deviceEnumerationStatus,
    state: 'failed',
    completedAt: new Date().toISOString(),
    error: `${error.name || 'Error'}: ${error.message}`
  };
  recordDiagnosticError('Device change', error);
});
document.getElementById('audioOutputSelect').addEventListener('change', async event => {
  const deviceId = event.target.value;
  outputPreferenceExplicit = true;
  saveSettings({ outputDeviceId: deviceId });
  try {
    await engine.setOutputDevice(deviceId);
  } catch (error) {
    recordDiagnosticError('Output device selection', error);
    toast(`Could not select output device: ${error.message}`, 'error', 5000);
  }
  updateOutputUI();
});
document.getElementById('micDeviceSelect').addEventListener('change', async event => {
  if (!engineRunning) {
    engine.deviceId = event.target.value || 'default';
    updateDiagnostics();
    return;
  }
  if (engineTransition) return;
  engineTransition = true;
  updateAllEngineButtons();
  try {
    await engine.stop();
    engineRunning = false;
    updateEngineBadge(false);
    await toggleEngineCore();
  } catch (error) {
    recordDiagnosticError('Microphone switch', error);
    toast(`Microphone switch failed: ${error.message}`, 'error', 5000);
  } finally {
    engineTransition = false;
    updateAllEngineButtons();
    updateDiagnostics();
  }
});

// ── Mic Controls ──────────────────────────────────────────
function updateMuteControls() {
  syncMuteControls(engine.settings.muted, {
    checkbox: document.getElementById('micMute'),
    icon: document.getElementById('homeMuteIcon'),
    label: document.getElementById('homeMuteLabel')
  });
}

function wireSlider(id, valId, format, engineKey) {
  const el = document.getElementById(id);
  const vl = valId ? document.getElementById(valId) : null;
  el.addEventListener('input', () => {
    const v = parseFloat(el.value);
    if (vl) vl.textContent = format(v);
    engine.set(engineKey, v);
    saveSettings({ [engineKey]: v });
  });
}

wireSlider('micGain',       'micGainVal',       v => `${v.toFixed(1)}x`, 'gain');
wireSlider('micNoiseGate',  'micNoiseGateVal',  v => v.toFixed(3),       'noiseGate');
wireSlider('micCompThresh', 'micCompThreshVal', v => v.toFixed(2),       'compThresh');
wireSlider('micCompRatio',  'micCompRatioVal',  v => `${v.toFixed(1)}:1`,'compRatio');

document.getElementById('micMonitor').addEventListener('change', (e) => {
  engine.setMonitor(e.target.checked);
  updateDiagnostics();
});
document.getElementById('micMonitorVolume').addEventListener('input', event => {
  const volume = Number(event.target.value);
  engine.setMonitorVolume(volume);
  document.getElementById('micMonitorVolumeValue').textContent =
    `${Math.round(volume * 100)}%`;
  saveSettings({ monitorVolume: volume });
});
document.getElementById('micMute').addEventListener('change', (e) => {
  engine.set('muted', e.target.checked);
  updateMuteControls();
});
document.getElementById('homeMuteBtn').addEventListener('click', () => {
  const cb = document.getElementById('micMute');
  cb.checked = !cb.checked; cb.dispatchEvent(new Event('change'));
});

// ── Voice Changer UI ──────────────────────────────────────
function buildVoiceGrid() {
  const grid = document.getElementById('voiceGrid');
  const presets = VOICE_PRESETS;
  grid.innerHTML = Object.entries(presets).map(([key, p]) => `
    <div class="voice-card ${key === voicePresetToggle.activeKey ? 'active' : ''}" data-key="${key}">
      <div class="vc-icon">${iconMarkup(p.icon, 'preset-icon')}</div>
      <div class="vc-label">${p.label}</div>
    </div>`).join('');

  grid.querySelectorAll('.voice-card').forEach(card => {
    card.addEventListener('click', () => {
      if (!voiceChanger) { toast('Start engine first', 'error'); return; }
      voicePresetToggle.setActive(card.dataset.key);
      toast(`Voice: ${VOICE_PRESETS[card.dataset.key]?.label}`, 'success', 1500);
    });
  });
}

function updateVoicePresetUI(key) {
  document.querySelectorAll('.voice-card').forEach(card => {
    card.classList.toggle('active', card.dataset.key === key);
  });
  document.getElementById('homeActiveVoice').textContent =
    VOICE_PRESETS[key]?.label || key;
}

buildVoiceGrid();

wireSlider('vcPitch',      'vcPitchVal',      v => `${v.toFixed(2)}x`, 'pitch');
wireSlider('vcFormant',    'vcFormantVal',    v => `${v.toFixed(2)}x`, 'formant');
wireSlider('vcWetDry',     'vcWetDryVal',      v => `${Math.round(v*100)}%`, 'wetDry');
wireSlider('vcBassBoost',  'vcBassBoostVal',   v => `${v > 0 ? '+' : ''}${v} dB`, 'bassBoost');
wireSlider('vcTrebleBoost','vcTrebleBoostVal', v => `${v > 0 ? '+' : ''}${v} dB`, 'trebleBoost');
wireSlider('vcWidener',    'vcWidenerVal',     v => `${Math.round(v*100)}%`, 'widener');

// ── Effects ───────────────────────────────────────────────
const EFFECTS_CONFIG = [
  { id:'delay',      name:'Echo / Delay',    params:[
    { id:'delayTime',  label:'Delay Time', min:0.01, max:2,    step:0.01, def:0.3,  fmt:v=>`${v.toFixed(2)}s` },
    { id:'delayFb',    label:'Feedback',   min:0,    max:0.95, step:0.01, def:0.4,  fmt:v=>`${Math.round(v*100)}%` },
    { id:'delayMix',   label:'Mix',        min:0,    max:1,    step:0.01, def:0.4,  fmt:v=>`${Math.round(v*100)}%` }
  ]},
  { id:'chorus',     name:'Chorus',          params:[
    { id:'lfoRate',  label:'Rate',  min:0.01, max:10,  step:0.1,  def:0.5,  fmt:v=>`${v.toFixed(1)} Hz` },
    { id:'lfoDepth', label:'Depth', min:0,    max:0.05,step:0.001,def:0.003,fmt:v=>v.toFixed(3) }
  ]},
  { id:'flanger',    name:'Flanger',         params:[
    { id:'lfoRate',   label:'Rate',     min:0.01, max:10,  step:0.1, def:0.5, fmt:v=>`${v.toFixed(1)} Hz` },
    { id:'lfoDepth',  label:'Depth',    min:0,    max:0.05,step:0.001,def:0.003,fmt:v=>v.toFixed(3) }
  ]},
  { id:'reverb',     name:'Reverb',          params:[
    { id:'reverbMix',  label:'Mix',    min:0, max:1,    step:0.01, def:0.4, fmt:v=>`${Math.round(v*100)}%` },
    { id:'reverbGain', label:'Decay',  min:0, max:0.95, step:0.01, def:0.7, fmt:v=>v.toFixed(2) }
  ]},
  { id:'distortion', name:'Distortion',      params:[
    { id:'distAmount', label:'Amount', min:0, max:1, step:0.01, def:0.5, fmt:v=>`${Math.round(v*100)}%` },
    { id:'distMix',    label:'Mix',    min:0, max:1, step:0.01, def:0.5, fmt:v=>`${Math.round(v*100)}%` }
  ]},
  { id:'tremolo',    name:'Tremolo',         params:[
    { id:'tremRate',  label:'Rate',  min:0.1, max:20, step:0.1, def:5,   fmt:v=>`${v.toFixed(1)} Hz` },
    { id:'tremDepth', label:'Depth', min:0,   max:1,  step:0.01,def:0.5, fmt:v=>`${Math.round(v*100)}%` }
  ]},
  { id:'vibrato',    name:'Vibrato',         params:[
    { id:'vibRate',  label:'Rate',  min:0.1, max:20,  step:0.1,  def:5,     fmt:v=>`${v.toFixed(1)} Hz` },
    { id:'vibDepth', label:'Depth', min:0,   max:0.02,step:0.001,def:0.005, fmt:v=>v.toFixed(3) }
  ]},
  { id:'robot',      name:'Robot Voice',     params:[] },
  { id:'radio',      name:'Radio Voice',     params:[] },
  { id:'phone',      name:'Telephone',       params:[] }
];

function buildEffectsUI() {
  const grid = document.getElementById('effectsGrid');
  grid.innerHTML = EFFECTS_CONFIG.map(fx => `
    <div class="effect-card" id="fx-${fx.id}">
      <div class="effect-header">
        <span class="effect-name">${fx.name}</span>
        <label class="switch">
          <input type="checkbox" class="fx-toggle" data-fx="${fx.id}">
          <span class="slider"></span>
        </label>
      </div>
      ${fx.params.map(p => `
        <div class="prop-row">
          <label>${p.label}</label>
          <input type="range" class="fx-param" data-key="${p.id}"
            min="${p.min}" max="${p.max}" step="${p.step}" value="${p.def}">
          <span class="val fx-pval-${p.id}">${p.fmt(p.def)}</span>
        </div>`).join('')}
    </div>`).join('');

  grid.querySelectorAll('.fx-toggle').forEach(cb => {
    cb.addEventListener('change', () => {
      const effectType = cb.checked ? cb.dataset.fx : 'none';
      engine.set('effectType', effectType);
      saveSettings({ effectType });
      // Uncheck other toggles
      grid.querySelectorAll('.fx-toggle').forEach(c => {
        if (c !== cb && cb.checked) c.checked = false;
      });
    });
  });

  grid.querySelectorAll('.fx-param').forEach(sl => {
    sl.addEventListener('input', () => {
      const v = parseFloat(sl.value);
      const cfg = EFFECTS_CONFIG.flatMap(f => f.params).find(p => p.id === sl.dataset.key);
      if (cfg) {
        const valEl = document.querySelector(`.fx-pval-${sl.dataset.key}`);
        if (valEl) valEl.textContent = cfg.fmt(v);
      }
      engine.set(sl.dataset.key, v);
      saveSettings({ [sl.dataset.key]: v });
    });
  });
}
buildEffectsUI();

// ── Equalizer ─────────────────────────────────────────────
const EQ_FREQS  = [31,62,125,250,500,1000,2000,4000,8000,16000];
const EQ_LABELS = ['31','62','125','250','500','1K','2K','4K','8K','16K'];

function buildEqUI() {
  const container = document.getElementById('eqBands');
  container.innerHTML = EQ_FREQS.map((freq, i) => `
    <div class="eq-band">
      <label>${EQ_LABELS[i]}</label>
      <input type="range" class="eq-slider" data-band="${i}"
        min="-15" max="15" step="0.5" value="0" orient="vertical">
      <span class="eq-val" id="eqVal${i}">0</span>
    </div>`).join('');

  container.querySelectorAll('.eq-slider').forEach(sl => {
    sl.addEventListener('input', () => {
      const band = parseInt(sl.dataset.band);
      const gain = parseFloat(sl.value);
      document.getElementById(`eqVal${band}`).textContent = gain;
      engine.setEqBand(band, EQ_FREQS[band], gain, 1.4);
      saveSettings({ eqBands: getEqValues() });
      drawEqCurve();
    });
  });
}
buildEqUI();

function getEqValues() {
  return Array.from(document.querySelectorAll('.eq-slider')).map(s => parseFloat(s.value));
}

function setEqValues(gains) {
  document.querySelectorAll('.eq-slider').forEach((sl, i) => {
    sl.value = gains[i] || 0;
    document.getElementById(`eqVal${i}`).textContent = gains[i] || 0;
    engine.setEqBand(i, EQ_FREQS[i], gains[i] || 0, 1.4);
  });
  saveSettings({ eqBands: getEqValues() });
  drawEqCurve();
}

const EQ_PRESETS_DATA = {
  flat:    [0,0,0,0,0,0,0,0,0,0],
  bass:    [8,6,4,2,0,0,0,0,0,0],
  vocal:   [-2,-2,0,3,5,5,4,2,0,-1],
  treble:  [0,0,0,0,0,2,4,6,8,8],
  vshaped: [6,4,2,0,-2,-2,0,2,4,6],
  reset:   [0,0,0,0,0,0,0,0,0,0]
};

document.querySelectorAll('[data-eq]').forEach(btn => {
  btn.addEventListener('click', () => {
    setEqValues(EQ_PRESETS_DATA[btn.dataset.eq] || EQ_PRESETS_DATA.flat);
  });
});

function drawEqCurve() {
  const canvas = document.getElementById('eqCanvas');
  const ctx    = canvas.getContext('2d');
  const W = canvas.width, H = canvas.height;
  ctx.clearRect(0,0,W,H);

  const gains = getEqValues();
  ctx.strokeStyle = '#00ffff';
  ctx.lineWidth   = 2;
  ctx.shadowColor = '#00ffff';
  ctx.shadowBlur  = 8;
  ctx.beginPath();

  for (let x = 0; x < W; x++) {
    const freq  = 20 * Math.pow(20000/20, x/W);
    let   total = 0;
    EQ_FREQS.forEach((f, i) => {
      const dist = Math.abs(Math.log2(freq/f));
      total += gains[i] * Math.exp(-dist * dist * 2);
    });
    const y = H/2 - (total / 15) * (H/2 - 10);
    x === 0 ? ctx.moveTo(x,y) : ctx.lineTo(x,y);
  }
  ctx.stroke();
  ctx.shadowBlur = 0;

  // Grid lines
  ctx.strokeStyle = 'rgba(0,255,255,0.1)';
  ctx.lineWidth   = 1;
  ctx.beginPath(); ctx.moveTo(0,H/2); ctx.lineTo(W,H/2); ctx.stroke();
}
drawEqCurve();

// ── Soundboard ────────────────────────────────────────────
document.getElementById('sbImport').addEventListener('click', () =>
  document.getElementById('sbFileInput').click()
);
document.getElementById('sbFileInput').addEventListener('change', async (e) => {
  if (!soundboard) { toast('Start engine first', 'error'); return; }
  for (const file of e.target.files) {
    await soundboard.importFile(file);
    toast(`Imported: ${file.name}`, 'success', 2000);
  }
  buildSoundboardUI();
  e.target.value = '';
});
document.getElementById('sbStopAll').addEventListener('click', () => {
  soundboard?.stopAll();
  toast('All sounds stopped', 'info', 1500);
});

document.getElementById('sbSearch').addEventListener('input', buildSoundboardUI);
document.getElementById('sbCategoryFilter').addEventListener('change', buildSoundboardUI);

function buildSoundboardUI() {
  if (!soundboard) return;
  const grid    = document.getElementById('sbGrid');
  const search  = document.getElementById('sbSearch').value.toLowerCase();
  const catFilter = document.getElementById('sbCategoryFilter').value;
  let   sounds  = soundboard.getAll();

  // Update category filter
  const cats = [...new Set(sounds.map(s => s.category))];
  const catSel = document.getElementById('sbCategoryFilter');
  const curVal = catSel.value;
  catSel.innerHTML = '<option value="">All Categories</option>' +
    cats.map(c => `<option value="${c}">${c}</option>`).join('');
  catSel.value = curVal;

  if (search)    sounds = sounds.filter(s => s.name.toLowerCase().includes(search));
  if (catFilter) sounds = sounds.filter(s => s.category === catFilter);

  const active = soundboard.getActive();
  grid.innerHTML = sounds.map(s => `
    <div class="sb-card ${active.includes(s.id) ? 'playing' : ''}" id="sbc-${s.id}">
      <div class="sb-name" title="${s.name}">${s.id === active[0] ? iconMarkup('activity') : ''}${s.name}</div>
      <div class="sb-controls">
        <button class="sb-btn sb-play" data-id="${s.id}" aria-label="Play ${s.name}">${iconMarkup('play')}</button>
        <button class="sb-btn sb-stop" data-id="${s.id}" aria-label="Stop ${s.name}">${iconMarkup('stop')}</button>
        <input type="range" class="sb-vol" data-id="${s.id}"
          min="0" max="2" step="0.01" value="${s.volume}">
      </div>
      <div style="display:flex;gap:4px;margin-top:6px;align-items:center;">
        <label class="switch" style="transform:scale(0.75);transform-origin:left">
          <input type="checkbox" class="sb-loop" data-id="${s.id}" ${s.loop?'checked':''}>
          <span class="slider"></span>
        </label>
        <span style="font-size:10px;color:#667788">Loop</span>
        <label class="switch" style="transform:scale(0.75);transform-origin:left;margin-left:8px">
          <input type="checkbox" class="sb-fav" data-id="${s.id}" ${s.favorite?'checked':''}>
          <span class="slider"></span>
        </label>
        ${iconMarkup('star')}
      </div>
      <button class="sb-delete" data-id="${s.id}" aria-label="Delete ${s.name}">${iconMarkup('trash')}</button>
    </div>`).join('');

  grid.querySelectorAll('.sb-play').forEach(btn => {
    btn.addEventListener('click', () => { soundboard.play(btn.dataset.id); setTimeout(buildSoundboardUI,100); });
  });
  grid.querySelectorAll('.sb-stop').forEach(btn => {
    btn.addEventListener('click', () => { soundboard.stop(btn.dataset.id); setTimeout(buildSoundboardUI,100); });
  });
  grid.querySelectorAll('.sb-vol').forEach(sl => {
    sl.addEventListener('input', () => soundboard.setVolume(sl.dataset.id, parseFloat(sl.value)));
  });
  grid.querySelectorAll('.sb-loop').forEach(cb => {
    cb.addEventListener('change', () => soundboard.setLoop(cb.dataset.id, cb.checked));
  });
  grid.querySelectorAll('.sb-fav').forEach(cb => {
    cb.addEventListener('change', () => soundboard.setFavorite(cb.dataset.id, cb.checked));
  });
  grid.querySelectorAll('.sb-delete').forEach(btn => {
    btn.addEventListener('click', () => { soundboard.delete(btn.dataset.id); buildSoundboardUI(); });
  });
}

// ── Hotkeys ───────────────────────────────────────────────
function buildHotkeyUI() {
  const list     = document.getElementById('hotkeyList');
  const bindings = hotkeys.getBindings();
  const reverse  = {};
  Object.entries(bindings).forEach(([combo, action]) => { reverse[action] = combo; });

  list.innerHTML = HOTKEY_ACTIONS.map(a => `
    <div class="hotkey-item">
      <span class="hk-label">${a.label}</span>
      <span class="hk-combo" id="hkc-${a.id}" data-action="${a.id}">${reverse[a.id] || 'Not bound'}</span>
      <button class="hk-clear" data-action="${a.id}" aria-label="Clear ${a.label} hotkey">${iconMarkup('close')}</button>
    </div>`).join('');

  list.querySelectorAll('.hk-combo').forEach(el => {
    el.addEventListener('click', () => {
      el.textContent = 'Press key...';
      el.classList.add('capturing');
      hotkeys.captureNext((combo) => {
        const result = hotkeys.bind(combo, el.dataset.action);
        if (result.conflict) {
          toast(`Conflict with: ${result.conflict}`, 'error');
        } else {
          el.textContent = combo;
          if (el.dataset.action === 'toggle_panel') {
            syncPanelHotkeys().then(() => {
              toast(`Bound: ${combo}`, 'success', 1500);
            }).catch(error => {
              hotkeys.unbind(combo);
              buildHotkeyUI();
              syncPanelHotkeys().catch(syncError => {
                recordDiagnosticError('Panel hotkey rollback', syncError);
              });
              recordDiagnosticError('Panel hotkey registration', error);
              toast(`Panel hotkey unavailable: ${error.message}`, 'error', 5000);
            });
          } else {
            toast(`Bound: ${combo}`, 'success', 1500);
          }
        }
        el.classList.remove('capturing');
      });
    });
  });

  list.querySelectorAll('.hk-clear').forEach(btn => {
    btn.addEventListener('click', () => {
      const action = btn.dataset.action;
      hotkeys.unbindAction(action);
      document.getElementById(`hkc-${btn.dataset.action}`).textContent = 'Not bound';
      if (action === 'toggle_panel') {
        syncPanelHotkeys().catch(error => {
          recordDiagnosticError('Panel hotkey unregistration', error);
          toast(`Panel hotkey could not be cleared: ${error.message}`, 'error', 5000);
        });
      }
    });
  });
}
buildHotkeyUI();

function syncPanelHotkeys() {
  if (!desktopApi?.window?.setPanelHotkeys) {
    return Promise.reject(new Error('Panel hotkeys require the Electron desktop app.'));
  }
  const accelerators = hotkeys.getForAction('toggle_panel');
  const update = panelHotkeySync.catch(() => {})
    .then(() => desktopApi.window.setPanelHotkeys(accelerators));
  panelHotkeySync = update;
  return update;
}

let panelHotkeySync = Promise.resolve();
const removeHotkeyActionListener = hotkeys.on('action', ({ action }) => {
  switch (action) {
    case 'toggle_engine':        toggleEngine(); break;
    case 'toggle_mute': {
      const cb = document.getElementById('micMute');
      cb.checked = !cb.checked; cb.dispatchEvent(new Event('change')); break;
    }
    case 'toggle_monitor': {
      const cb = document.getElementById('micMonitor');
      cb.checked = !cb.checked; engine.setMonitor(cb.checked); break;
    }
    case 'stop_all_sounds': soundboard?.stopAll(); break;
    case 'toggle_voice_changer': {
      if (!engineRunning || !voiceChanger) {
        toast('Start engine first', 'error');
        break;
      }
      const activeKey = voicePresetToggle.toggle();
      if (!activeKey) {
        toast('Select a voice preset first', 'error');
        break;
      }
      toast(activeKey === 'none'
        ? 'Voice changer disabled'
        : `Voice: ${VOICE_PRESETS[activeKey]?.label || activeKey}`, 'info', 1500);
      break;
    }
    case 'preset_next':
    case 'preset_prev': {
      if (!voiceChanger) break;
      const keys  = Object.keys(VOICE_PRESETS);
      const cur   = document.querySelector('.voice-card.active')?.dataset.key || 'none';
      const idx   = keys.indexOf(cur);
      const next  = action === 'preset_next'
        ? keys[(idx+1) % keys.length]
        : keys[(idx - 1 + keys.length) % keys.length];
      voicePresetToggle.setActive(next);
      toast(`Voice: ${VOICE_PRESETS[next].label}`, 'info', 1200);
      break;
    }
  }
});

if (desktopApi?.window?.setPanelHotkeys) {
  syncPanelHotkeys().catch(error => {
    hotkeys.unbindAction('toggle_panel');
    buildHotkeyUI();
    syncPanelHotkeys().catch(syncError => {
      recordDiagnosticError('Panel hotkey recovery', syncError);
    });
    recordDiagnosticError('Panel hotkey registration', error);
    toast(`Panel hotkey unavailable: ${error.message}`, 'error', 5000);
  });
} else if (hotkeys.getForAction('toggle_panel').length) {
  hotkeys.unbindAction('toggle_panel');
  buildHotkeyUI();
  toast('Panel toggle hotkey is available only in the Electron app.', 'error', 5000);
}

// ── Visualizer controls ───────────────────────────────────
document.querySelectorAll('[data-mode]').forEach(btn => {
  btn.addEventListener('click', () => {
    document.querySelectorAll('[data-mode]').forEach(b => b.classList.remove('active'));
    btn.classList.add('active');
    visualizer.setMode(btn.dataset.mode);
  });
});

// ── Settings ──────────────────────────────────────────────
document.getElementById('settSnow').addEventListener('change', (e) => {
  window._snowEnabled?.(e.target.checked);
  saveSettings({ snow: e.target.checked });
});
document.getElementById('settRainbow').addEventListener('change', (e) => {
  document.getElementById('panel').classList.toggle('rainbow-border', e.target.checked);
  saveSettings({ rainbow: e.target.checked });
});
const startupRow = document.getElementById('settStartupRow');
const startupToggle = document.getElementById('settStartup');
if (!desktopApi?.window?.getStartupOnLogin) {
  startupRow.hidden = true;
} else {
  desktopApi.window.getStartupOnLogin().then(setting => {
    startupRow.hidden = !setting.supported;
    startupToggle.checked = setting.enabled;
  }).catch(error => {
    startupRow.hidden = true;
    recordDiagnosticError('Windows startup preference query', error);
  });
}
startupToggle.addEventListener('change', async () => {
  const requested = startupToggle.checked;
  startupToggle.disabled = true;
  try {
    const setting = await desktopApi.window.setStartupOnLogin(requested);
    if (!setting.supported) throw new Error('Windows startup is not supported by this build.');
    startupToggle.checked = setting.enabled;
    toast(setting.enabled ? 'Start with Windows enabled for this user' :
      'Start with Windows disabled for this user', 'success');
  } catch (error) {
    startupToggle.checked = !requested;
    recordDiagnosticError('Windows startup preference update', error);
    toast(`Could not update Windows startup preference: ${error.message}`, 'error', 6000);
  } finally {
    startupToggle.disabled = false;
  }
});
document.getElementById('settExport').addEventListener('click', () => {
  const data = JSON.stringify(loadSettings(), null, 2);
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([data], { type:'application/json' }));
  a.download = 'hookmic-settings.json';
  a.click();
});
document.getElementById('settImport').addEventListener('click', () => {
  const inp = document.createElement('input');
  inp.type = 'file'; inp.accept = '.json';
  inp.onchange = async (e) => {
    const text = await e.target.files[0].text();
    const data = JSON.parse(text);
    Object.entries(data).forEach(([k,v]) => saveSettings({ [k]: v }));
    toast('Settings imported', 'success');
    applyCurrentSettings();
  };
  inp.click();
});
document.getElementById('settReset').addEventListener('click', () => {
  if (!confirm('Reset all settings?')) return;
  localStorage.clear();
  toast('Reset complete', 'info');
  location.reload();
});

// ── Apply saved settings on load ──────────────────────────
function applyCurrentSettings() {
  const s = loadSettings();
  const controlIds = {
    gain: 'micGain',
    noiseGate: 'micNoiseGate',
    compThresh: 'micCompThresh',
    compRatio: 'micCompRatio',
    pitch: 'vcPitch',
    formant: 'vcFormant',
    wetDry: 'vcWetDry',
    bassBoost: 'vcBassBoost',
    trebleBoost: 'vcTrebleBoost',
    widener: 'vcWidener'
  };

  Object.entries(engine.settings).forEach(([key, defaultValue]) => {
    const value = s[key];
    if (typeof value !== typeof defaultValue ||
        (typeof value === 'number' && !Number.isFinite(value))) return;
    engine.set(key, value);
    const control = document.getElementById(controlIds[key]) ||
      document.querySelector(`.fx-param[data-key="${key}"]`);
    if (control) control.value = value;
  });
  updateMuteControls();
  const savedMonitorVolume = typeof s.monitorVolume === 'number' &&
    Number.isFinite(s.monitorVolume)
    ? Math.max(0, Math.min(1, s.monitorVolume))
    : 0.8;
  document.getElementById('micMonitorVolume').value = savedMonitorVolume;
  document.getElementById('micMonitorVolumeValue').textContent =
    `${Math.round(savedMonitorVolume * 100)}%`;
  engine.setMonitorVolume(savedMonitorVolume);
  if (typeof s.outputDeviceId === 'string' && s.outputDeviceId &&
      s.outputDeviceId !== 'default' &&
      s.outputDeviceId !== engine.outputDeviceId) {
    outputPreferenceExplicit = true;
    engine.setOutputDevice(s.outputDeviceId)
      .then(() => updateOutputUI())
      .catch(error => recordDiagnosticError('Restore output device', error));
    const outputSelect = document.getElementById('audioOutputSelect');
    if (![...outputSelect.options].some(option => option.value === s.outputDeviceId)) {
      const unavailable = document.createElement('option');
      unavailable.value = s.outputDeviceId;
      unavailable.textContent = `Saved output device unavailable (${s.outputDeviceId.slice(0, 16)})`;
      unavailable.disabled = true;
      outputSelect.appendChild(unavailable);
    }
    if (typeof s.outputDeviceId === 'string' && s.outputDeviceId) {
      outputPreferenceExplicit = true;
    }
    outputSelect.value = s.outputDeviceId;
  }

  if (Array.isArray(s.eqBands) && s.eqBands.length === EQ_FREQS.length &&
      s.eqBands.every(value => Number.isFinite(value) && value >= -15 && value <= 15)) {
    setEqValues(s.eqBands);
  }
  document.querySelectorAll('.fx-toggle').forEach(toggle => {
    toggle.checked = toggle.dataset.fx === engine.settings.effectType;
  });
  document.querySelectorAll('.fx-param').forEach(control => {
    const config = EFFECTS_CONFIG.flatMap(effect => effect.params)
      .find(param => param.id === control.dataset.key);
    const value = document.querySelector(`.fx-pval-${control.dataset.key}`);
    if (config && value) value.textContent = config.fmt(Number(control.value));
  });

  document.getElementById('micGainVal').textContent = `${engine.settings.gain.toFixed(1)}x`;
  document.getElementById('micNoiseGateVal').textContent = engine.settings.noiseGate.toFixed(3);
  document.getElementById('micCompThreshVal').textContent = engine.settings.compThresh.toFixed(2);
  document.getElementById('micCompRatioVal').textContent = `${engine.settings.compRatio.toFixed(1)}:1`;
  document.getElementById('vcPitchVal').textContent = `${engine.settings.pitch.toFixed(2)}x`;
  document.getElementById('vcFormantVal').textContent = `${engine.settings.formant.toFixed(2)}x`;
  document.getElementById('vcWetDryVal').textContent = `${Math.round(engine.settings.wetDry * 100)}%`;
  document.getElementById('vcBassBoostVal').textContent = `${engine.settings.bassBoost > 0 ? '+' : ''}${engine.settings.bassBoost} dB`;
  document.getElementById('vcTrebleBoostVal').textContent = `${engine.settings.trebleBoost > 0 ? '+' : ''}${engine.settings.trebleBoost} dB`;
  document.getElementById('vcWidenerVal').textContent = `${Math.round(engine.settings.widener * 100)}%`;

  if (s.snow        === false) { document.getElementById('settSnow').checked = false; window._snowEnabled?.(false); }
  if (s.rainbow     === true)  { document.getElementById('settRainbow').checked = true; document.getElementById('panel').classList.add('rainbow-border'); }
}

// ── Splash ────────────────────────────────────────────────
(async function splash() {
  const fill   = document.getElementById('splashFill');
  const status = document.getElementById('splashStatus');
  const steps  = [
    [20, 'Initializing Audio Engine...'],
    [40, 'Loading Voice Presets...'],
    [60, 'Enumerating devices...'],
    [80, 'Building UI...'],
    [100,'Ready.']
  ];
  for (const [pct, msg] of steps) {
    fill.style.width = `${pct}%`;
    status.textContent = msg;
    await new Promise(r => setTimeout(r, 300));
  }
  try {
    await refreshDevices();
  } catch (error) {
    recordDiagnosticError('Initial device enumeration', error);
    toast(`Could not enumerate audio devices: ${error.message}`, 'error', 5000);
  }
  applyCurrentSettings();
  updateDiagnostics();
  document.getElementById('splash').classList.add('hidden');
  setTimeout(() => document.getElementById('splash').remove(), 600);
  toast('Hook Mic Pro loaded', 'success');
})();

window.addEventListener('beforeunload', () => {
  clearInterval(diagnosticsTimer);
  removeNativeHostStatusListener?.();
  removeTrayMicrophoneActionListener?.();
  removeHotkeyActionListener();
  hotkeys.dispose();
  clearTimeout(recordingTimeout);
  recordingSession?.recorders.forEach(recorder => {
    if (recorder.state !== 'inactive') recorder.stop();
  });
  clearRecordingComparison();
  audioBridge.dispose();
  deviceMgr.dispose();
  soundboard?.stopAll();
  visualizer.stop();
  if (engine.running || engine.ctx) {
    engine.stop().catch(err => console.error('[Panel] Engine cleanup failed:', err));
  }
});
