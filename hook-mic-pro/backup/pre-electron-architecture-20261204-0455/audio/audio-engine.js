// ============================================================
// HOOK MIC PRO — Audio Engine
// ============================================================

export class AudioEngine {
  constructor() {
    this.ctx           = null;
    this.workletNode   = null;
    this.sourceNode    = null;
    this.analyserIn    = null;
    this.analyserOut   = null;
    this.rawDestNode   = null;
    this.destNode      = null;
    this.stream        = null;
    this.monitorGain   = null;
    this.running       = false;
    this.bridgeEnabled = false;
    this._startPromise = null;
    this._stopPromise  = null;
    this._lifecycleId = 0;
    this.deviceId      = 'default';
    this.outputDeviceId = 'default';
    this._listeners    = {};
    this.meters        = {
      inPeak: 0, outPeak: 0,
      inPeakL: 0, inPeakR: 0, outPeakL: 0, outPeakR: 0,
      inRmsL: 0, inRmsR: 0, outRmsL: 0, outRmsR: 0,
      inputClippedSamples: 0, limiterHits: 0
    };
    this.permissionStatus = 'unknown';
    this.workletStatus = 'not loaded';
    this.lastError = null;
    this.inputTrackMuted = false;
    this._contextStateListener = null;
    this._deviceChangeListener = null;
    this._resumeInProgress = false;
    this.settings = {
      gain: 1.0, noiseGate: 0.015, compThresh: 0.7,
      compRatio: 4.0, muted: false, effectType: 'none',
      wetDry: 1.0, pitch: 1.0, formant: 1.0,
      delayTime: 0.3, delayFb: 0.4, delayMix: 0.4,
      lfoRate: 0.5, lfoDepth: 0.003,
      reverbMix: 0.4, reverbGain: 0.7,
      distAmount: 0.5, distMix: 0.5,
      tremRate: 5, tremDepth: 0.5,
      vibRate: 5, vibDepth: 0.005,
      bassBoost: 0, trebleBoost: 0,
      widener: 0
    };
    this.eqBands = [
      {freq:31,   gainDb:0, q:1.4},
      {freq:62,   gainDb:0, q:1.4},
      {freq:125,  gainDb:0, q:1.4},
      {freq:250,  gainDb:0, q:1.4},
      {freq:500,  gainDb:0, q:1.4},
      {freq:1000, gainDb:0, q:1.4},
      {freq:2000, gainDb:0, q:1.4},
      {freq:4000, gainDb:0, q:1.4},
      {freq:8000, gainDb:0, q:1.4},
      {freq:16000,gainDb:0, q:1.4}
    ];
  }

  on(event, cb) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(cb);
    return () => {
      this._listeners[event] = (this._listeners[event] || []).filter(listener => listener !== cb);
    };
  }

  emit(event, data) {
    (this._listeners[event] || []).forEach(cb => cb(data));
  }

  async start(deviceId) {
    if (this._startPromise) return this._startPromise;
    const startPromise = this._start(deviceId);
    this._startPromise = startPromise;
    try {
      return await startPromise;
    } finally {
      if (this._startPromise === startPromise) this._startPromise = null;
    }
  }

  async _start(deviceId) {
    if (this._stopPromise) await this._stopPromise;
    if (this.running || this.ctx) await this.stop();
    const lifecycleId = ++this._lifecycleId;
    this.deviceId = deviceId || this.deviceId;
    this.lastError = null;
    this.permissionStatus = 'unknown';
    this.workletStatus = 'not loaded';

    try {
      if (!globalThis.AudioContext) {
        throw new Error('Web Audio is not available in this browser.');
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone capture is unavailable. Check browser permissions and use a supported secure context.');
      }

      this.ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
      const context = this.ctx;
      this._contextStateListener = () => this._handleContextState(context);
      context.addEventListener?.('statechange', this._contextStateListener);
      if (!context.audioWorklet) {
        throw new Error('AudioWorklet is not supported by this browser.');
      }
      if (context.state === 'suspended') await context.resume();
      this._assertStartCurrent(lifecycleId);

      this.workletStatus = 'loading';
      this.emit('diagnostics', this.getDiagnostics());
      const workletUrl = globalThis.chrome?.runtime?.getURL
        ? chrome.runtime.getURL('audio/audio-worklet-processor.js')
        : new URL('./audio-worklet-processor.js', import.meta.url).href;
      await context.audioWorklet.addModule(workletUrl);
      this._assertStartCurrent(lifecycleId);
      this.workletStatus = 'ready';

      this.permissionStatus = 'requesting';
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: this.deviceId !== 'default' ? { exact: this.deviceId } : undefined,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: { ideal: 2 },
          sampleRate: { ideal: 48000 }
        },
        video: false
      });
      if (lifecycleId !== this._lifecycleId) {
        stream.getTracks().forEach(track => track.stop());
        this._assertStartCurrent(lifecycleId);
      }
      this.stream = stream;
      this.permissionStatus = 'granted';

      if (context.state === 'suspended') await context.resume();
      this._assertStartCurrent(lifecycleId);

      this.sourceNode  = context.createMediaStreamSource(this.stream);
      this.analyserIn  = context.createAnalyser();
      this.analyserIn.fftSize = 2048;
      this.analyserOut = context.createAnalyser();
      this.analyserOut.fftSize = 2048;
      this.rawDestNode = context.createMediaStreamDestination();

      this.workletNode = new AudioWorkletNode(context, 'hook-mic-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      this.workletNode.addEventListener('processorerror', () => {
        const error = new Error('AudioWorklet processor failed and the audio engine stopped.');
        this.workletStatus = 'error';
        this.lastError = error.message;
        this.emit('error', { error, phase: 'processor' });
        this.stop().catch(err => console.error('[AudioEngine] stop after processor failure failed:', err));
      }, { once: true });

      this.workletNode.port.onmessage = (e) => {
        if (e.data.type === 'meters') {
          this.meters = e.data;
          this.emit('meters', e.data);
          this.emit('diagnostics', this.getDiagnostics());
        } else if (e.data.type === 'pcm') {
          this.emit('pcm', e.data);
        }
      };

      this.destNode = context.createMediaStreamDestination();
      this.sourceNode.connect(this.analyserIn);
      this.analyserIn.connect(this.rawDestNode);
      this.analyserIn.connect(this.workletNode);
      this.workletNode.connect(this.analyserOut);
      this.workletNode.connect(this.destNode);

      this.monitorGain = context.createGain();
      this.monitorGain.gain.value = 0;
      this.analyserOut.connect(this.monitorGain);
      this.monitorGain.connect(this.ctx.destination);

      this._applyAllSettings();
      this.running = true;
      this.emit('started', { sampleRate: context.sampleRate, ...this.getDiagnostics() });

      const inputTrack = this.stream.getAudioTracks()[0];
      this.inputTrackMuted = inputTrack?.muted === true;
      inputTrack?.addEventListener('ended', () => {
        if (!this.running || !this.stream?.getAudioTracks().includes(inputTrack)) return;
        this.emit('deviceDisconnected', {});
        this.stop().catch(err => console.error('[AudioEngine] stop after disconnect failed:', err));
      }, { once: true });
      inputTrack?.addEventListener('mute', () => {
        this.inputTrackMuted = true;
        this.emit('inputTrackState', { state: 'muted' });
      });
      inputTrack?.addEventListener('unmute', () => {
        this.inputTrackMuted = false;
        this.emit('inputTrackState', { state: 'live' });
      });
      this._watchActiveDevice(inputTrack);

      return this.destNode.stream;
    } catch (err) {
      if (err?.name === 'NotAllowedError' || err?.name === 'SecurityError') {
        this.permissionStatus = 'denied';
      } else if (err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError') {
        this.permissionStatus = 'unavailable';
      } else if (this.permissionStatus === 'requesting') {
        this.permissionStatus = 'unknown';
      }
      if (err?.name !== 'AbortError' && this.workletStatus === 'loading') {
        this.workletStatus = 'error';
      }
      this.lastError = err?.name === 'AbortError' ? this.lastError : (err?.message || String(err));
      if (err?.name !== 'AbortError') {
        try {
          await this.stop();
        } catch (cleanupError) {
          console.error('[AudioEngine] cleanup after start failure failed:', cleanupError);
        }
      }
      if (err?.name !== 'AbortError') this.emit('error', { error: err, phase: 'start' });
      throw err;
    }
  }

  _assertStartCurrent(lifecycleId) {
    if (lifecycleId !== this._lifecycleId) {
      const error = new Error('Audio engine startup was cancelled.');
      error.name = 'AbortError';
      throw error;
    }
  }

  async stop() {
    if (this._stopPromise) return this._stopPromise;
    const stopPromise = this._stop();
    this._stopPromise = stopPromise;
    try {
      return await stopPromise;
    } finally {
      if (this._stopPromise === stopPromise) this._stopPromise = null;
    }
  }

  async _stop() {
    this._lifecycleId++;
    const context = this.ctx;
    const outputStream = this.destNode?.stream;
    const rawInputStream = this.rawDestNode?.stream;
    this.running = false;
    this.bridgeEnabled = false;

    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
    }
    outputStream?.getTracks().forEach(track => track.stop());
    rawInputStream?.getTracks().forEach(track => track.stop());

    [this.workletNode, this.sourceNode, this.analyserIn, this.analyserOut,
      this.rawDestNode, this.destNode, this.monitorGain]
      .forEach(node => {
        if (!node) return;
        try {
          node.disconnect();
        } catch (err) {
          console.warn('[AudioEngine] node disconnect failed:', err);
        }
      });
    if (this.workletNode) this.workletNode.port.onmessage = null;
    if (context && this._contextStateListener) {
      context.removeEventListener?.('statechange', this._contextStateListener);
    }
    if (this._deviceChangeListener) {
      navigator.mediaDevices?.removeEventListener?.('devicechange', this._deviceChangeListener);
    }

    this.stream = null;
    this.workletNode = null;
    this.sourceNode = null;
    this.analyserIn = null;
    this.analyserOut = null;
    this.rawDestNode = null;
    this.monitorGain = null;
    this.destNode = null;
    this.inputTrackMuted = false;
    this._contextStateListener = null;
    this._deviceChangeListener = null;
    if (this.workletStatus !== 'error') this.workletStatus = 'stopped';
    this.ctx = null;

    if (context && context.state !== 'closed') await context.close();
    this.emit('diagnostics', this.getDiagnostics());
    this.emit('stopped', {});
  }

  _handleContextState(context) {
    if (context !== this.ctx) return;
    this.emit('contextState', { state: context.state });
    this.emit('diagnostics', this.getDiagnostics());
    if (context.state === 'suspended' && this.running && !this._resumeInProgress) {
      this._resumeInProgress = true;
      Promise.resolve()
        .then(() => context.resume())
        .catch(error => {
          this.lastError = `AudioContext resume failed: ${error.message}`;
          this.emit('error', { error, phase: 'resume' });
          this.stop().catch(cleanupError =>
            console.error('[AudioEngine] stop after resume failure failed:', cleanupError));
        })
        .finally(() => { this._resumeInProgress = false; });
    } else if (context.state === 'closed' && this.running) {
      const error = new Error('AudioContext closed unexpectedly; the audio engine stopped.');
      this.lastError = error.message;
      this.emit('error', { error, phase: 'context-closed' });
      this.stop().catch(cleanupError =>
        console.error('[AudioEngine] stop after context close failed:', cleanupError));
    }
  }

  _watchActiveDevice(track) {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;
    this._deviceChangeListener = async () => {
      this.emit('deviceListChanged', {});
      const activeId = track?.getSettings?.().deviceId;
      if (!activeId || !mediaDevices.enumerateDevices) return;
      try {
        const devices = await mediaDevices.enumerateDevices();
        const stillPresent = devices.some(device =>
          device.kind === 'audioinput' && device.deviceId === activeId);
        if (!stillPresent && this.running && this.stream?.getAudioTracks().includes(track)) {
          this.emit('deviceDisconnected', { deviceId: activeId });
          await this.stop();
        }
      } catch (error) {
        this.lastError = `Unable to verify the active microphone after a device change: ${error.message}`;
        this.emit('warning', { error, phase: 'device-change' });
      }
    };
    mediaDevices.addEventListener('devicechange', this._deviceChangeListener);
  }

  getDiagnostics() {
    const track = this.stream?.getAudioTracks()[0];
    const trackSettings = track?.getSettings?.() || {};
    return {
      running: this.running,
      permission: this.permissionStatus,
      inputDevice: track?.label || '',
      inputDeviceId: trackSettings.deviceId || '',
      inputSampleRate: trackSettings.sampleRate || null,
      inputChannels: trackSettings.channelCount || null,
      sampleRate: this.ctx?.sampleRate || null,
      contextState: this.ctx?.state || 'closed',
      workletStatus: this.workletStatus,
      inputTrackState: track ? (this.inputTrackMuted ? 'muted' : track.readyState) : 'inactive',
      meters: { ...this.meters },
      lastError: this.lastError
    };
  }

  send(type, v) {
    if (this.workletNode) this.workletNode.port.postMessage({ type, v });
  }

  setBridgeEnabled(enabled) {
    this.bridgeEnabled = enabled === true;
    this.workletNode?.port.postMessage({
      type: 'setBridgeEnabled',
      enabled: this.bridgeEnabled
    });
  }

  _applyAllSettings() {
    const s = this.settings;
    this.send('setGain',        s.gain);
    this.send('setNoiseGate',   s.noiseGate);
    this.send('setMuted',       s.muted);
    this.send('setEffect',      s.effectType);
    this.send('setWetDry',      s.wetDry);
    this.send('setPitch',       s.pitch);
    this.send('setFormant',     s.formant);
    this.send('setDelayTime',   s.delayTime);
    this.send('setDelayFb',     s.delayFb);
    this.send('setDelayMix',    s.delayMix);
    this.send('setLfoRate',     s.lfoRate);
    this.send('setLfoDepth',    s.lfoDepth);
    this.send('setReverbMix',   s.reverbMix);
    this.send('setReverbGain',  s.reverbGain);
    this.send('setDistAmount',  s.distAmount);
    this.send('setDistMix',     s.distMix);
    this.send('setTremRate',    s.tremRate);
    this.send('setTremDepth',   s.tremDepth);
    this.send('setVibRate',     s.vibRate);
    this.send('setVibDepth',    s.vibDepth);
    this.send('setBassBoost',   s.bassBoost);
    this.send('setTrebleBoost', s.trebleBoost);
    this.send('setWidener',     s.widener);
    this.workletNode.port.postMessage({ type: 'setCompressor', thresh: s.compThresh, ratio: s.compRatio });
    this.eqBands.forEach((b, i) => {
      this.workletNode.port.postMessage({ type: 'setEqBand', band: i, freq: b.freq, gainDb: b.gainDb, q: b.q });
    });
  }

  set(key, value) {
    this.settings[key] = value;
    const map = {
      gain:         'setGain',
      noiseGate:    'setNoiseGate',
      muted:        'setMuted',
      effectType:   'setEffect',
      wetDry:       'setWetDry',
      pitch:        'setPitch',
      formant:      'setFormant',
      delayTime:    'setDelayTime',
      delayFb:      'setDelayFb',
      delayMix:     'setDelayMix',
      lfoRate:      'setLfoRate',
      lfoDepth:     'setLfoDepth',
      reverbMix:    'setReverbMix',
      reverbGain:   'setReverbGain',
      distAmount:   'setDistAmount',
      distMix:      'setDistMix',
      tremRate:     'setTremRate',
      tremDepth:    'setTremDepth',
      vibRate:      'setVibRate',
      vibDepth:     'setVibDepth',
      bassBoost:    'setBassBoost',
      trebleBoost:  'setTrebleBoost',
      widener:      'setWidener'
    };
    if (map[key]) this.send(map[key], value);
    if (key === 'compThresh' || key === 'compRatio') {
      this.workletNode?.port.postMessage({ type: 'setCompressor', thresh: this.settings.compThresh, ratio: this.settings.compRatio });
    }
  }

  setEqBand(band, freq, gainDb, q) {
    this.eqBands[band] = { freq, gainDb, q };
    this.workletNode?.port.postMessage({ type: 'setEqBand', band, freq, gainDb, q });
  }

  setMonitor(enabled) {
    if (this.monitorGain) this.monitorGain.gain.value = enabled ? 0.8 : 0;
  }

  getAnalyserIn()  { return this.analyserIn;  }
  getAnalyserOut() { return this.analyserOut; }
  getOriginalStream() { return this.rawDestNode?.stream; }
  getOutputStream() { return this.destNode?.stream; }
  getSampleRate()  { return this.ctx?.sampleRate || 48000; }
}
