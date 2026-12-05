// ============================================================
// HOOK MIC PRO — Device Manager
// ============================================================

export function getPreferredOutputDevice(outputs, savedDeviceId) {
  if (typeof savedDeviceId === 'string' && savedDeviceId.length > 0) {
    return savedDeviceId;
  }

  const cable = outputs.find(device =>
    /\bCABLE Input\b.*\bVB-Audio Virtual Cable\b/i.test(device.label));
  return cable?.id || '';
}

export function detectVbAudioCableEndpoints({ inputs = [], outputs = [] } = {}) {
  const cableInput = outputs.find(device =>
    /\bCABLE Input\b.*\bVB-Audio Virtual Cable\b/i.test(device.label));
  const cableOutput = inputs.find(device =>
    /\bCABLE Output\b.*\bVB-Audio Virtual Cable\b/i.test(device.label));
  const statusFor = (device, devices) => {
    if (device) return 'detected';
    return devices.some(entry => entry.labelAvailable === false)
      ? 'unknown'
      : 'not-detected';
  };

  return {
    playback: {
      status: statusFor(cableInput, outputs.filter(device => device.enumerated !== false)),
      device: cableInput || null
    },
    recording: {
      status: statusFor(cableOutput, inputs),
      device: cableOutput || null
    }
  };
}

export class DeviceManager {
  constructor() {
    this._listeners = {};
    this._devices = { inputs: [], outputs: [] };
    this._watching = false;
    this._deviceChangeHandler = null;
    this._activeStream = null;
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

  async getMicrophonePermission() {
    if (!navigator.permissions?.query) return 'unknown';
    try {
      const permission = await navigator.permissions.query({ name: 'microphone' });
      return permission.state;
    } catch {
      return 'unsupported';
    }
  }

  async enumerate() {
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.enumerateDevices) {
      throw new Error('Audio device enumeration is unavailable in this browser.');
    }

    const devices = await mediaDevices.enumerateDevices();
    const activeTracks = this._activeStream?.getAudioTracks?.() || [];
    const activeTrack = activeTracks.find(track => track.readyState !== 'ended');
    const activeSettings = activeTrack?.getSettings?.() || {};
    const activeDeviceId = activeSettings.deviceId || '';
    const inputDevices = devices.filter(device => device.kind === 'audioinput');
    if (activeDeviceId && !inputDevices.some(device => device.deviceId === activeDeviceId)) {
      inputDevices.push({
        kind: 'audioinput',
        deviceId: activeDeviceId,
        label: '',
        groupId: activeSettings.groupId || ''
      });
    }

    this._devices.inputs = inputDevices
      .map(device => {
        const label = device.label ||
          (device.deviceId === activeDeviceId ? activeTrack?.label : '') || '';
        return {
          id: device.deviceId,
          label: label || 'Microphone (permission may be required to show its name)',
          group: device.groupId,
          labelAvailable: Boolean(label)
        };
      });
    this._devices.outputs = devices
      .filter(device => device.kind === 'audiooutput')
      .map(device => ({
        id: device.deviceId,
        label: device.label || 'Audio output (permission may be required to show its name)',
        group: device.groupId,
        labelAvailable: Boolean(device.label)
      }));
    if (!this._devices.outputs.some(device => device.id === 'default')) {
      this._devices.outputs.push({
        id: 'default',
        label: 'System default output',
        group: '',
        enumerated: false
      });
    }

    this.emit('devicesUpdated', this._devices);
    return this._devices;
  }

  setActiveStream(stream) {
    if (stream != null && typeof stream.getAudioTracks !== 'function') {
      throw new TypeError('Active microphone stream must provide getAudioTracks().');
    }
    this._activeStream = stream || null;
  }

  async testDevice(deviceId = 'default', durationMs = 1000) {
    if (!Number.isFinite(durationMs) || durationMs < 250 || durationMs > 5000) {
      throw new RangeError('Microphone test duration must be between 250 and 5000 ms.');
    }

    let stream;
    let context;
    let source;
    let analyser;
    let silentGain;
    try {
      if (!navigator.mediaDevices?.getUserMedia || !globalThis.AudioContext) {
        throw new Error('Microphone capture is unavailable in this browser.');
      }
      stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          deviceId: deviceId !== 'default' ? { exact: deviceId } : undefined,
          echoCancellation: false,
          noiseSuppression: false,
          autoGainControl: false,
          channelCount: { ideal: 2 }
        },
        video: false
      });
      context = new AudioContext({ latencyHint: 'interactive' });
      if (context.state === 'suspended') await context.resume();
      source = context.createMediaStreamSource(stream);
      analyser = context.createAnalyser();
      analyser.fftSize = 2048;
      silentGain = context.createGain();
      silentGain.gain.value = 0;
      source.connect(analyser);
      analyser.connect(silentGain);
      silentGain.connect(context.destination);

      const samples = new Float32Array(analyser.fftSize);
      const deadline = Date.now() + durationMs;
      let peak = 0;
      let sumSquares = 0;
      let sampleCount = 0;
      while (Date.now() < deadline) {
        analyser.getFloatTimeDomainData(samples);
        for (const sample of samples) {
          peak = Math.max(peak, Math.abs(sample));
          sumSquares += sample * sample;
        }
        sampleCount += samples.length;
        await new Promise(resolve => setTimeout(resolve, 50));
      }

      const trackSettings = stream.getAudioTracks()[0]?.getSettings?.() || {};
      return {
        ok: true,
        peak,
        rms: Math.sqrt(sumSquares / Math.max(1, sampleCount)),
        sampleRate: context.sampleRate,
        channels: trackSettings.channelCount || null
      };
    } catch (error) {
      return { ok: false, error: error.message };
    } finally {
      [source, analyser, silentGain].forEach(node => {
        try { node?.disconnect(); } catch (error) {
          console.warn('[DeviceManager] test node disconnect failed:', error);
        }
      });
      stream?.getTracks().forEach(track => track.stop());
      if (context && context.state !== 'closed') await context.close();
    }
  }

  startWatching() {
    if (this._watching) return;
    const mediaDevices = navigator.mediaDevices;
    if (!mediaDevices?.addEventListener) return;

    this._watching = true;
    this._deviceChangeHandler = () => this.enumerate()
        .then(devices => this.emit('deviceChanged', devices))
        .catch(error => {
          this.emit('error', error);
          return null;
        });
    mediaDevices.addEventListener('devicechange', this._deviceChangeHandler);
  }

  stopWatching() {
    if (!this._watching) return;
    navigator.mediaDevices?.removeEventListener?.('devicechange', this._deviceChangeHandler);
    this._deviceChangeHandler = null;
    this._watching = false;
  }

  dispose() {
    this.stopWatching();
    this._activeStream = null;
    this._listeners = {};
  }

  getInputs() { return this._devices.inputs; }
  getOutputs() { return this._devices.outputs; }
}
