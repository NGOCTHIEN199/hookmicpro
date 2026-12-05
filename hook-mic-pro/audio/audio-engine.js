// ============================================================
// HOOK MIC PRO — Audio Engine
// ============================================================

function createEmptyMeters() {
  return {
    inPeak: 0, outPeak: 0,
    inPeakL: 0, inPeakR: 0, outPeakL: 0, outPeakR: 0,
    inRmsL: 0, inRmsR: 0, outRmsL: 0, outRmsR: 0,
    afterGainPeakL: 0, afterGainPeakR: 0,
    afterGainRmsL: 0, afterGainRmsR: 0,
    afterGatePeakL: 0, afterGatePeakR: 0,
    afterGateRmsL: 0, afterGateRmsR: 0,
    preLimiterPeakL: 0, preLimiterPeakR: 0,
    preLimiterRmsL: 0, preLimiterRmsR: 0,
    inputClippedSamples: 0, limiterHits: 0
  };
}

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
    this.outputElement = null;
    this.running       = false;
    this.bridgeEnabled = false;
    this._startPromise = null;
    this._stopPromise  = null;
    this._lifecycleId = 0;
    this.deviceId      = 'default';
    this.outputDeviceId = '';
    this.outputStatus = 'unselected';
    this.outputError = null;
    this.outputSinkId = '';
    this._outputRouteGeneration = 0;
    this._availableOutputDeviceIds = null;
    this._availableOutputDevices = new Map();
    this.monitorEnabled = false;
    this.monitorVolume = 0.8;
    this.monitorStatus = 'disabled';
    this._listeners    = {};
    this.meters        = createEmptyMeters();
    this.graphConnected = false;
    this.workletSettings = null;
    this.permissionStatus = 'unknown';
    this.captureStatus = 'not-requested';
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
    this.captureStatus = 'not-requested';
    this.workletStatus = 'not loaded';
    this.graphConnected = false;
    this.workletSettings = null;
    this.meters = createEmptyMeters();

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
      this.captureStatus = 'requesting';
      this.emit('diagnostics', this.getDiagnostics());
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
      const inputTracks = stream.getAudioTracks();
      const liveTrack = inputTracks.find(track => track.readyState === 'live');
      if (stream.active !== true || !liveTrack) {
        stream.getTracks().forEach(track => track.stop());
        throw new Error(
          `getUserMedia resolved without a live microphone track (stream active: ${
            stream.active === true
          }, audio tracks: ${inputTracks.length}).`
        );
      }
      if (lifecycleId !== this._lifecycleId) {
        stream.getTracks().forEach(track => track.stop());
        this._assertStartCurrent(lifecycleId);
      }
      this.stream = stream;
      this.permissionStatus = 'granted';
      this.captureStatus = 'resolved';
      this.emit('diagnostics', this.getDiagnostics());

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
        } else if (e.data.type === 'dspDiagnostics') {
          this.workletSettings = e.data.settings;
          this.emit('diagnostics', this.getDiagnostics());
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
      this.graphConnected = true;
      this._applyMonitorGain();

      this._applyAllSettings();
      this.running = true;
      if (!this.outputDeviceId) {
        this._disconnectOutputElement();
        this.outputStatus = 'unselected';
      } else if (this.outputDeviceId !== 'default' && this._availableOutputDeviceIds &&
          !this._availableOutputDeviceIds.has(this.outputDeviceId)) {
        this._markOutputUnavailable();
      } else {
        await this._connectOutput(this.destNode.stream, lifecycleId);
      }
      this._assertStartCurrent(lifecycleId);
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
        this.captureStatus = 'denied';
      } else if (err?.name === 'NotFoundError' || err?.name === 'OverconstrainedError') {
        this.permissionStatus = 'unavailable';
        this.captureStatus = 'unavailable';
      } else if (this.captureStatus === 'resolved') {
        this.captureStatus = err?.name === 'AbortError' ? 'cancelled' : 'failed';
      } else if (this.permissionStatus === 'requesting') {
        this.permissionStatus = 'unknown';
        this.captureStatus = err?.name === 'AbortError' ? 'cancelled' : 'failed';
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
    const hadInputStream = Boolean(this.stream);
    const outputStream = this.destNode?.stream;
    const rawInputStream = this.rawDestNode?.stream;
    this.running = false;
    this.bridgeEnabled = false;
    this.graphConnected = false;
    this.workletSettings = null;

    if (this.stream) {
      this.stream.getTracks().forEach(t => t.stop());
    }
    if (hadInputStream && this.captureStatus === 'resolved') this.captureStatus = 'stopped';
    this._releaseOutputElement();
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
    this.outputStatus = 'stopped';
    this.outputSinkId = '';
    this._emitOutputStatus();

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
        .then(() => {
          if (context === this.ctx && this.outputElement?.srcObject) {
            return this._connectOutput(this.destNode.stream, this._lifecycleId);
          }
          return undefined;
        })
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
    const inputTracks = this.stream?.getAudioTracks?.() || [];
    const track = inputTracks[0];
    const trackSettings = track?.getSettings?.() || {};
    const trackConstraints = track?.getConstraints?.() || {};
    return {
      running: this.running,
      permission: this.permissionStatus,
      captureStatus: this.captureStatus,
      inputDevice: track?.label || '',
      inputDeviceId: trackSettings.deviceId || '',
      inputSampleRate: trackSettings.sampleRate || null,
      inputChannels: trackSettings.channelCount || null,
      inputStream: {
        active: this.stream?.active === true,
        audioTrackCount: inputTracks.length,
        liveAudioTrackCount: inputTracks.filter(inputTrack =>
          inputTrack.readyState === 'live').length,
        track: track ? {
          id: track.id || '',
          label: track.label || '',
          readyState: track.readyState,
          enabled: track.enabled === true,
          muted: track.muted === true,
          settings: trackSettings,
          constraints: trackConstraints
        } : null
      },
      sampleRate: this.ctx?.sampleRate || null,
      contextState: this.ctx?.state || 'closed',
      workletStatus: this.workletStatus,
      inputTrackState: track
        ? (this.inputTrackMuted || track.muted ? 'muted' : track.readyState)
        : 'inactive',
      graph: {
        connectedByEngine: this.graphConnected,
        inputSource: Boolean(this.sourceNode),
        inputAnalyser: Boolean(this.analyserIn),
        worklet: Boolean(this.workletNode),
        outputAnalyser: Boolean(this.analyserOut),
        processedStream: Boolean(this.destNode?.stream),
        outputRouter: Boolean(this.outputElement?.srcObject)
      },
      output: {
        deviceId: this.outputDeviceId,
        deviceLabel: this._availableOutputDevices.get(this.outputDeviceId)?.label ||
          (this.outputDeviceId === 'default' ? 'System default output' : ''),
        sinkId: this.outputSinkId,
        status: this.outputStatus,
        playback: this.outputElement ? {
          paused: this.outputElement.paused === true,
          hasProcessedStream: this.outputElement.srcObject === this.destNode?.stream,
          readyState: Number.isInteger(this.outputElement.readyState)
            ? this.outputElement.readyState
            : null
        } : null,
        available: this._availableOutputDeviceIds === null ||
          !this.outputDeviceId ||
          (this.outputDeviceId === 'default' &&
            !this._availableOutputDeviceIds.has('default'))
          ? null
          : this._availableOutputDeviceIds.has(this.outputDeviceId),
        sampleRate: this.ctx?.sampleRate || null,
        channels: this.destNode?.stream?.getAudioTracks?.()[0]?.getSettings?.().channelCount || null,
        peak: Math.max(this.meters.outPeakL || 0, this.meters.outPeakR || 0),
        rms: Math.max(this.meters.outRmsL || 0, this.meters.outRmsR || 0),
        error: this.outputError
      },
      monitoring: {
        enabled: this.monitorEnabled,
        volume: this.monitorVolume,
        status: this.monitorStatus
      },
      processingSettings: {
        ...this.settings,
        eqBands: this.eqBands.map(band => ({ ...band }))
      },
      workletSettings: this.workletSettings,
      meters: { ...this.meters },
      lastError: this.lastError
    };
  }

  requestWorkletDiagnostics() {
    if (!this.running || !this.workletNode) return false;
    this.workletNode.port.postMessage({ type: 'getDiagnostics' });
    return true;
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
    this.monitorEnabled = enabled === true;
    this._applyMonitorGain();
  }

  setMonitorVolume(volume) {
    if (!Number.isFinite(volume) || volume < 0 || volume > 1) {
      throw new RangeError('Monitor volume must be between 0 and 1.');
    }
    this.monitorVolume = volume;
    this._applyMonitorGain();
  }

  _applyMonitorGain() {
    const sameAsDefaultOutput = this.outputDeviceId === 'default';
    const suppressed = this.monitorEnabled && sameAsDefaultOutput;
    if (this.monitorGain) {
      this.monitorGain.gain.value = this.monitorEnabled && !suppressed
        ? this.monitorVolume
        : 0;
    }
    this.monitorStatus = !this.monitorEnabled
      ? 'disabled'
      : suppressed ? 'suppressed to prevent duplicate default-device playback' : 'active';
    this.emit('diagnostics', this.getDiagnostics());
  }

  async setOutputDevice(deviceId) {
    if (typeof deviceId !== 'string' || deviceId.length > 512) {
      throw new TypeError('Output device ID must be a string of at most 512 characters.');
    }
    this.outputDeviceId = deviceId;
    this.outputError = null;
    this._applyMonitorGain();

    if (!deviceId) {
      this._outputRouteGeneration++;
      this._disconnectOutputElement();
      this.outputStatus = 'unselected';
      this._emitOutputStatus();
      return true;
    }

    if (deviceId !== 'default' && this._availableOutputDeviceIds &&
        !this._availableOutputDeviceIds.has(deviceId)) {
      this._markOutputUnavailable();
      return false;
    }
    if (!this.running || !this.destNode?.stream) {
      this.outputStatus = 'selected';
      this._emitOutputStatus();
      return true;
    }
    return this._connectOutput(this.destNode.stream, this._lifecycleId);
  }

  setAvailableOutputDevices(outputs) {
    this._availableOutputDevices = new Map(outputs
      .filter(device => device.enumerated !== false)
      .map(device => [device.id, { label: device.label }]));
    this._availableOutputDeviceIds = new Set(
      outputs
        .filter(device => device.enumerated !== false)
        .map(device => device.id)
        .filter(id => typeof id === 'string' && id.length > 0)
    );
    if (this.outputDeviceId !== 'default' &&
        this.outputDeviceId &&
        !this._availableOutputDeviceIds.has(this.outputDeviceId)) {
      this._markOutputUnavailable();
      return false;
    }
    if (this.outputStatus === 'unavailable' && this.running && this.destNode?.stream) {
      return this._connectOutput(this.destNode.stream, this._lifecycleId);
    }
    if (!this.running && this.outputStatus === 'inactive' && this.outputDeviceId) {
      this.outputStatus = 'selected';
    }
    this._emitOutputStatus();
    return true;
  }

  _markOutputUnavailable() {
    const message = `Selected output device "${this.outputDeviceId}" is not available.`;
    if (this.outputStatus === 'unavailable' && this.outputError === message) {
      return;
    }
    this._outputRouteGeneration++;
    this._disconnectOutputElement();
    this.outputStatus = 'unavailable';
    this.outputError = message;
    this.emit('outputError', new Error(message));
    this._emitOutputStatus();
  }

  async _connectOutput(stream, lifecycleId) {
    const routeGeneration = ++this._outputRouteGeneration;
    try {
      if (typeof globalThis.Audio === 'function') {
        this.outputElement ||= new globalThis.Audio();
      } else if (globalThis.document?.createElement) {
        this.outputElement ||= document.createElement('audio');
      } else {
        throw new Error('HTML audio playback is unavailable in this renderer.');
      }

      const element = this.outputElement;
      element.autoplay = false;
      element.onerror = () => {
        if (element !== this.outputElement || !this.running) return;
        const error = new Error('Processed audio playback failed on the selected output device.');
        this.outputError = error.message;
        this.outputStatus = 'error';
        this._disconnectOutputElement();
        this.emit('outputError', error);
        this._emitOutputStatus();
      };
      element.pause();
      element.srcObject = null;
      this.outputStatus = 'connecting';
      this.outputError = null;
      this._emitOutputStatus();

      if (typeof element.setSinkId === 'function') {
        await element.setSinkId(this.outputDeviceId);
      } else if (this.outputDeviceId !== 'default') {
        throw new Error('This Chromium runtime does not support selecting an audio output device.');
      }
      if (routeGeneration !== this._outputRouteGeneration ||
          lifecycleId !== this._lifecycleId || !this.running) return false;

      element.srcObject = stream;
      await element.play();
      if (routeGeneration !== this._outputRouteGeneration ||
          lifecycleId !== this._lifecycleId || !this.running) {
        this._disconnectOutputElement();
        return false;
      }

      this.outputSinkId = element.sinkId || this.outputDeviceId;
      this.outputStatus = 'connected';
      this.outputError = null;
      this._emitOutputStatus();
      return true;
    } catch (error) {
      if (routeGeneration !== this._outputRouteGeneration) return false;
      this._disconnectOutputElement();
      this.outputStatus = 'error';
      this.outputError = error?.message || String(error);
      this.outputSinkId = '';
      this.emit('outputError', error);
      this._emitOutputStatus();
      return false;
    }
  }

  _disconnectOutputElement() {
    if (!this.outputElement) return;
    try {
      this.outputElement.pause();
      this.outputElement.srcObject = null;
    } catch (error) {
      console.warn('[AudioEngine] output disconnect failed:', error);
    }
    this.outputSinkId = '';
  }

  _releaseOutputElement() {
    this._outputRouteGeneration++;
    this._disconnectOutputElement();
    if (this.outputElement) {
      this.outputElement.onerror = null;
      this.outputElement.remove?.();
    }
    this.outputElement = null;
  }

  _emitOutputStatus() {
    const diagnostics = this.getDiagnostics();
    this.emit('outputStatus', diagnostics.output);
    this.emit('diagnostics', diagnostics);
  }

  getAnalyserIn()  { return this.analyserIn;  }
  getAnalyserOut() { return this.analyserOut; }
  getOriginalStream() { return this.rawDestNode?.stream; }
  getOutputStream() { return this.destNode?.stream; }
  getSampleRate()  { return this.ctx?.sampleRate || 48000; }
}
