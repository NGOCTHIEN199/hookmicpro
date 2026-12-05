// ============================================================
// HOOK MIC PRO — Main App Controller
// ============================================================

import { AudioEngine }   from '../audio/audio-engine.js';
import { AudioBridge }  from '../audio/audio-bridge.js';
import { VoiceChanger, VOICE_PRESETS } from '../audio/voice-changer.js';
import { Soundboard }    from '../audio/soundboard.js';
import { DeviceManager } from '../audio/device-manager.js';
import { Visualizer }    from '../audio/visualizer.js';
import { HotkeySystem, HOTKEY_ACTIONS } from '../audio/hotkeys.js';

// ── Core instances ────────────────────────────────────────
const engine      = new AudioEngine();
const audioBridge = new AudioBridge(engine);
const deviceMgr   = new DeviceManager();
const hotkeys     = new HotkeySystem();
const visualizer  = new Visualizer();
let   voiceChanger = null;
let   soundboard   = null;

// ── Settings storage ──────────────────────────────────────
function loadSettings() {
  try { return JSON.parse(localStorage.getItem('hookmic_settings') || '{}'); }
  catch { return {}; }
}
function saveSettings(patch) {
  const s = { ...loadSettings(), ...patch };
  localStorage.setItem('hookmic_settings', JSON.stringify(s));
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

async function toggleEngine() {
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
      engineRunning = true;
      voiceChanger  = new VoiceChanger(engine);
      soundboard    = new Soundboard(engine.ctx, engine.getOutputStream());
      buildSoundboardUI();
      visualizer.attach(engine.getAnalyserOut(), document.getElementById('visCanvas'));
      updateEngineBadge(true);
      toast('Engine started ✓', 'success');
      applyCurrentSettings();
    } catch (err) {
      toast(`Failed: ${err.message}`, 'error', 5000);
      console.error(err);
    }
  }
  updateAllEngineButtons();
}

function updateEngineBadge(on) {
  const badge = document.getElementById('engineBadge');
  badge.textContent = on ? '● ONLINE' : '● OFFLINE';
  badge.className   = 'title-badge' + (on ? ' online' : '');
  document.getElementById('homeEngineIndicator').textContent = on ? 'ONLINE'  : 'OFFLINE';
  document.getElementById('homeEngineIndicator').className   = 'hsc-indicator' + (on ? ' online' : '');
  document.getElementById('homeVirtualStatus').textContent   = on
    ? 'Processed stream is local to this app; no system microphone device is installed'
    : 'No system virtual microphone driver is installed';
}

function updateAllEngineButtons() {
  const label = engineRunning ? '■ STOP ENGINE' : '▶ START ENGINE';
  document.getElementById('homeToggleEngine').textContent = label;
  document.getElementById('micToggleEngine').textContent  = label;
}

document.getElementById('homeToggleEngine').addEventListener('click', toggleEngine);
document.getElementById('micToggleEngine').addEventListener('click',  toggleEngine);

// ── Engine events ─────────────────────────────────────────
engine.on('meters', (data) => {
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
  document.getElementById('visMeterInVal').textContent  = isFinite(inDb)  ? `${inDb} dB`  : '-∞';
  document.getElementById('visMeterOutVal').textContent = isFinite(outDb) ? `${outDb} dB` : '-∞';
});

engine.on('deviceDisconnected', () => {
  toast('⚠ Microphone disconnected', 'error');
  engineRunning = false;
  updateEngineBadge(false);
  updateAllEngineButtons();
});

engine.on('error', ({ error }) => {
  if (!engineRunning) return;
  engineRunning = false;
  updateEngineBadge(false);
  updateAllEngineButtons();
  toast(error.message, 'error', 5000);
});

function updateBridgeStatus({ status, detail, droppedFrames }) {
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
}

audioBridge.on('status', updateBridgeStatus);
audioBridge.on('error', error => toast(error.message, 'error', 5000));
audioBridge.on('metrics', metrics => {
  document.getElementById('bridgeSampleRate').textContent = `${metrics.sampleRate} Hz`;
  document.getElementById('bridgeChannels').textContent = String(metrics.channels);
  document.getElementById('bridgeFrames').textContent = String(metrics.framesReceived);
  document.getElementById('bridgePeaks').textContent =
    `${(metrics.channelPeaks[0] * 100).toFixed(1)}% / ${(metrics.channelPeaks[1] * 100).toFixed(1)}%`;
});
audioBridge.on('backpressure', ({ droppedFrames }) => {
  document.getElementById('bridgeDropped').textContent = String(droppedFrames);
});

document.getElementById('bridgeConnect').addEventListener('click', () => {
  const tokenInput = document.getElementById('bridgeToken');
  if (audioBridge.connect(tokenInput.value)) tokenInput.value = '';
});
document.getElementById('bridgeDisconnect').addEventListener('click', () => {
  audioBridge.disconnect();
});

// ── Device Manager ────────────────────────────────────────
async function refreshDevices() {
  const devs = await deviceMgr.enumerate();
  const sel  = document.getElementById('micDeviceSelect');
  sel.innerHTML = devs.inputs.map(d =>
    `<option value="${d.id}">${d.label}</option>`
  ).join('');
  renderDeviceLists(devs);
}

function renderDeviceLists(devs) {
  const inList  = document.getElementById('inputDeviceList');
  const outList = document.getElementById('outputDeviceList');
  inList.innerHTML  = devs.inputs.map(d => `
    <div class="device-item">
      <div class="device-name">${d.label}</div>
      <div class="device-id">${d.id.slice(0,16)}…</div>
    </div>`).join('');
  outList.innerHTML = devs.outputs.map(d => `
    <div class="device-item">
      <div class="device-name">${d.label}</div>
      <div class="device-id">${d.id.slice(0,16)}…</div>
    </div>`).join('');
}

document.getElementById('refreshDevices').addEventListener('click', refreshDevices);
deviceMgr.startWatching();

// ── Mic Controls ──────────────────────────────────────────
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

wireSlider('micGain',       'micGainVal',       v => `${v.toFixed(1)}×`, 'gain');
wireSlider('micNoiseGate',  'micNoiseGateVal',  v => v.toFixed(3),       'noiseGate');
wireSlider('micCompThresh', 'micCompThreshVal', v => v.toFixed(2),       'compThresh');
wireSlider('micCompRatio',  'micCompRatioVal',  v => `${v.toFixed(1)}:1`,'compRatio');

document.getElementById('micMonitor').addEventListener('change', (e) => {
  engine.setMonitor(e.target.checked);
});
document.getElementById('micMute').addEventListener('change', (e) => {
  engine.set('muted', e.target.checked);
  document.getElementById('homeMuteBtn').textContent = e.target.checked ? '🔊 UNMUTE' : '🔇 MUTE';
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
    <div class="voice-card ${key === 'none' ? 'active' : ''}" data-key="${key}">
      <div class="vc-icon">${p.icon}</div>
      <div class="vc-label">${p.label}</div>
    </div>`).join('');

  grid.querySelectorAll('.voice-card').forEach(card => {
    card.addEventListener('click', () => {
      if (!voiceChanger) { toast('Start engine first', 'error'); return; }
      voiceChanger.apply(card.dataset.key);
      grid.querySelectorAll('.voice-card').forEach(c => c.classList.remove('active'));
      card.classList.add('active');
      document.getElementById('homeActiveVoice').textContent =
        VOICE_PRESETS[card.dataset.key]?.label || card.dataset.key;
      toast(`Voice: ${VOICE_PRESETS[card.dataset.key]?.label}`, 'success', 1500);
    });
  });
}
buildVoiceGrid();

wireSlider('vcPitch',      'vcPitchVal',      v => `${v.toFixed(2)}×`, 'pitch');
wireSlider('vcFormant',    'vcFormantVal',     v => `${v.toFixed(2)}×`, 'formant');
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
      <div class="sb-name" title="${s.name}">${s.id === active[0] ? '▶ ' : ''}${s.name}</div>
      <div class="sb-controls">
        <button class="sb-btn sb-play" data-id="${s.id}">▶</button>
        <button class="sb-btn sb-stop" data-id="${s.id}">■</button>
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
        <span style="font-size:10px;color:#667788">★</span>
      </div>
      <span class="sb-delete" data-id="${s.id}">🗑</span>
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
      <span class="hk-clear" data-action="${a.id}">✕</span>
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
          toast(`Bound: ${combo}`, 'success', 1500);
        }
        el.classList.remove('capturing');
      });
    });
  });

  list.querySelectorAll('.hk-clear').forEach(btn => {
    btn.addEventListener('click', () => {
      hotkeys.unbindAction(btn.dataset.action);
      document.getElementById(`hkc-${btn.dataset.action}`).textContent = 'Not bound';
    });
  });
}
buildHotkeyUI();

hotkeys.on('action', ({ action }) => {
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
    case 'preset_next':
    case 'preset_prev': {
      if (!voiceChanger) break;
      const keys  = Object.keys(VOICE_PRESETS);
      const cur   = document.querySelector('.voice-card.active')?.dataset.key || 'none';
      const idx   = keys.indexOf(cur);
      const next  = action === 'preset_next'
        ? keys[(idx+1) % keys.length]
        : keys[(idx - 1 + keys.length) % keys.length];
      document.querySelectorAll('.voice-card').forEach(c => {
        c.classList.toggle('active', c.dataset.key === next);
      });
      voiceChanger.apply(next);
      toast(`Voice: ${VOICE_PRESETS[next].label}`, 'info', 1200);
      break;
    }
  }
});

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
    toast('Settings imported ✓', 'success');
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

  document.getElementById('micGainVal').textContent = `${engine.settings.gain.toFixed(1)}×`;
  document.getElementById('micNoiseGateVal').textContent = engine.settings.noiseGate.toFixed(3);
  document.getElementById('micCompThreshVal').textContent = engine.settings.compThresh.toFixed(2);
  document.getElementById('micCompRatioVal').textContent = `${engine.settings.compRatio.toFixed(1)}:1`;
  document.getElementById('vcPitchVal').textContent = `${engine.settings.pitch.toFixed(2)}×`;
  document.getElementById('vcFormantVal').textContent = `${engine.settings.formant.toFixed(2)}×`;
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
  await refreshDevices();
  applyCurrentSettings();
  document.getElementById('splash').classList.add('hidden');
  setTimeout(() => document.getElementById('splash').remove(), 600);
  toast('Hook Mic Pro loaded ✓', 'success');
})();

window.addEventListener('beforeunload', () => {
  audioBridge.dispose();
  soundboard?.stopAll();
  visualizer.stop();
  if (engine.running) {
    engine.stop().catch(err => console.error('[Panel] Engine cleanup failed:', err));
  }
});
