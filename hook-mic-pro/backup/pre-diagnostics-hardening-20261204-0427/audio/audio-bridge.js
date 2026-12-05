const BRIDGE_HOST = '127.0.0.1';
const BRIDGE_PATH = '/';
const MAX_QUEUED_BYTES = 128 * 1024;
const MAX_PACKET_BYTES = 16 * 1024;
const CHANNELS = 2;

export class AudioBridge {
  constructor(engine, { WebSocketImpl = globalThis.WebSocket, port = 9876 } = {}) {
    if (!WebSocketImpl) throw new Error('WebSocket is not available in this browser.');
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      throw new RangeError('Audio bridge port must be a valid TCP port.');
    }

    this.engine = engine;
    this.WebSocketImpl = WebSocketImpl;
    this.url = `ws://${BRIDGE_HOST}:${port}${BRIDGE_PATH}`;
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
    this.status = status;
    this._emit('status', {
      status,
      detail,
      audioConfigured: this.audioConfigured,
      droppedFrames: this.droppedFrames
    });
  }

  connect(token) {
    const pairingToken = String(token || '').trim();
    if (!/^[A-Za-z0-9_-]{43}$/.test(pairingToken)) {
      const error = new Error('Paste the 43-character pairing token printed by the Native Host.');
      this._terminalError = true;
      this._setStatus('error', error.message);
      this._emit('error', error);
      return false;
    }

    if (this._socket && this._token === pairingToken &&
        (this._socket.readyState === this.WebSocketImpl.CONNECTING ||
         this._socket.readyState === this.WebSocketImpl.OPEN)) {
      return true;
    }

    this.disconnect();
    this._token = pairingToken;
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
      this._emit('metrics', message);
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
        buffer.byteLength !== frames * CHANNELS * Float32Array.BYTES_PER_ELEMENT ||
        buffer.byteLength > MAX_PACKET_BYTES) {
      this._fail('AudioWorklet produced an invalid PCM packet.');
      return;
    }

    if (socket.bufferedAmount + buffer.byteLength > MAX_QUEUED_BYTES) {
      this.droppedFrames += frames;
      this._emit('backpressure', { droppedFrames: this.droppedFrames });
      return;
    }
    socket.send(buffer);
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
