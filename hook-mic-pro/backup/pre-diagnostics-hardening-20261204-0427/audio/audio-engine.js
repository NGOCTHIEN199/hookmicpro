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
    this.destNode      = null;
    this.stream        = null;
    this.monitorGain   = null;
    this.running       = false;
    this.bridgeEnabled = false;
    this._startPromise = null;
    this.deviceId      = 'default';
    this.outputDeviceId = 'default';
    this._listeners    = {};
    this.meters        = { inPeak: 0, outPeak: 0 };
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
    if (this.running || this.ctx) await this.stop();
    this.deviceId = deviceId || this.deviceId;

    try {
      if (!globalThis.AudioContext) {
        throw new Error('Web Audio is not available in this browser.');
      }
      if (!navigator.mediaDevices?.getUserMedia) {
        throw new Error('Microphone capture is unavailable. Check browser permissions and use a supported secure context.');
      }

      this.ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
      if (!this.ctx.audioWorklet) {
        throw new Error('AudioWorklet is not supported by this browser.');
      }
      if (this.ctx.state === 'suspended') await this.ctx.resume();

      const workletUrl = globalThis.chrome?.runtime?.getURL
        ? chrome.runtime.getURL('audio/audio-worklet-processor.js')
        : new URL('./audio-worklet-processor.js', import.meta.url).href;
      await this.ctx.audioWorklet.addModule(workletUrl);

      this.stream = await navigator.mediaDevices.getUserMedia({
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

      if (this.ctx.state === 'suspended') await this.ctx.resume();

      this.sourceNode  = this.ctx.createMediaStreamSource(this.stream);
      this.analyserIn  = this.ctx.createAnalyser();
      this.analyserIn.fftSize = 2048;
      this.analyserOut = this.ctx.createAnalyser();
      this.analyserOut.fftSize = 2048;

      this.workletNode = new AudioWorkletNode(this.ctx, 'hook-mic-processor', {
        numberOfInputs: 1,
        numberOfOutputs: 1,
        outputChannelCount: [2]
      });
      this.workletNode.addEventListener('processorerror', () => {
        const error = new Error('AudioWorklet processor failed and the audio engine stopped.');
        this.emit('error', { error });
        this.stop().catch(err => console.error('[AudioEngine] stop after processor failure failed:', err));
      }, { once: true });

      this.workletNode.port.onmessage = (e) => {
        if (e.data.type === 'meters') {
          this.meters = e.data;
          this.emit('meters', e.data);
        } else if (e.data.type === 'pcm') {
          this.emit('pcm', e.data);
        }
      };

      this.destNode = this.ctx.createMediaStreamDestination();
      this.sourceNode.connect(this.analyserIn);
      this.analyserIn.connect(this.workletNode);
      this.workletNode.connect(this.analyserOut);
      this.workletNode.connect(this.destNode);

      this.monitorGain = this.ctx.createGain();
      this.monitorGain.gain.value = 0;
      this.analyserOut.connect(this.monitorGain);
      this.monitorGain.connect(this.ctx.destination);

      this._applyAllSettings();
      this.running = true;
      this.emit('started', { sampleRate: this.ctx.sampleRate });

      const inputTrack = this.stream.getAudioTracks()[0];
      inputTrack?.addEventListener('ended', () => {
        this.emit('deviceDisconnected', {});
        this.stop().catch(err => console.error('[AudioEngine] stop after disconnect failed:', err));
      }, { once: true });

      return this.destNode.stream;
    } catch (err) {
      try {
        await this.stop();
      } catch (cleanupError) {
        console.error('[AudioEngine] cleanup after start failure failed:', cleanupError);
      }
      this.emit('error', { error: err });
      throw err;
    }
  }

  async stop() {
    const context = this.ctx;
    const outputStream = this.destNode?.stream;
    this.running = false;
    this.bridgeEnabled = false;

    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
    }
    outputStream?.getTracks().forEach(track => track.stop());

    [this.workletNode, this.sourceNode, this.analyserIn, this.analyserOut, this.monitorGain]
      .forEach(node => {
        if (!node) return;
        try {
          node.disconnect();
        } catch (err) {
          console.warn('[AudioEngine] node disconnect failed:', err);
        }
      });
    if (this.workletNode) this.workletNode.port.onmessage = null;

    this.stream = null;
    this.workletNode = null;
    this.sourceNode = null;
    this.analyserIn = null;
    this.analyserOut = null;
    this.monitorGain = null;
    this.destNode = null;
    this.ctx = null;

    if (context && context.state !== 'closed') await context.close();
    this.emit('stopped', {});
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
  getOutputStream() { return this.destNode?.stream; }
  getSampleRate()  { return this.ctx?.sampleRate || 48000; }
}
