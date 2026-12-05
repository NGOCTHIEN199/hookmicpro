// ============================================================
// HOOK MIC PRO — Native Audio Host (Node.js WebSocket relay)
// Routes processed PCM from browser → virtual audio device
// ============================================================

const { WebSocketServer } = require('ws');
const portAudio           = require('naudiodon');

const SAMPLE_RATE  = 48000;
const CHANNELS     = 1;
const BIT_DEPTH    = 16;
const WS_PORT      = 9876;

let outputStream = null;
let device       = null;

// Require the product endpoint instead of silently routing audio to speakers.
function findVirtualDevice() {
  const devices = portAudio.getDevices();
  const device = devices.find(d =>
    d.name === 'HOOK MIC PRO Virtual Microphone' &&
    d.maxOutputChannels >= CHANNELS
  );
  if (!device) {
    throw new Error('HOOK MIC PRO Virtual Microphone output endpoint is not installed.');
  }
  return device.id;
}

function startOutput(deviceId) {
  outputStream = new portAudio.AudioIO({
    outOptions: {
      channelCount:  CHANNELS,
      sampleFormat:  portAudio.SampleFormat16Bit,
      sampleRate:    SAMPLE_RATE,
      deviceId:      deviceId,
      closeOnError:  false
    }
  });
  outputStream.start();
  console.log(`[Host] Audio output started → device ${deviceId}`);
}

const wss = new WebSocketServer({ host: '127.0.0.1', port: WS_PORT, maxPayload: 65536 });
console.log(`[Host] WebSocket server listening on ws://127.0.0.1:${WS_PORT}`);

wss.on('connection', (ws) => {
  console.log('[Host] Browser connected');
  try {
    startOutput(findVirtualDevice());
  } catch (err) {
    console.error('[Host] Cannot start audio output:', err.message);
    ws.close(1011, 'HOOK MIC PRO endpoint unavailable');
    return;
  }

  ws.on('message', (data, isBinary) => {
    if (!isBinary || !Buffer.isBuffer(data) || data.byteLength % 4 !== 0) {
      ws.close(1003, 'Expected aligned binary Float32 audio frames');
      return;
    }

    // data is a Buffer of Float32 samples; convert to Int16 PCM
    const sampleCount = data.byteLength / 4;
    const pcm = Buffer.allocUnsafe(sampleCount * 2);
    for (let i = 0; i < sampleCount; i++) {
      const sample = data.readFloatLE(i * 4);
      if (!Number.isFinite(sample)) {
        ws.close(1003, 'Audio frames must contain finite samples');
        return;
      }
      const s = Math.max(-1, Math.min(1, sample));
      pcm.writeInt16LE(Math.round(s * 32767), i * 2);
    }
    if (outputStream && !outputStream.destroyed) {
      outputStream.write(pcm);
    }
  });

  ws.on('close', () => {
    console.log('[Host] Browser disconnected');
    outputStream?.quit();
    outputStream = null;
  });

  ws.on('error', (err) => console.error('[Host] WS error:', err.message));
});

process.on('SIGINT', () => {
  outputStream?.quit();
  wss.close();
  process.exit();
});
