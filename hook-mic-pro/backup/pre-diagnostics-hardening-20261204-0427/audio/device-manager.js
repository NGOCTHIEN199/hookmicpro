// ============================================================
// HOOK MIC PRO — Device Manager
// ============================================================

export class DeviceManager {
  constructor() {
    this._listeners = {};
    this._devices   = { inputs: [], outputs: [] };
    this._watching  = false;
  }

  on(event, cb) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(cb);
  }
  emit(event, data) {
    (this._listeners[event] || []).forEach(cb => cb(data));
  }

  async enumerate() {
    try {
      // Request permission first so labels are available
      const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true }).catch(() => null);
      const devices    = await navigator.mediaDevices.enumerateDevices();
      if (tempStream) tempStream.getTracks().forEach(t => t.stop());

      this._devices.inputs  = devices.filter(d => d.kind === 'audioinput').map(d => ({
        id:    d.deviceId,
        label: d.label || `Microphone (${d.deviceId.slice(0,8)})`,
        group: d.groupId
      }));
      this._devices.outputs = devices.filter(d => d.kind === 'audiooutput').map(d => ({
        id:    d.deviceId,
        label: d.label || `Speaker (${d.deviceId.slice(0,8)})`,
        group: d.groupId
      }));

      this.emit('devicesUpdated', this._devices);
      return this._devices;
    } catch (err) {
      console.error('[DeviceManager] enumerate error:', err);
      return this._devices;
    }
  }

  startWatching() {
    if (this._watching) return;
    this._watching = true;
    navigator.mediaDevices.addEventListener('devicechange', () => {
      this.enumerate();
      this.emit('deviceChanged', {});
    });
  }

  getInputs()  { return this._devices.inputs;  }
  getOutputs() { return this._devices.outputs; }

  async testDevice(deviceId) {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: { deviceId: { exact: deviceId }, echoCancellation: false }
      });
      const ctx    = new AudioContext();
      const src    = ctx.createMediaStreamSource(stream);
      const analyser = ctx.createAnalyser();
      src.connect(analyser);
      const data   = new Float32Array(analyser.fftSize);
      await new Promise(r => setTimeout(r, 300));
      analyser.getFloatTimeDomainData(data);
      const rms = Math.sqrt(data.reduce((s, v) => s + v*v, 0) / data.length);
      stream.getTracks().forEach(t => t.stop());
      await ctx.close();
      return { ok: true, rms };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }
}
