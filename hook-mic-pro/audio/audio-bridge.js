const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PATH = '/';
const MAX_QUEUED_BYTES = 128 * 1024;
const MAX_PACKET_BYTES = 16 * 1024;
const CHANNELS = 2;
const PACKET_HEADER_BYTES = 20;

export class AudioBridge {
  constructor(engine, { WebSocketImpl = globalThis.WebSocket, port = 9876 } = {}) {
    if (!WebSocketImpl) throw new Error('WebSocket is not available in this browser.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError('Audio bridge port must be a valid TCP port.');
    }

    this.engine = engine;
    this.WebSocketImpl = WebSocketImpl;
    this.port = port;
    this.url = this._createUrl(port);
    this.status = 'disconnected';
    this.audioConfigured = false;
    this.droppedFrames = 0;
    this._listeners = {};
    this._socket = null;
    this._token = null;
    this._userStopped = true;
    this._terminalError = false;
    this._retryTimer = null;
    this._retryCount = 0;
    this._configuredSampleRate = null;
    this._connectedAt = null;
    this._lastConnectedDurationMs = 0;
    this._hasConnected = false;
    this.reconnectCount = 0;
    this.packetsSent = 0;
    this.droppedPackets = 0;
    this.backpressureEvents = 0;
    this.lastSendEnqueueMs = 0;
    this.averageSendEnqueueMs = 0;
    this._sendTimingSamples = 0;

    engine.on('started', ({ sampleRate }) => this._configure(sampleRate));
    engine.on('stopped', () => this._pauseAudio());
    engine.on('pcm', packet => this._sendPacket(packet));
  }

  on(event, callback) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(callback);
    return () => this.off(event, callback);
  }

  off(event, callback) {
    this._listeners[event] = (this._listeners[event] || []).filter(item => item !== callback);
  }

  _emit(event, data) {
    (this._listeners[event] || []).forEach(callback => callback(data));
  }

  _setStatus(status, detail = '') {
    const now = Date.now();
    if (this.status === 'connected' && status !== 'connected' && this._connectedAt !== null) {
      this._lastConnectedDurationMs = now - this._connectedAt;
      this._connectedAt = null;
    }
    if (status === 'connected' && this.status !== 'connected') {
      if (this._hasConnected) this.reconnectCount++;
      this._hasConnected = true;
      this._connectedAt = now;
    }
    this.status = status;
    this._emit('status', {
      status,
      detail,
      audioConfigured: this.audioConfigured,
      ...this.getDiagnostics()
    });
  }

  getDiagnostics() {
    const connectedForMs = this._connectedAt === null
      ? this._lastConnectedDurationMs
      : Date.now() - this._connectedAt;
    return {
      connectedForMs,
      reconnectCount: this.reconnectCount,
      packetsSent: this.packetsSent,
      droppedPackets: this.droppedPackets,
      droppedFrames: this.droppedFrames,
      backpressureEvents: this.backpressureEvents,
      bufferedBytes: this._socket?.bufferedAmount || 0,
      maxQueuedBytes: MAX_QUEUED_BYTES,
      lastSendEnqueueMs: this.lastSendEnqueueMs,
      averageSendEnqueueMs: this.averageSendEnqueueMs
    };
  }

  connect(token, port = this.port) {
    const pairingToken = String(token || '').trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(pairingToken)) {
      const error = new Error('Paste the 43-character pairing token printed by the Native Host.');
      this._terminalError = true;
      this._setStatus('error', error.message);
      this._emit('error', error);
      return false;
    }

    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError('Audio bridge port must be a valid TCP port.');
    }

    if (this._socket && this._token === pairingToken &&
        this.port === port &&
        (this._socket.readyState === this.WebSocketImpl.CONNECTING ||
         this._socket.readyState === this.WebSocketImpl.OPEN)) {
      return true;
    }

    this.disconnect();
    this.port = port;
    this.url = this._createUrl(port);
    this._token = pairingToken;
    this._userStopped = false;
    this._terminalError = false;
    this._retryCount = 0;
    this._connectedAt = null;
    this._lastConnectedDurationMs = 0;
    this._hasConnected = false;
    this.reconnectCount = 0;
    this.packetsSent = 0;
    this.droppedPackets = 0;
    this.droppedFrames = 0;
    this.backpressureEvents = 0;
    this.lastSendEnqueueMs = 0;
    this.averageSendEnqueueMs = 0;
    this._sendTimingSamples = 0;
    this._openSocket();
    return true;
  }

  _createUrl(port) {
    return `ws://${BRIDGE_HOST}:${port}${BRIDGE_PATH}`;
  }

  reconnect() {
    const token = this._token;
    if (!token) {
      this._fail('Cannot reconnect: enter the Native Host pairing token first.');
      return false;
    }
    this.disconnect();
    this._token = token;
    this._userStopped = false;
    this._terminalError = false;
    this._retryCount = 0;
    this._openSocket();
    return true;
  }

  disconnect() {
    this._userStopped = true;
    this._terminalError = false;
    this._token = null;
    this.audioConfigured = false;
    this._configuredSampleRate = null;
    this.engine.setBridgeEnabled(false);
    if (this._retryTimer) clearTimeout(this._retryTimer);
    this._retryTimer = null;

    const socket = this._socket;
    this._socket = null;
    if (socket && (socket.readyState === this.WebSocketImpl.CONNECTING ||
                   socket.readyState === this.WebSocketImpl.OPEN)) {
      try {
        socket.close(1000, 'Disconnected by user');
      } catch (error) {
        console.warn('[AudioBridge] close failed:', error);
      }
    }
    this._setStatus('disconnected', 'Bridge disconnected.');
  }

  dispose() {
    this.disconnect();
  }

  _openSocket() {
    if (this._userStopped) return;
    const initial = this._retryCount === 0;
    this._setStatus(initial ? 'connecting' : 'reconnecting',
      initial ? 'Connecting to 127.0.0.1 Native Host…' : 'Retrying Native Host connection…');

    let socket;
    try {
      socket = new this.WebSocketImpl(this.url);
    } catch (error) {
      this._scheduleReconnect(error.message);
      return;
    }
    this._socket = socket;
    socket.binaryType = 'arraybuffer';

    socket.onopen = () => {
      if (socket !== this._socket || this._userStopped) return;
      socket.send(JSON.stringify({
        type: 'auth',
        protocolVersion: 1,
        token: this._token
      }));
    };
    socket.onmessage = event => this._handleMessage(event.data, socket);
    socket.onerror = () => {
      if (socket === this._socket) {
        this._emit('error', new Error('Native Host WebSocket transport error.'));
      }
    };
    socket.onclose = event => {
      if (socket !== this._socket) return;
      this._socket = null;
      this.audioConfigured = false;
      this._configuredSampleRate = null;
      this.engine.setBridgeEnabled(false);
      if (this._userStopped) {
        this._setStatus('disconnected', 'Bridge disconnected.');
      } else if (this._terminalError) {
        this._setStatus('error', `Native Host closed the connection (${event.code}).`);
      } else {
        this._scheduleReconnect(`Native Host disconnected (${event.code}).`);
      }
    };
  }

  _scheduleReconnect(detail) {
    if (this._userStopped || this._terminalError || this._retryTimer) return;
    const delay = Math.min(8000, 500 * (2 ** Math.min(this._retryCount, 4)));
    this._retryCount++;
    this.audioConfigured = false;
    this.engine.setBridgeEnabled(false);
    this._setStatus('reconnecting', `${detail} Retry in ${delay} ms.`);
    this._retryTimer = setTimeout(() => {
      this._retryTimer = null;
      this._openSocket();
    }, delay);
  }

  _handleMessage(data, socket) {
    if (socket !== this._socket) return;
    if (typeof data !== 'string') {
      this._fail('Native Host sent an invalid protocol message.');
      return;
    }

    let message;
    try {
      message = JSON.parse(data);
    } catch {
      this._fail('Native Host sent invalid JSON.');
      return;
    }

    if (message.type === 'error') {
      this._fail(message.message || `Native Host error: ${message.code || 'UNKNOWN'}`);
      return;
    }
    if (message.type === 'authenticated') {
      if (message.protocolVersion !== 1) {
        this._fail('Native Host protocol version is not supported.');
        return;
      }
      this._retryCount = 0;
      this._setStatus('connected', 'Authenticated with Native Host; audio is not streaming until the engine starts.');
      if (this.engine.running) this._configure(this.engine.getSampleRate());
      return;
    }
    if (message.type === 'configured') {
      if (!this.engine.running || message.sampleRate !== this._configuredSampleRate ||
          message.channels !== CHANNELS || message.format !== 'f32le') {
        this._fail('Native Host acknowledged an unexpected audio format.');
        return;
      }
      this.audioConfigured = true;
      this.engine.setBridgeEnabled(true);
      this._setStatus('connected', `Streaming processed ${message.sampleRate} Hz stereo Float32 audio.`);
      this._emit('configured', message);
      return;
    }
    if (message.type === 'paused') {
      this.audioConfigured = false;
      this.engine.setBridgeEnabled(false);
      this._setStatus('connected', 'Native Host connected; audio engine is stopped.');
      return;
    }
    if (message.type === 'metrics') {
      this._emit('metrics', { ...message, client: this.getDiagnostics() });
      return;
    }
    this._fail(`Unexpected Native Host message: ${String(message.type)}`);
  }

  _configure(sampleRate) {
    const socket = this._socket;
    if (!socket || socket.readyState !== this.WebSocketImpl.OPEN) return;
    if (!Number.isInteger(sampleRate) || sampleRate < 8000 || sampleRate > 192000) {
      this._fail(`Unsupported AudioContext sample rate: ${sampleRate}.`);
      return;
    }

    this.audioConfigured = false;
    this.engine.setBridgeEnabled(false);
    this._configuredSampleRate = sampleRate;
    socket.send(JSON.stringify({
      type: 'configure',
      sampleRate,
      channels: CHANNELS,
      format: 'f32le',
      interleaved: true,
      framesPerPacket: 1024
    }));
  }

  _pauseAudio() {
    this.audioConfigured = false;
    this._configuredSampleRate = null;
    this.engine.setBridgeEnabled(false);
    if (this._socket?.readyState === this.WebSocketImpl.OPEN) {
      this._socket.send(JSON.stringify({ type: 'pause' }));
    }
  }

  _sendPacket(packet) {
    const socket = this._socket;
    if (!this.audioConfigured || !socket || socket.readyState !== this.WebSocketImpl.OPEN) return;
    const buffer = packet?.buffer;
    const frames = packet?.frames;
    if (!(buffer instanceof ArrayBuffer) || packet.channels !== CHANNELS ||
        packet.sampleRate !== this._configuredSampleRate ||
        !Number.isInteger(frames) || frames < 1 ||
        buffer.byteLength !== PACKET_HEADER_BYTES +
          frames * CHANNELS * Float32Array.BYTES_PER_ELEMENT ||
        buffer.byteLength > MAX_PACKET_BYTES) {
      this._fail('AudioWorklet produced an invalid PCM packet.');
      return;
    }

    if (socket.bufferedAmount + buffer.byteLength > MAX_QUEUED_BYTES) {
      this.droppedFrames += frames;
      this.droppedPackets++;
      this.backpressureEvents++;
      this._emit('backpressure', this.getDiagnostics());
      return;
    }
    const view = new DataView(buffer);
    const sequence = view.getUint32(0, true);
    const sentAt = view.getFloat64(4, true);
    const dspMs = view.getFloat32(12, true);
    const packagingMs = view.getFloat32(16, true);
    if (!Number.isFinite(sentAt) || !Number.isFinite(dspMs) || dspMs < 0 ||
        !Number.isFinite(packagingMs) || packagingMs < 0 ||
        sequence !== packet.sequence || sentAt !== packet.sentAt ||
        Math.abs(dspMs - packet.dspMs) > 0.01 ||
        Math.abs(packagingMs - packet.packagingMs) > 0.01) {
      this._fail('AudioWorklet packet timing header is invalid.');
      return;
    }

    const sendStartedAt = globalThis.performance?.now?.() ?? Date.now();
    try {
      socket.send(buffer);
    } catch (error) {
      try {
        socket.close(1011, 'PCM send failed');
      } catch (closeError) {
        console.warn('[AudioBridge] close after send failure failed:', closeError);
      }
      this._scheduleReconnect(`PCM send failed: ${error.message}`);
      return;
    }
    this.lastSendEnqueueMs = Math.max(0,
      (globalThis.performance?.now?.() ?? Date.now()) - sendStartedAt);
    this._sendTimingSamples++;
    this.averageSendEnqueueMs +=
      (this.lastSendEnqueueMs - this.averageSendEnqueueMs) / this._sendTimingSamples;
    this.packetsSent++;
  }

  _fail(message) {
    this._terminalError = true;
    this.audioConfigured = false;
    this.engine.setBridgeEnabled(false);
    this._setStatus('error', message);
    this._emit('error', new Error(message));
    const socket = this._socket;
    if (socket && socket.readyState === this.WebSocketImpl.OPEN) {
      socket.close(1008, 'Bridge protocol error');
    }
  }
}
