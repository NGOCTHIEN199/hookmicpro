'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { WebSocketServer, WebSocket } = require('ws');

const HOST = '127.0.0.1';
const PORT = Number(process.env.HOOKMIC_PORT || 9876);
const MAX_PACKET_BYTES = 16 * 1024;
const MAX_PACKET_FRAMES = 2048;
const PACKET_HEADER_BYTES = 20;
const AUTH_TIMEOUT_MS = 5000;
const ALLOWED_ORIGIN = /^chrome-extension:\/\/[a-p]{32}$/;
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function isAllowedOrigin(origin) {
  if (typeof origin === 'string' && ALLOWED_ORIGIN.test(origin)) return true;
  return process.env.HOOKMIC_ELECTRON_MODE === '1' && origin === 'file://';
}

if (!Number.isInteger(PORT) || PORT < 0 || PORT > 65535) {
  throw new Error('HOOKMIC_PORT must be a valid TCP port.');
}

function loadPairingToken() {
  if (process.env.HOOKMIC_TOKEN) {
    if (!TOKEN_PATTERN.test(process.env.HOOKMIC_TOKEN)) {
      throw new Error('HOOKMIC_TOKEN must contain 43 base64url characters.');
    }
    return process.env.HOOKMIC_TOKEN;
  }

  const profileRoot = process.env.LOCALAPPDATA || process.env.APPDATA || os.homedir();
  const tokenDirectory = process.env.HOOKMIC_CONFIG_DIR ||
    path.join(profileRoot, 'Hook Mic Pro');
  const tokenPath = path.join(tokenDirectory, 'bridge-token');
  fs.mkdirSync(tokenDirectory, { recursive: true });

  try {
    const token = fs.readFileSync(tokenPath, 'utf8').trim();
    if (!TOKEN_PATTERN.test(token)) {
      throw new Error(`Pairing token file is invalid: ${tokenPath}`);
    }
    return token;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const token = crypto.randomBytes(32).toString('base64url');
  try {
    fs.writeFileSync(tokenPath, `${token}\n`, { flag: 'wx', mode: 0o600 });
    return token;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    const existing = fs.readFileSync(tokenPath, 'utf8').trim();
    if (!TOKEN_PATTERN.test(existing)) {
      throw new Error(`Pairing token file is invalid: ${tokenPath}`);
    }
    return existing;
  }
}

function tokenMatches(candidate, token) {
  if (typeof candidate !== 'string' || candidate.length > 4096) return false;
  const candidateDigest = crypto.createHash('sha256').update(candidate).digest();
  const tokenDigest = crypto.createHash('sha256').update(token).digest();
  return crypto.timingSafeEqual(candidateDigest, tokenDigest);
}

const pairingToken = loadPairingToken();
let activeClient = null;
let configuredFormat = null;
let receivedFrames = 0;
let channelPeaks = [0, 0];
let channelSquares = [0, 0];
let meterFrames = 0;
let lastSequence = null;
let packetsReceived = 0;
let packetsLost = 0;
let outOfOrderPackets = 0;
let latePackets = 0;
let transportSampleCount = 0;
let transportTotalMs = 0;
let transportMaxMs = 0;
let latestPacketTiming = {
  sequence: null,
  dspMs: null,
  packagingMs: null,
  transportMs: null,
  estimatedInputToHostMs: null,
  clockSkew: false
};

const server = new WebSocketServer({
  host: HOST,
  port: PORT,
  maxPayload: MAX_PACKET_BYTES,
  perMessageDeflate: false,
  verifyClient: (info, callback) => {
    const allowed = isAllowedOrigin(info.origin);
    callback(allowed, 403, 'Only the Hook Mic Pro extension may connect.');
  }
});

function sendError(socket, code, message) {
  if (socket.readyState === WebSocket.OPEN) {
    socket.send(JSON.stringify({ type: 'error', code, message }));
  }
  socket.close(1008, code);
}

function handleAudioPacket(socket, data) {
  if (!configuredFormat) {
    sendError(socket, 'NOT_CONFIGURED', 'Configure the PCM format before sending audio.');
    return;
  }
  if (!Buffer.isBuffer(data) || data.byteLength <= PACKET_HEADER_BYTES ||
      data.byteLength > MAX_PACKET_BYTES ||
      (data.byteLength - PACKET_HEADER_BYTES) % (configuredFormat.channels * 4) !== 0) {
    sendError(socket, 'INVALID_PCM', 'Expected interleaved Float32 PCM with aligned stereo frames.');
    return;
  }

  const sequence = data.readUInt32LE(0);
  const sentAt = data.readDoubleLE(4);
  const dspMs = data.readFloatLE(12);
  const packagingMs = data.readFloatLE(16);
  const frames = (data.byteLength - PACKET_HEADER_BYTES) /
    (configuredFormat.channels * Float32Array.BYTES_PER_ELEMENT);
  if (frames > MAX_PACKET_FRAMES) {
    sendError(socket, 'PACKET_TOO_LARGE', 'PCM packet exceeds the frame limit.');
    return;
  }
  if (frames !== 1024 || !Number.isFinite(sentAt) || !Number.isFinite(dspMs) ||
      dspMs < 0 || dspMs > 1000 || !Number.isFinite(packagingMs) ||
      packagingMs < 0 || packagingMs > 1000) {
    sendError(socket, 'INVALID_PACKET_METADATA', 'PCM packet timing metadata is invalid.');
    return;
  }

  const packetPeaks = [0, 0];
  const packetSquares = [0, 0];
  for (let frame = 0; frame < frames; frame++) {
    for (let channel = 0; channel < configuredFormat.channels; channel++) {
      const sample = data.readFloatLE(PACKET_HEADER_BYTES +
        (frame * configuredFormat.channels + channel) * 4);
      if (!Number.isFinite(sample) || Math.abs(sample) > 1.001) {
        sendError(socket, 'INVALID_SAMPLE', 'PCM samples must be finite and within [-1, 1].');
        return;
      }
      const absolute = Math.abs(sample);
      packetPeaks[channel] = Math.max(packetPeaks[channel], absolute);
      packetSquares[channel] += sample * sample;
    }
  }

  receivedFrames += frames;
  packetsReceived++;
  meterFrames += frames;
  for (let channel = 0; channel < configuredFormat.channels; channel++) {
    channelPeaks[channel] = Math.max(channelPeaks[channel], packetPeaks[channel]);
    channelSquares[channel] += packetSquares[channel];
  }

  if (lastSequence !== null) {
    const distance = (sequence - lastSequence) >>> 0;
    if (distance > 1 && distance < 0x80000000) packetsLost += distance - 1;
    else if (distance === 0 || distance >= 0x80000000) outOfOrderPackets++;
  }
  lastSequence = sequence;
  const transportMs = Date.now() - sentAt;
  const clockSkew = transportMs < 0;
  if (!clockSkew) {
    transportSampleCount++;
    transportTotalMs += transportMs;
    transportMaxMs = Math.max(transportMaxMs, transportMs);
    if (transportMs > frames / configuredFormat.sampleRate * 1000) latePackets++;
  }
  latestPacketTiming = {
    sequence,
    dspMs,
    packagingMs,
    transportMs: clockSkew ? null : transportMs,
    estimatedInputToHostMs: clockSkew
      ? null
      : (frames / configuredFormat.sampleRate * 1000) + dspMs + packagingMs + transportMs,
    clockSkew
  };
}

server.on('connection', socket => {
  let authenticated = false;
  const authTimer = setTimeout(() => {
    if (!authenticated) sendError(socket, 'AUTH_TIMEOUT', 'Authentication timed out.');
  }, AUTH_TIMEOUT_MS);
  authTimer.unref();

  socket.on('message', (data, isBinary) => {
    if (!authenticated) {
      if (isBinary || !Buffer.isBuffer(data) || data.byteLength > 4096) {
        sendError(socket, 'AUTH_REQUIRED', 'Send the pairing token before any audio data.');
        return;
      }

      let request;
      try {
        request = JSON.parse(data.toString('utf8'));
      } catch {
        sendError(socket, 'INVALID_AUTH', 'Authentication message must be valid JSON.');
        return;
      }
      if (request.type !== 'auth' || request.protocolVersion !== 1 ||
          !tokenMatches(request.token, pairingToken)) {
        sendError(socket, 'AUTH_FAILED', 'Pairing token or protocol version is invalid.');
        return;
      }
      if (activeClient && activeClient.readyState === WebSocket.OPEN) {
        sendError(socket, 'BUSY', 'Another authenticated panel is already connected.');
        return;
      }

      authenticated = true;
      clearTimeout(authTimer);
      activeClient = socket;
      lastSequence = null;
      socket.send(JSON.stringify({ type: 'authenticated', protocolVersion: 1 }));
      return;
    }

    if (isBinary) {
      handleAudioPacket(socket, data);
      return;
    }

    let message;
    try {
      message = JSON.parse(data.toString('utf8'));
    } catch {
      sendError(socket, 'INVALID_MESSAGE', 'Control message must be valid JSON.');
      return;
    }

    if (message.type === 'configure') {
      const validRate = Number.isInteger(message.sampleRate) &&
        message.sampleRate >= 8000 && message.sampleRate <= 192000;
      if (!validRate || message.channels !== 2 || message.format !== 'f32le' ||
          message.interleaved !== true || message.framesPerPacket !== 1024) {
        sendError(socket, 'UNSUPPORTED_FORMAT',
          'Supported format is interleaved stereo Float32 little-endian, 8–192 kHz, 1024 frames per packet.');
        return;
      }
      configuredFormat = {
        sampleRate: message.sampleRate,
        channels: message.channels,
        format: message.format
      };
      lastSequence = null;
      socket.send(JSON.stringify({ type: 'configured', ...configuredFormat }));
      return;
    }

    if (message.type === 'pause') {
      configuredFormat = null;
      lastSequence = null;
      socket.send(JSON.stringify({ type: 'paused' }));
      return;
    }

    sendError(socket, 'UNKNOWN_MESSAGE', `Unknown control message: ${String(message.type)}`);
  });

  socket.on('close', () => {
    clearTimeout(authTimer);
    if (activeClient === socket) {
      activeClient = null;
      configuredFormat = null;
      lastSequence = null;
    }
  });
  socket.on('error', error => console.error('[Host] WebSocket error:', error.message));
});

const meterTimer = setInterval(() => {
  if (!activeClient || activeClient.readyState !== WebSocket.OPEN ||
      activeClient.bufferedAmount > 64 * 1024 || !configuredFormat) return;

  const divisor = Math.max(1, meterFrames);
  activeClient.send(JSON.stringify({
    type: 'metrics',
    sampleRate: configuredFormat.sampleRate,
    channels: configuredFormat.channels,
    framesReceived: receivedFrames,
    channelPeaks: channelPeaks.slice(),
    channelRms: channelSquares.map(sum => Math.sqrt(sum / divisor)),
    packetsReceived,
    packetsLost,
    outOfOrderPackets,
    latePackets,
    latestPacketTiming: { ...latestPacketTiming },
    averageTransportMs: transportSampleCount
      ? transportTotalMs / transportSampleCount
      : null,
    maxTransportMs: transportSampleCount ? transportMaxMs : null
  }));
  channelPeaks = [0, 0];
  channelSquares = [0, 0];
  meterFrames = 0;
}, 250);
meterTimer.unref();

server.on('listening', () => {
  const address = server.address();
  if (!address || typeof address === 'string') {
    console.error('[Host] Server did not return a TCP listening address.');
    process.exitCode = 1;
    return;
  }
  console.log(`[Host] Listening on ws://${HOST}:${address.port}`);
  console.log(`[Host] Pairing token: ${pairingToken}`);
  console.log('[Host] Audio is received and metered only; no playback device is opened.');
});
server.on('error', error => {
  console.error('[Host] Server error:', error.message);
  process.exitCode = 1;
});

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(meterTimer);
  if (activeClient) activeClient.close(1001, 'Native Host shutting down');
  server.close();
}

process.parentPort?.on('message', event => {
  if (event.data?.type === 'shutdown') shutdown();
});
process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
