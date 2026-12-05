import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { AudioEngine } from '../audio/audio-engine.js';

class FakeNode {
  connect() {}
  disconnect() {}
  addEventListener() {}
}

class FakeAudioContext {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.sampleRate = options.sampleRate;
    this.state = 'running';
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
  async resume() { this.state = 'running'; }
  async close() { this.state = 'closed'; }
}

class FakeAudioWorkletNode extends FakeNode {
  constructor() {
    super();
    this.port = { onmessage: null, postMessage() {} };
  }
}

let nextStream;

function makeTrack() {
  return {
    stopped: false,
    stop() { this.stopped = true; },
    addEventListener() {}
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
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  globalThis.chrome = { runtime: { getURL: path => path } };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      mediaDevices: {
        getUserMedia: async () => {
          if (nextStream instanceof Error) throw nextStream;
          return nextStream || (nextStream = makeStream());
        }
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
  const inputStream = engine.stream;
  const outputStream = engine.destNode.stream;
  const context = engine.ctx;

  await engine.stop();

  assert.equal(engine.running, false);
  assert.equal(engine.ctx, null);
  assert.equal(context.state, 'closed');
  assert.equal(inputStream.tracks[0].stopped, true);
  assert.equal(outputStream.tracks[0].stopped, true);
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

  await assert.rejects(engine.start(), /Permission denied/);
  assert.equal(engine.running, false);
  assert.equal(engine.ctx, null);
  assert.equal(FakeAudioContext.instances[0].state, 'closed');

  nextStream = makeStream();
  await engine.start();
  assert.equal(engine.running, true);
  await engine.stop();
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
  const samples = new Float32Array(packet.data.buffer);
  assert.equal(samples.length, 2048);
  assert.ok(Math.abs(samples[0] - 0.25) < 0.001);
  assert.ok(Math.abs(samples[1] + 0.25) < 0.001);
  assert.ok(Math.abs(samples[1022] - 0.25) < 0.001);
  assert.ok(Math.abs(samples[1023] + 0.25) < 0.001);
});
