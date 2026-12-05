import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { AudioBridge } from '../audio/audio-bridge.js';

const requireNative = createRequire(new URL('../native/host.js', import.meta.url));
const WebSocket = requireNative('ws');
const EXTENSION_ORIGIN = 'chrome-extension://abcdefghijklmnopabcdefghijklmnop';
const HOST_PATH = fileURLToPath(new URL('../native/host.js', import.meta.url));

class MockWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;
  static instances = [];

  constructor(url) {
    this.url = url;
    this.readyState = MockWebSocket.CONNECTING;
    this.bufferedAmount = 0;
    this.sent = [];
    MockWebSocket.instances.push(this);
    queueMicrotask(() => {
      if (this.readyState !== MockWebSocket.CONNECTING) return;
      this.readyState = MockWebSocket.OPEN;
      this.onopen?.();
    });
  }

  send(data) { this.sent.push(data); }

  receive(message) {
    this.onmessage?.({ data: JSON.stringify(message) });
  }

  close(code = 1000) {
    if (this.readyState === MockWebSocket.CLOSED) return;
    this.readyState = MockWebSocket.CLOSED;
    this.onclose?.({ code });
  }
}

class TestEngine {
  constructor() {
    this.running = false;
    this.listeners = {};
    this.bridgeEnabled = false;
  }

  on(event, callback) {
    (this.listeners[event] ||= []).push(callback);
  }

  emit(event, data) {
    (this.listeners[event] || []).forEach(callback => callback(data));
  }

  setBridgeEnabled(enabled) {
    this.bridgeEnabled = enabled;
  }

  getSampleRate() {
    return 48000;
  }
}

function waitForStatus(bridge, predicate, timeout = 5000) {
  return new Promise((resolve, reject) => {
    const finish = bridge.on('status', state => {
      if (!predicate(state)) return;
      clearTimeout(timer);
      finish();
      resolve(state);
    });
    const timer = setTimeout(() => {
      finish();
      reject(new Error(`Timed out waiting for bridge status; last=${bridge.status}`));
    }, timeout);
    if (predicate({ status: bridge.status, audioConfigured: bridge.audioConfigured })) {
      clearTimeout(timer);
      finish();
      resolve({ status: bridge.status, audioConfigured: bridge.audioConfigured });
    }
  });
}

function waitForMetrics(bridge, predicate, description, timeout = 3000) {
  return new Promise((resolve, reject) => {
    let unsubscribe;
    const timer = setTimeout(() => {
      unsubscribe?.();
      reject(new Error(`Timed out waiting for ${description}.`));
    }, timeout);
    unsubscribe = bridge.on('metrics', metrics => {
      if (!predicate(metrics)) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(metrics);
    });
  });
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      server.close(error => error ? reject(error) : resolve(port));
    });
  });
}

async function startNativeHost(port, { token, configDir, electronMode = false }) {
  const env = { ...process.env, HOOKMIC_PORT: String(port) };
  delete env.HOOKMIC_TOKEN;
  delete env.HOOKMIC_CONFIG_DIR;
  delete env.HOOKMIC_ELECTRON_MODE;
  if (token) env.HOOKMIC_TOKEN = token;
  if (configDir) env.HOOKMIC_CONFIG_DIR = configDir;
  if (electronMode) env.HOOKMIC_ELECTRON_MODE = '1';
  const child = spawn(process.execPath, [HOST_PATH], {
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let output = '';
  let errors = '';
  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { output += chunk; });
  child.stderr.on('data', chunk => { errors += chunk; });

  await new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error(`Native Host startup timeout: ${output}\n${errors}`)), 5000);
    child.stdout.on('data', () => {
      if (!output.includes('Listening on') || !output.includes('Pairing token:')) return;
      clearTimeout(timeout);
      resolve();
    });
    child.once('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    child.once('exit', code => {
      if (code === null || output.includes('Listening on')) return;
      clearTimeout(timeout);
      reject(new Error(`Native Host exited during startup (${code}): ${output}\n${errors}`));
    });
  });
  const pairingToken = output.match(/Pairing token: ([A-Za-z0-9_-]{43})/)?.[1];
  assert.ok(pairingToken, 'Native Host should print a valid pairing token');
  return { child, pairingToken };
}

async function stopChild(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  await exited;
}

function makePcmPacket(frames, left, right) {
  const sequence = 1;
  const sentAt = Date.now();
  const dspMs = 0.1;
  const packagingMs = 0.02;
  const buffer = new ArrayBuffer(20 + frames * 2 * Float32Array.BYTES_PER_ELEMENT);
  const view = new DataView(buffer);
  view.setUint32(0, sequence, true);
  view.setFloat64(4, sentAt, true);
  view.setFloat32(12, dspMs, true);
  view.setFloat32(16, packagingMs, true);
  const samples = new Float32Array(buffer, 20);
  for (let frame = 0; frame < frames; frame++) {
    samples[frame * 2] = left;
    samples[frame * 2 + 1] = right;
  }
  return {
    buffer,
    frames,
    channels: 2,
    sampleRate: 48000,
    sequence,
    sentAt,
    dspMs,
    packagingMs
  };
}

function makeProcessedWorkletPacket(leftValue, rightValue) {
  const postedMessages = [];
  let Processor;
  const workletSource = readFileSync(
    new URL('../audio/audio-worklet-processor.js', import.meta.url), 'utf8');
  runInNewContext(workletSource, {
    AudioWorkletProcessor: class {
      constructor() {
        this.port = {
          onmessage: null,
          postMessage: (data, transfer) => postedMessages.push({ data, transfer })
        };
      }
    },
    sampleRate: 48000,
    currentTime: 0,
    ArrayBuffer,
    Float32Array,
    Math,
    Number,
    isFinite,
    registerProcessor: (name, processor) => {
      assert.equal(name, 'hook-mic-processor');
      Processor = processor;
    }
  });

  const processor = new Processor();
  processor._ngThreshold = 0;
  processor._onMsg({ type: 'setBridgeEnabled', enabled: true });
  processor._channels.forEach(channel => {
    channel.gate.open = true;
    channel.gate.smooth = 1;
  });
  for (let block = 0; block < 8; block++) {
    const left = new Float32Array(128).fill(leftValue);
    const right = new Float32Array(128).fill(rightValue);
    processor.process([[left, right]], [[new Float32Array(128), new Float32Array(128)]]);
  }
  const packet = postedMessages.find(message => message.data.type === 'pcm');
  assert.ok(packet, 'AudioWorklet should produce a transfer-ready PCM frame');
  return packet.data;
}

test('bridge authenticates to localhost, configures stereo PCM, and enforces backpressure', async () => {
  MockWebSocket.instances = [];
  const engine = new TestEngine();
  engine.running = true;
  const bridge = new AudioBridge(engine, { WebSocketImpl: MockWebSocket });
  const token = 'A'.repeat(43);

  assert.equal(bridge.connect(token), true);
  assert.equal(bridge.connect(token), true);
  assert.equal(MockWebSocket.instances.length, 1);
  const socket = MockWebSocket.instances[0];
  assert.equal(socket.url, 'ws://127.0.0.1:9876/');
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(socket.sent[0]).token, token);

  socket.receive({ type: 'authenticated', protocolVersion: 1 });
  const configure = JSON.parse(socket.sent[1]);
  assert.equal(configure.sampleRate, 48000);
  assert.equal(configure.channels, 2);
  assert.equal(configure.format, 'f32le');
  assert.equal(configure.interleaved, true);
  socket.receive({ type: 'configured', sampleRate: 48000, channels: 2, format: 'f32le' });
  assert.equal(engine.bridgeEnabled, true);

  const packet = makePcmPacket(1024, 0.25, -0.5);
  engine.emit('pcm', packet);
  assert.equal(socket.sent[2], packet.buffer);
  socket.bufferedAmount = 128 * 1024;
  engine.emit('pcm', packet);
  assert.equal(bridge.droppedFrames, 1024);
  assert.equal(socket.sent.length, 3);

  bridge.disconnect();
  assert.equal(engine.bridgeEnabled, false);
  assert.equal(bridge.status, 'disconnected');
});

test('bridge targets the assigned per-session Native Host port', () => {
  const engine = new TestEngine();
  const bridge = new AudioBridge(engine, { WebSocketImpl: MockWebSocket });
  const token = 'A'.repeat(43);

  assert.equal(bridge.connect(token, 43210), true);
  assert.equal(MockWebSocket.instances.at(-1).url, 'ws://127.0.0.1:43210/');
  assert.throws(() => bridge.connect(token, 0), /valid TCP port/);
  bridge.disconnect();
});

test('bridge reconnects after transport loss and stops retrying after manual disconnect', async () => {
  MockWebSocket.instances = [];
  const engine = new TestEngine();
  engine.running = true;
  const bridge = new AudioBridge(engine, { WebSocketImpl: MockWebSocket });
  const token = 'B'.repeat(43);
  bridge.connect(token);
  const firstSocket = MockWebSocket.instances[0];
  await new Promise(resolve => setImmediate(resolve));
  firstSocket.receive({ type: 'authenticated', protocolVersion: 1 });
  firstSocket.receive({ type: 'configured', sampleRate: 48000, channels: 2, format: 'f32le' });

  const reconnecting = waitForStatus(bridge, state => state.status === 'reconnecting');
  firstSocket.close(1006);
  await reconnecting;
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(MockWebSocket.instances.length, 2);
  const secondSocket = MockWebSocket.instances[1];
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(JSON.parse(secondSocket.sent[0]).token, token);
  secondSocket.receive({ type: 'authenticated', protocolVersion: 1 });
  secondSocket.receive({ type: 'configured', sampleRate: 48000, channels: 2, format: 'f32le' });
  assert.equal(bridge.audioConfigured, true);
  assert.equal(bridge.reconnectCount, 1);

  const connectingAgain = waitForStatus(bridge, state => state.status === 'connecting');
  bridge.reconnect();
  await connectingAgain;
  assert.equal(MockWebSocket.instances.length, 3);
  const thirdSocket = MockWebSocket.instances[2];
  await new Promise(resolve => setImmediate(resolve));
  thirdSocket.receive({ type: 'authenticated', protocolVersion: 1 });
  thirdSocket.receive({ type: 'configured', sampleRate: 48000, channels: 2, format: 'f32le' });
  assert.equal(bridge.reconnectCount, 2);

  bridge.disconnect();
  await new Promise(resolve => setTimeout(resolve, 550));
  assert.equal(MockWebSocket.instances.length, 3);
});

test('Native Host allows the packaged Electron file origin only in Electron mode', async () => {
  const port = await getFreePort();
  const configDir = await mkdtemp(join(tmpdir(), 'hookmic-electron-origin-test-'));
  let child;
  let socket;
  try {
    const regularHost = await startNativeHost(port, { configDir });
    child = regularHost.child;
    socket = new WebSocket(`ws://127.0.0.1:${port}/`, { origin: 'file://' });
    const rejectedStatus = await new Promise((resolve, reject) => {
      socket.once('unexpected-response', (_request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
      socket.once('error', reject);
    });
    assert.equal(rejectedStatus, 403);
    socket = null;
    await stopChild(child);

    const electronHost = await startNativeHost(port, {
      token: regularHost.pairingToken,
      configDir,
      electronMode: true
    });
    child = electronHost.child;
    socket = new WebSocket(`ws://127.0.0.1:${port}/`, { origin: 'file://' });
    await once(socket, 'open');
    const authenticated = once(socket, 'message');
    socket.send(JSON.stringify({
      type: 'auth',
      protocolVersion: 1,
      token: electronHost.pairingToken
    }));
    const [message] = await authenticated;
    assert.equal(JSON.parse(message.toString()).type, 'authenticated');
  } finally {
    socket?.close();
    if (child) await stopChild(child);
    await rm(configDir, { recursive: true, force: true });
  }
});

test('Native Host authenticates, receives stereo PCM, and resumes after host restart', async () => {
  const port = await getFreePort();
  const configDir = await mkdtemp(join(tmpdir(), 'hookmic-bridge-test-'));
  let child;
  let bridge;
  try {
    const firstHost = await startNativeHost(port, { configDir });
    child = firstHost.child;
    const token = firstHost.pairingToken;
    const wrongOrigin = new WebSocket(`ws://127.0.0.1:${port}/`, {
      origin: 'https://untrusted.example'
    });

    test('packaged Native Host keeps its CommonJS scope and runtime resources', () => {
      const nativePackage = JSON.parse(readFileSync(
        new URL('../native/package.json', import.meta.url), 'utf8'));
      const appPackage = JSON.parse(readFileSync(
        new URL('../package.json', import.meta.url), 'utf8'));
      const resources = appPackage.build.extraResources;

      assert.equal(nativePackage.type, 'commonjs');
      assert.ok(resources.some(resource =>
        resource.from === 'native/host.js' && resource.to === 'native/host.js'));
      assert.ok(resources.some(resource =>
        resource.from === 'native/package.json' && resource.to === 'native/package.json'));
      assert.ok(resources.some(resource =>
        resource.from === 'node_modules/ws' && resource.to === 'native/node_modules/ws'));
    });

    const originStatus = await new Promise((resolve, reject) => {
      wrongOrigin.once('unexpected-response', (request, response) => {
        response.resume();
        resolve(response.statusCode);
      });
      wrongOrigin.once('error', reject);
    });
    assert.equal(originStatus, 403);

    const invalidSocket = new WebSocket(`ws://127.0.0.1:${port}/`, {
      origin: EXTENSION_ORIGIN
    });
    const invalidAuthMessage = new Promise((resolve, reject) => {
      invalidSocket.once('message', data => resolve(JSON.parse(data.toString())));
      invalidSocket.once('error', reject);
    });
    await once(invalidSocket, 'open');
    invalidSocket.send(JSON.stringify({
      type: 'auth',
      protocolVersion: 1,
      token: 'Z'.repeat(43)
    }));
    const invalidAuth = await invalidAuthMessage;
    assert.equal(invalidAuth.code, 'AUTH_FAILED');
    await once(invalidSocket, 'close');

    const ExtensionOriginSocket = class extends WebSocket {
      constructor(url) {
        super(url, { origin: EXTENSION_ORIGIN });
      }
    };
    const engine = new TestEngine();
    engine.running = true;
    bridge = new AudioBridge(engine, {
      WebSocketImpl: ExtensionOriginSocket,
      port
    });
    const connected = waitForStatus(bridge,
      state => state.status === 'connected' && state.audioConfigured);
    bridge.connect(token);
    await connected;

    const workletPacket = makeProcessedWorkletPacket(0.25, -0.5);
    assert.equal(workletPacket.frames, 1024);
    assert.equal(workletPacket.channels, 2);
    const metricsPromise = waitForMetrics(
      bridge,
      metrics => metrics.framesReceived >= workletPacket.frames,
      'Native Host PCM frame metrics'
    );
    engine.emit('pcm', workletPacket);
    const metrics = await metricsPromise;
    assert.equal(metrics.sampleRate, 48000);
    assert.equal(metrics.channels, 2);
    assert.equal(metrics.framesReceived, 1024);
    assert.ok(Math.abs(metrics.channelPeaks[0] - 0.25) < 0.001);
    assert.ok(Math.abs(metrics.channelPeaks[1] - 0.5) < 0.001);
    assert.equal(metrics.packetsReceived, 1);
    assert.equal(metrics.packetsLost, 0);
    assert.equal(metrics.latestPacketTiming.sequence, 1);
    assert.ok(Number.isFinite(metrics.latestPacketTiming.dspMs));
    assert.ok(Number.isFinite(metrics.latestPacketTiming.packagingMs));
    assert.ok(Number.isFinite(metrics.latestPacketTiming.transportMs));
    assert.ok(metrics.latestPacketTiming.estimatedInputToHostMs >=
      metrics.latestPacketTiming.transportMs);

    const gapMetricsPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error('Timed out waiting for packet gap metrics.'));
      }, 3000);
      const unsubscribe = bridge.on('metrics', value => {
        if (value.packetsReceived < 2) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(value);
      });
    });
    const skippedPacket = makeProcessedWorkletPacket(0.2, -0.4);
    skippedPacket.sequence = 3;
    new DataView(skippedPacket.buffer).setUint32(0, 3, true);
    engine.emit('pcm', skippedPacket);
    const gapMetrics = await gapMetricsPromise;
    assert.equal(gapMetrics.packetsReceived, 2);
    assert.equal(gapMetrics.packetsLost, 1);

    const reconnecting = waitForStatus(bridge, state => state.status === 'reconnecting');
    await stopChild(child);
    child = null;
    await reconnecting;
    const restartedHost = await startNativeHost(port, { configDir });
    child = restartedHost.child;
    assert.equal(restartedHost.pairingToken, token);
    await waitForStatus(bridge,
      state => state.status === 'connected' && state.audioConfigured);
    assert.equal(engine.bridgeEnabled, true);

    const restartedHostMetrics = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        unsubscribe();
        reject(new Error('Timed out waiting for restarted Native Host metrics.'));
      }, 3000);
      const unsubscribe = bridge.on('metrics', value => {
        if (value.framesReceived === 0) return;
        clearTimeout(timer);
        unsubscribe();
        resolve(value);
      });
    });
    engine.emit('pcm', makeProcessedWorkletPacket(0.1, -0.3));
    const restartedMetrics = await restartedHostMetrics;
    assert.equal(restartedMetrics.framesReceived, 1024);
    assert.ok(Math.abs(restartedMetrics.channelPeaks[0] - 0.1) < 0.001);
    assert.ok(Math.abs(restartedMetrics.channelPeaks[1] - 0.3) < 0.001);
  } finally {
    bridge?.dispose();
    await stopChild(child);
    await rm(configDir, { recursive: true, force: true });
  }
});
