import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { AudioEngine } from '../audio/audio-engine.js';

class FakeNode {
  constructor() { this.connections = []; }
  connect(node) { this.connections.push(node); }
  disconnect() {}
  addEventListener() {}
}

class FakeAudioContext {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.sampleRate = options.sampleRate;
    this.state = 'running';
    this.listeners = {};
    this.closeCalls = 0;
    this.destination = new FakeNode();
    this.audioWorklet = { addModule: async () => {} };
    FakeAudioContext.instances.push(this);
  }

  createMediaStreamSource() { return new FakeNode(); }
  createAnalyser() { return Object.assign(new FakeNode(), { fftSize: 0 }); }
  createMediaStreamDestination() {
    return Object.assign(new FakeNode(), { stream: makeStream() });
  }
  createGain() { return Object.assign(new FakeNode(), { gain: { value: 1 } }); }
  addEventListener(event, callback) {
    (this.listeners[event] ||= []).push(callback);
  }
  removeEventListener(event, callback) {
    this.listeners[event] = (this.listeners[event] || []).filter(item => item !== callback);
  }
  dispatch(event) {
    (this.listeners[event] || []).forEach(callback => callback());
  }
  async resume() { this.state = 'running'; this.dispatch('statechange'); }
  async close() { this.closeCalls++; this.state = 'closed'; this.dispatch('statechange'); }
}

class FakeAudioWorkletNode extends FakeNode {
  constructor() {
    super();
    this.port = { onmessage: null, postMessage() {} };
    this.listeners = {};
  }
  addEventListener(event, callback) {
    (this.listeners[event] ||= []).push(callback);
  }
  dispatch(event) {
    (this.listeners[event] || []).forEach(callback => callback());
  }
}

let nextStream;
let getUserMediaImpl;
let availableDevices;

function makeTrack() {
  const listeners = {};
  return {
    stopped: false,
    stop() { this.stopped = true; },
    label: 'Test microphone',
    readyState: 'live',
    getSettings: () => ({ deviceId: 'mic-1', sampleRate: 48000, channelCount: 2 }),
    addEventListener(event, callback) {
      (listeners[event] ||= []).push(callback);
    },
    dispatch(event) {
      (listeners[event] || []).forEach(callback => callback());
    }
  };
}

function makeStream() {
  const tracks = [makeTrack()];
  return {
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks
  };
}

test.beforeEach(() => {
  FakeAudioContext.instances = [];
  nextStream = undefined;
  getUserMediaImpl = async () => {
    if (nextStream instanceof Error) throw nextStream;
    return nextStream || (nextStream = makeStream());
  };
  availableDevices = [{ kind: 'audioinput', deviceId: 'mic-1' }];
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  globalThis.chrome = { runtime: { getURL: path => path } };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: (...args) => getUserMediaImpl(...args),
        enumerateDevices: async () => availableDevices,
        addEventListener() {},
        removeEventListener() {}
      }
    }
  });
});

test('start creates the worklet graph and stop releases streams and context', async () => {
  const engine = new AudioEngine();
  const output = await engine.start();

  assert.equal(engine.running, true);
  assert.equal(engine.getSampleRate(), 48000);
  assert.equal(output, engine.getOutputStream());
  const originalStream = engine.getOriginalStream();
  assert.ok(originalStream);
  assert.notEqual(originalStream, output);
  const inputStream = engine.stream;
  const outputStream = engine.destNode.stream;
  const rawInputStream = engine.rawDestNode.stream;
  const context = engine.ctx;
  assert.deepEqual(engine.analyserIn.connections, [engine.rawDestNode, engine.workletNode]);
  assert.deepEqual(engine.workletNode.connections, [engine.analyserOut, engine.destNode]);

  await engine.stop();

  assert.equal(engine.running, false);
  assert.equal(engine.ctx, null);
  assert.equal(context.state, 'closed');
  assert.equal(inputStream.tracks[0].stopped, true);
  assert.equal(outputStream.tracks[0].stopped, true);
  assert.equal(rawInputStream.tracks[0].stopped, true);
});

test('AudioEngine forwards AudioWorklet PCM messages to bridge listeners', async () => {
  const engine = new AudioEngine();
  await engine.start();
  const packet = {
    type: 'pcm',
    buffer: new ArrayBuffer(16),
    frames: 2,
    channels: 2,
    sampleRate: 48000
  };
  let received;
  engine.on('pcm', value => { received = value; });
  engine.workletNode.port.onmessage({ data: packet });

  assert.equal(received, packet);
  engine.setBridgeEnabled(true);
  assert.equal(engine.bridgeEnabled, true);
  await engine.stop();
  assert.equal(engine.bridgeEnabled, false);
});

test('a microphone permission failure closes the partial context and permits retry', async () => {
  const engine = new AudioEngine();
  nextStream = new Error('Permission denied');
  nextStream.name = 'NotAllowedError';

  await assert.rejects(engine.start(), /Permission denied/);
  assert.equal(engine.running, false);
  assert.equal(engine.ctx, null);
  assert.equal(engine.permissionStatus, 'denied');
  assert.equal(FakeAudioContext.instances[0].state, 'closed');

  nextStream = makeStream();
  await engine.start();
  assert.equal(engine.running, true);
  await engine.stop();
});

test('a suspended AudioContext resumes and reports its real state', async () => {
  const engine = new AudioEngine();
  await engine.start();
  const context = engine.ctx;
  context.state = 'suspended';
  context.dispatch('statechange');
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(context.state, 'running');
  assert.equal(engine.getDiagnostics().contextState, 'running');
  await engine.stop();
});

test('device removal stops the active stream and releases the context', async () => {
  const engine = new AudioEngine();
  let disconnected = 0;
  engine.on('deviceDisconnected', () => disconnected++);
  await engine.start('mic-1');
  availableDevices = [];
  await engine._deviceChangeListener();

  assert.equal(disconnected, 1);
  assert.equal(engine.running, false);
  assert.equal(engine.ctx, null);
});

test('stop during pending microphone permission does not leak a late stream', async () => {
  const engine = new AudioEngine();
  let resolveCapture;
  getUserMediaImpl = () => new Promise(resolve => { resolveCapture = resolve; });
  const start = engine.start();
  await new Promise(resolve => setImmediate(resolve));
  await engine.stop();
  const lateStream = makeStream();
  resolveCapture(lateStream);

  await assert.rejects(start, error => error.name === 'AbortError');
  assert.equal(lateStream.tracks[0].stopped, true);
  assert.equal(engine.ctx, null);
});

test('concurrent stop calls close the AudioContext once', async () => {
  const engine = new AudioEngine();
  await engine.start();
  const context = engine.ctx;
  await Promise.all([engine.stop(), engine.stop()]);
  assert.equal(context.closeCalls, 1);
});

test('AudioWorklet processor failure stops the graph and preserves its error state', async () => {
  const engine = new AudioEngine();
  await engine.start();
  const context = engine.ctx;
  const errorPromise = new Promise(resolve => engine.on('error', resolve));
  engine.workletNode.dispatch('processorerror');
  await errorPromise;
  await new Promise(resolve => setImmediate(resolve));

  assert.equal(engine.running, false);
  assert.equal(engine.ctx, null);
  assert.equal(context.state, 'closed');
  assert.equal(engine.workletStatus, 'error');
});

test('unexpected AudioContext closure stops the engine', async () => {
  const engine = new AudioEngine();
  await engine.start();
  const context = engine.ctx;
  const stopped = new Promise(resolve => engine.on('stopped', resolve));
  context.state = 'closed';
  context.dispatch('statechange');
  await stopped;

  assert.equal(engine.running, false);
  assert.equal(engine.ctx, null);
});

test('concurrent start requests share one audio graph', async () => {
  const engine = new AudioEngine();
  const outputs = await Promise.all([engine.start(), engine.start()]);

  assert.equal(FakeAudioContext.instances.length, 1);
  assert.equal(outputs[0], outputs[1]);
  await engine.stop();
});

test('repeated engine start and stop releases each audio context', async () => {
  const engine = new AudioEngine();
  for (let iteration = 0; iteration < 3; iteration++) {
    await engine.start();
    const context = engine.ctx;
    await engine.stop();
    assert.equal(context.state, 'closed');
    assert.equal(engine.running, false);
    assert.equal(engine.ctx, null);
  }
  assert.equal(FakeAudioContext.instances.length, 3);
});

function createWorkletProcessor(postedMessages = []) {
  let Processor;
  const source = readFileSync(new URL('../audio/audio-worklet-processor.js', import.meta.url), 'utf8');
  runInNewContext(source, {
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
  return new Processor();
}

function processBlock(processor, left, right) {
  const outLeft = new Float32Array(left.length);
  const outRight = new Float32Array(left.length);
  processor.process([[left, right]], [[outLeft, outRight]]);
  return [outLeft, outRight];
}

test('worklet preserves independent stereo input channels', () => {
  const processor = createWorkletProcessor();
  processor._ngThreshold = 0;
  processor._channels.forEach(channel => {
    channel.gate.open = true;
    channel.gate.smooth = 1;
  });
  const left = new Float32Array(128).fill(0.2);
  const right = new Float32Array(128).fill(-0.4);

  const [outLeft, outRight] = processBlock(processor, left, right);

  assert.ok(Math.abs(outLeft[100] - 0.2) < 0.001);
  assert.ok(Math.abs(outRight[100] + 0.4) < 0.001);
});

test('noise gate and chorus state do not leak between stereo channels', () => {
  const processor = createWorkletProcessor();
  processor._ngThreshold = 0.1;
  processor._wetDry = 1;
  processor._effectType = 'chorus';
  assert.notEqual(processor._channels[0].chorusBuffer, processor._channels[1].chorusBuffer);
  assert.notEqual(processor._channels[0].delayBuffer, processor._channels[1].delayBuffer);
  assert.notEqual(processor._channels[0].vibratoBuffer, processor._channels[1].vibratoBuffer);
  assert.notEqual(processor._channels[0].reverbBuffers[0], processor._channels[1].reverbBuffers[0]);
  const left = new Float32Array(128).fill(0.02);
  const right = new Float32Array(128).fill(0.8);

  const [outLeft, outRight] = processBlock(processor, left, right);

  assert.ok(outLeft.every(sample => sample === 0));
  assert.ok(outRight.some(sample => Math.abs(sample) > 0.01));
  assert.ok(processor._channels[0].chorusBuffer.every(sample => sample === 0));
  assert.ok(processor._channels[1].chorusBuffer.some(sample => Math.abs(sample) > 0));
});

test('pitch control changes the dominant sine frequency', () => {
  const processor = createWorkletProcessor();
  processor._ngThreshold = 0;
  processor._channels.forEach(channel => {
    channel.gate.open = true;
    channel.gate.smooth = 1;
  });
  processor._pitch = 1.5;

  const output = [];
  const totalFrames = 24000;
  for (let offset = 0; offset < totalFrames; offset += 128) {
    const length = Math.min(128, totalFrames - offset);
    const input = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      input[i] = Math.sin(2 * Math.PI * 220 * (offset + i) / 48000) * 0.3;
    }
    output.push(...processBlock(processor, input, input)[0]);
  }

  let crossings = 0;
  const start = 6000;
  for (let i = start + 1; i < output.length; i++) {
    if (output[i - 1] <= 0 && output[i] > 0) crossings++;
  }
  const measuredHz = crossings * 48000 / (output.length - start);
  assert.ok(measuredHz > 310 && measuredHz < 350, `Expected about 330 Hz, got ${measuredHz}`);
});

test('formant setting changes the spectral envelope independently of pitch', () => {
  function render(formant) {
    const processor = createWorkletProcessor();
    processor._ngThreshold = 0;
    processor._channels.forEach(channel => {
      channel.gate.open = true;
      channel.gate.smooth = 1;
    });
    processor._formant = formant;
    processor._formantCurrent = formant;
    processor._updateFormantFilters();
    let sumSquares = 0;
    let samples = 0;
    for (let offset = 0; offset < 12000; offset += 128) {
      const length = Math.min(128, 12000 - offset);
      const input = new Float32Array(length);
      for (let i = 0; i < length; i++) {
        input[i] = Math.sin(2 * Math.PI * 500 * (offset + i) / 48000) * 0.3;
      }
      const [left] = processBlock(processor, input, input);
      for (let i = 4096 - offset; i < length; i++) {
        if (i < 0) continue;
        sumSquares += left[i] * left[i];
        samples++;
      }
    }
    return Math.sqrt(sumSquares / samples);
  }

  const neutralLevel = render(1);
  const shiftedLevel = render(2);
  assert.ok(shiftedLevel < neutralLevel * 0.8,
    `Expected shifted 500 Hz formant band to attenuate; neutral=${neutralLevel}, shifted=${shiftedLevel}`);
});

test('worklet sends processed interleaved stereo PCM in bounded 1024-frame packets', () => {
  const messages = [];
  const processor = createWorkletProcessor(messages);
  processor._ngThreshold = 0;
  processor._onMsg({ type: 'setBridgeEnabled', enabled: true });
  processor._channels.forEach(channel => {
    channel.gate.open = true;
    channel.gate.smooth = 1;
  });

  for (let block = 0; block < 8; block++) {
    const left = new Float32Array(128).fill(0.25);
    const right = new Float32Array(128).fill(-0.25);
    processBlock(processor, left, right);
  }

  const packet = messages.find(message => message.data.type === 'pcm');
  assert.ok(packet);
  assert.equal(packet.data.frames, 1024);
  assert.equal(packet.data.channels, 2);
  assert.equal(packet.data.sampleRate, 48000);
  assert.equal(packet.transfer.length, 1);
  assert.equal(packet.transfer[0], packet.data.buffer);
  assert.equal(packet.data.sequence, 1);
  assert.ok(Number.isFinite(packet.data.sentAt));
  assert.ok(Number.isFinite(packet.data.dspMs));
  assert.ok(Number.isFinite(packet.data.packagingMs));
  assert.equal(packet.data.buffer.byteLength, 20 + 1024 * 2 * 4);
  const header = new DataView(packet.data.buffer);
  assert.equal(header.getUint32(0, true), packet.data.sequence);
  assert.equal(header.getFloat64(4, true), packet.data.sentAt);
  const samples = new Float32Array(packet.data.buffer, 20);
  assert.equal(samples.length, 2048);
  assert.ok(Math.abs(samples[0] - 0.25) < 0.001);
  assert.ok(Math.abs(samples[1] + 0.25) < 0.001);
  assert.ok(Math.abs(samples[1022] - 0.25) < 0.001);
  assert.ok(Math.abs(samples[1023] + 0.25) < 0.001);
});

test('worklet meters separate quiet stereo input and detect input clipping and limiter activity', () => {
  const processor = createWorkletProcessor();
  processor._ngThreshold = 0;
  processor._compThresh = 10;
  processor._gain = 5;
  processor._channels.forEach(channel => {
    channel.gate.open = true;
    channel.gate.smooth = 1;
  });
  const messages = [];
  processor.port.postMessage = data => messages.push(data);
  const left = new Float32Array(128).fill(0.5);
  const right = new Float32Array(128).fill(-1.1);
  processBlock(processor, left, right);
  processBlock(processor, left, right);

  const meter = messages.find(message => message.type === 'meters');
  assert.ok(meter);
  assert.equal(meter.inPeakL, 0.5);
  assert.ok(meter.inPeakR > 1);
  assert.ok(meter.inRmsL > 0.49 && meter.inRmsL < 0.51);
  assert.ok(meter.inRmsR > 1.09);
  assert.ok(meter.inputClippedSamples > 0);
  assert.ok(meter.limiterHits > 0);
  assert.ok(meter.outPeakL <= 0.95);
  assert.ok(meter.outPeakR <= 0.95);
});

test('worklet reports a low-level stereo signal without inventing level', () => {
  const processor = createWorkletProcessor();
  processor._ngThreshold = 0;
  const messages = [];
  processor.port.postMessage = data => messages.push(data);
  const left = new Float32Array(128).fill(0.00001);
  const right = new Float32Array(128).fill(-0.00002);
  processBlock(processor, left, right);
  processBlock(processor, left, right);

  const meter = messages.find(message => message.type === 'meters');
  assert.ok(meter);
  assert.ok(Math.abs(meter.inRmsL - 0.00001) < 1e-9);
  assert.ok(Math.abs(meter.inRmsR - 0.00002) < 1e-9);
  assert.equal(meter.inputClippedSamples, 0);
});

test('worklet remains bounded while processing a sustained 30-second stereo stream', () => {
  const processor = createWorkletProcessor();
  processor._ngThreshold = 0;
  processor._onMsg({ type: 'setBridgeEnabled', enabled: true });
  processor._channels.forEach(channel => {
    channel.gate.open = true;
    channel.gate.smooth = 1;
  });
  const left = new Float32Array(128).fill(0.2);
  const right = new Float32Array(128).fill(-0.3);
  const output = [new Float32Array(128), new Float32Array(128)];
  let packets = 0;
  processor.port.postMessage = message => {
    if (message.type === 'pcm') packets++;
  };

  for (let block = 0; block < 48000 / 128 * 30; block++) {
    processor.process([[left, right]], [output]);
  }

  assert.equal(packets, Math.floor(30 * 48000 / 1024));
  assert.ok(processor._bridgeFrameCount < processor._bridgeFramesPerPacket);
  assert.ok(processor._bridgeBuffer.byteLength === 1024 * 2 * 4);
});
