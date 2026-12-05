import test from 'node:test';
import assert from 'node:assert/strict';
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
