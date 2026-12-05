import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { AudioEngine } from '../audio/audio-engine.js';
import { DeviceManager } from '../audio/device-manager.js';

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
    this.port = {
      onmessage: null,
      messages: [],
      postMessage(message) { this.messages.push(message); }
    };
    this.listeners = {};
  }
  addEventListener(event, callback) {
    (this.listeners[event] ||= []).push(callback);
  }
  dispatch(event) {
    (this.listeners[event] || []).forEach(callback => callback());
  }
}

class FakeAudioElement {
  constructor() {
    this.srcObject = null;
    this.sinkId = 'default';
    this.playCalls = 0;
    this.paused = true;
    this.setSinkIdError = null;
  }
  async setSinkId(deviceId) {
    if (this.setSinkIdError) throw this.setSinkIdError;
    this.sinkId = deviceId;
  }
  async play() {
    this.playCalls++;
    this.paused = false;
  }
  pause() { this.paused = true; }
  remove() { this.removed = true; }
}

let nextStream;
let getUserMediaImpl;
let availableDevices;
let audioElements;

function makeTrack() {
  const listeners = {};
  return {
    stopped: false,
    stop() { this.stopped = true; },
    id: 'track-id-1',
    label: 'Test microphone',
    readyState: 'live',
    enabled: true,
    muted: false,
    getSettings: () => ({ deviceId: 'mic-1', sampleRate: 48000, channelCount: 2 }),
    getConstraints: () => ({ deviceId: { ideal: 'mic-1' }, channelCount: { ideal: 2 } }),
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
    active: true,
    tracks,
    getTracks: () => tracks,
    getAudioTracks: () => tracks
  };
}

test.beforeEach(() => {
  FakeAudioContext.instances = [];
  audioElements = [];
  nextStream = undefined;
  getUserMediaImpl = async () => {
    if (nextStream instanceof Error) throw nextStream;
    return nextStream || (nextStream = makeStream());
  };
  availableDevices = [{ kind: 'audioinput', deviceId: 'mic-1' }];
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  globalThis.Audio = class extends FakeAudioElement {
    constructor() {
      super();
      audioElements.push(this);
    }
  };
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
  assert.equal(engine.getDiagnostics().permission, 'granted');
  assert.equal(engine.getDiagnostics().captureStatus, 'resolved');
  assert.equal(engine.getDiagnostics().inputStream.active, true);
  assert.equal(engine.getDiagnostics().inputStream.audioTrackCount, 1);
  assert.equal(engine.getDiagnostics().inputStream.liveAudioTrackCount, 1);
  assert.equal(engine.getDiagnostics().inputStream.track.id, 'track-id-1');
  assert.equal(engine.getDiagnostics().inputStream.track.label, 'Test microphone');
  assert.deepEqual(engine.getDiagnostics().inputStream.track.settings, {
    deviceId: 'mic-1',
    sampleRate: 48000,
    channelCount: 2
  });
  assert.deepEqual(engine.getDiagnostics().inputStream.track.constraints, {
    deviceId: { ideal: 'mic-1' },
    channelCount: { ideal: 2 }
  });
  assert.equal(output, engine.getOutputStream());
  assert.equal(engine.graphConnected, true);
  assert.deepEqual(engine.getDiagnostics().graph, {
    connectedByEngine: true,
    inputSource: true,
    inputAnalyser: true,
    worklet: true,
    outputAnalyser: true,
    processedStream: true,
    outputRouter: false
  });
  assert.equal(engine.getDiagnostics().output.status, 'unselected');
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
  assert.equal(engine.graphConnected, false);
  assert.equal(context.state, 'closed');
  assert.equal(inputStream.tracks[0].stopped, true);
  assert.equal(outputStream.tracks[0].stopped, true);
  assert.equal(rawInputStream.tracks[0].stopped, true);
});

test('processed stream is routed to the selected playback sink and released on stop', async () => {
  const engine = new AudioEngine();
  engine.setAvailableOutputDevices([{ id: 'cable-input', label: 'CABLE Input (VB-Audio Virtual Cable)' }]);
  await engine.setOutputDevice('cable-input');
  await engine.start();

  const outputElement = engine.outputElement;
  assert.equal(engine.outputStatus, 'connected');
  assert.equal(outputElement.sinkId, 'cable-input');
  assert.equal(outputElement.srcObject, engine.getOutputStream());
  assert.equal(outputElement.playCalls, 1);
  assert.equal(engine.getDiagnostics().graph.outputRouter, true);
  assert.equal(engine.getDiagnostics().output.deviceLabel,
    'CABLE Input (VB-Audio Virtual Cable)');
  assert.equal(engine.getDiagnostics().output.playback.paused, false);
  assert.equal(engine.getDiagnostics().output.playback.hasProcessedStream, true);

  await engine.stop();
  assert.equal(outputElement.srcObject, null);
  assert.equal(outputElement.removed, true);
  assert.equal(engine.outputStatus, 'stopped');
});

test('output device removal disconnects only the sink and reconnects when it returns', async () => {
  const engine = new AudioEngine();
  engine.setAvailableOutputDevices([{ id: 'cable-input', label: 'CABLE Input' }]);
  await engine.setOutputDevice('cable-input');
  await engine.start();
  const outputElement = engine.outputElement;

  assert.equal(engine.setAvailableOutputDevices([]), false);
  assert.equal(engine.outputStatus, 'unavailable');
  assert.equal(outputElement.srcObject, null);
  assert.equal(engine.running, true);

  await engine.setAvailableOutputDevices([{ id: 'cable-input', label: 'CABLE Input' }]);
  assert.equal(engine.outputStatus, 'connected');
  assert.equal(outputElement.srcObject, engine.getOutputStream());
  assert.equal(outputElement.playCalls, 2);
  await engine.stop();
});

test('a saved output that is absent remains unavailable without stopping capture', async () => {
  const engine = new AudioEngine();
  engine.setAvailableOutputDevices([{ id: 'default', label: 'System default' }]);
  await engine.start();

  assert.equal(await engine.setOutputDevice('cable-missing'), false);
  assert.equal(engine.outputStatus, 'unavailable');
  assert.equal(engine.getDiagnostics().output.available, false);
  assert.equal(engine.running, true);
  await engine.stop();
});

test('output sink errors are reported without stopping capture and can recover', async () => {
  const engine = new AudioEngine();
  engine.setAvailableOutputDevices([
    { id: 'default', label: 'System default' },
    { id: 'cable-input', label: 'CABLE Input' }
  ]);
  await engine.setOutputDevice('default');
  await engine.start();
  const outputError = new Error('device sink rejected');
  engine.outputElement.setSinkIdError = outputError;
  const errors = [];
  engine.on('outputError', error => errors.push(error));

  assert.equal(await engine.setOutputDevice('cable-input'), false);
  assert.equal(engine.running, true);
  assert.equal(engine.outputStatus, 'error');
  assert.equal(engine.outputElement.srcObject, null);
  assert.equal(errors[0], outputError);

  engine.outputElement.setSinkIdError = null;
  assert.equal(await engine.setOutputDevice('default'), true);
  assert.equal(engine.outputStatus, 'connected');
  assert.equal(engine.outputElement.srcObject, engine.getOutputStream());
  await engine.stop();
});

test('monitoring volume is independent and suppresses duplicate default-device playback', async () => {
  const engine = new AudioEngine();
  engine.setAvailableOutputDevices([
    { id: 'default', label: 'System default' },
    { id: 'cable-input', label: 'CABLE Input' }
  ]);
  await engine.setOutputDevice('default');
  await engine.start();
  engine.setMonitorVolume(0.35);
  engine.setMonitor(true);
  assert.equal(engine.monitorGain.gain.value, 0);
  assert.match(engine.monitorStatus, /duplicate/);

  engine.setAvailableOutputDevices([
    { id: 'default', label: 'System default' },
    { id: 'cable-input', label: 'CABLE Input' }
  ]);
  await engine.setOutputDevice('cable-input');
  assert.equal(engine.monitorGain.gain.value, 0.35);
  assert.equal(engine.monitorStatus, 'active');
  await engine.stop();
});

test('diagnostics distinguishes configured Engine values from AudioWorklet acknowledgements', async () => {
  const engine = new AudioEngine();
  engine.set('gain', 1.75);
  await engine.start();

  const beforeAck = engine.getDiagnostics();
  assert.equal(beforeAck.processingSettings.gain, 1.75);
  assert.equal(beforeAck.workletSettings, null);
  assert.equal(engine.requestWorkletDiagnostics(), true);
  assert.deepEqual(engine.workletNode.port.messages.at(-1), { type: 'getDiagnostics' });

  const reportedSettings = {
    gain: 1.75,
    muted: false,
    noiseGateThreshold: 0.015,
    effectType: 'none',
    wetDry: 1
  };
  engine.workletNode.port.onmessage({ data: {
    type: 'dspDiagnostics',
    settings: reportedSettings
  } });
  assert.deepEqual(engine.getDiagnostics().workletSettings, reportedSettings);
  await engine.stop();
  assert.equal(engine.requestWorkletDiagnostics(), false);
});

test('diagnostic meter state and listeners update for every AudioWorklet meter window', async () => {
  const engine = new AudioEngine();
  await engine.start();

  const received = [];
  engine.on('meters', meter => received.push(meter));
  const firstMeter = {
    type: 'meters',
    inPeakL: 0.01,
    afterGainPeakL: 0.01,
    outPeakL: 0.005
  };
  const latestMeter = {
    type: 'meters',
    inPeakL: 0.02,
    afterGainPeakL: 0.04,
    outPeakL: 0.03
  };

  engine.workletNode.port.onmessage({ data: { type: 'meters', ...firstMeter } });
  engine.workletNode.port.onmessage({ data: { type: 'meters', ...latestMeter } });

  assert.equal(received.length, 2);
  assert.deepEqual(received, [firstMeter, latestMeter]);
  assert.deepEqual(engine.getDiagnostics().meters, latestMeter);
  await engine.stop();
});

test('Diagnostics markup provides live DSP stage meters and Engine/Worklet setting fields', () => {
  const panelHtml = readFileSync(new URL('../panel/index.html', import.meta.url), 'utf8');
  const panelApp = readFileSync(new URL('../panel/app.js', import.meta.url), 'utf8');
  const diagnosticFields = [
    'diagMute',
    'diagGain',
    'diagGate',
    'diagAfterGain',
    'diagAfterGate',
    'diagPreLimiter',
    'diagOutputPeak',
    'diagOutputRms'
  ];

  for (const id of diagnosticFields) {
    assert.match(panelHtml, new RegExp(`id="${id}"`), `${id} must exist in the Panel`);
    assert.match(
      panelApp,
      new RegExp(`getElementById\\('${id}'\\)`),
      `${id} must be updated by Diagnostics`
    );
  }

  const outputFields = [
    'audioOutputSelect',
    'refreshOutputDevices',
    'audioOutputStatus',
    'audioOutputMeter',
    'diagOutputDevice',
    'diagOutputAvailability',
    'diagOutputConnection',
    'diagOutputFormat',
    'diagOutputError',
    'diagMonitor'
  ];
  for (const id of outputFields) {
    assert.match(panelHtml, new RegExp(`id="${id}"`), `${id} must exist in the Panel`);
  }
  assert.match(panelApp, /saveSettings\(\{ outputDeviceId: deviceId \}\)/);
  assert.match(panelApp, /engine\.setOutputDevice\(deviceId\)/);
  assert.match(panelApp, /setMonitorVolume\(volume\)/);
  assert.match(panelHtml, /id="chooseAudioOutput"/);
  assert.match(panelApp, /selectAudioOutput\(\)/);
  assert.match(panelHtml, /id="diagNativeHostDetail"/);
  assert.match(panelApp, /savedOutputDeviceId !== 'default'/);
  assert.match(panelApp, /s\.outputDeviceId !== 'default'/);

  for (const id of ['diagCaptureStatus', 'diagDeviceRefresh', 'diagCaptureTrace']) {
    assert.match(panelHtml, new RegExp(`id="${id}"`), `${id} must exist in the Panel`);
    assert.match(
      panelApp,
      new RegExp(`getElementById\\('${id}'\\)`),
      `${id} must be updated by Diagnostics`
    );
  }
  const startRequest = panelApp.indexOf('await engine.start(devId ||');
  const postCaptureRefresh = panelApp.indexOf('await refreshDevices()', startRequest);
  assert.ok(startRequest >= 0 && postCaptureRefresh > startRequest);
  assert.match(panelApp, /errorName: error\?\.name \|\| 'Error'/);
});

test('engine does not route processed audio to system default until explicitly selected', async () => {
  const engine = new AudioEngine();
  engine.setAvailableOutputDevices([
    { id: 'default', label: 'System default output' },
    { id: 'speaker-1', label: 'Speakers' }
  ]);
  await engine.start();

  assert.equal(engine.outputStatus, 'unselected');
  assert.equal(engine.outputElement, null);
  assert.equal(engine.getDiagnostics().graph.outputRouter, false);

  assert.equal(await engine.setOutputDevice('default'), true);
  assert.equal(engine.outputStatus, 'connected');
  assert.equal(engine.outputElement.srcObject, engine.getOutputStream());
  await engine.stop();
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
  const permissionStates = [];
  let captureRequests = 0;
  const originalGetUserMedia = getUserMediaImpl;
  getUserMediaImpl = (...args) => {
    captureRequests++;
    return originalGetUserMedia(...args);
  };
  engine.on('diagnostics', diagnostics => permissionStates.push(diagnostics.permission));
  nextStream = new Error('Permission denied');
  nextStream.name = 'NotAllowedError';

  await assert.rejects(engine.start(), /Permission denied/);
  assert.ok(permissionStates.includes('requesting'));
  assert.ok(permissionStates.includes('denied'));
  assert.equal(engine.running, false);
  assert.equal(engine.ctx, null);
  assert.equal(engine.permissionStatus, 'denied');
  assert.equal(engine.captureStatus, 'denied');
  assert.equal(FakeAudioContext.instances[0].state, 'closed');
  const devices = await new DeviceManager().enumerate();
  assert.equal(captureRequests, 1);
  assert.match(devices.inputs[0].label, /permission may be required/);

  nextStream = makeStream();
  await engine.start();
  assert.equal(engine.running, true);
  assert.equal(captureRequests, 2);
  await engine.stop();
});

test('capture cannot report a running engine when getUserMedia returns no live input track', async () => {
  const engine = new AudioEngine();
  const stream = makeStream();
  stream.active = false;
  stream.tracks[0].readyState = 'ended';
  nextStream = stream;

  await assert.rejects(engine.start(), /without a live microphone track/);
  assert.equal(engine.running, false);
  assert.equal(engine.captureStatus, 'failed');
  assert.equal(engine.ctx, null);
  assert.equal(stream.tracks[0].stopped, true);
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
  assert.equal(audioElements.length, 0);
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

test('worklet stage meters locate attenuation across gain, gate, and post-DSP output', () => {
  const messages = [];
  const processor = createWorkletProcessor(messages);
  processor._ngThreshold = 0.015;
  processor._gain = 2;
  processor._compThresh = 10;

  const left = new Float32Array(128).fill(0.1);
  const right = new Float32Array(128).fill(-0.2);
  processBlock(processor, left, right);
  processBlock(processor, left, right);

  const meter = messages.find(message => message.data.type === 'meters').data;
  assert.ok(Math.abs(meter.inPeakL - 0.1) < 1e-6);
  assert.ok(Math.abs(meter.afterGainPeakL - 0.2) < 1e-6);
  assert.ok(meter.afterGatePeakL > 0);
  assert.ok(meter.preLimiterPeakL > 0);
  assert.ok(meter.outPeakL > 0);
  assert.ok(Math.abs(meter.outPeakR - meter.preLimiterPeakR) < 1e-6);
});

test('worklet stage meters identify mute and closed-gate zero output', () => {
  const mutedMessages = [];
  const mutedProcessor = createWorkletProcessor(mutedMessages);
  mutedProcessor._muted = true;
  const left = new Float32Array(128).fill(0.25);
  const right = new Float32Array(128).fill(-0.25);
  processBlock(mutedProcessor, left, right);
  processBlock(mutedProcessor, left, right);

  const mutedMeter = mutedMessages.find(message => message.data.type === 'meters').data;
  assert.ok(mutedMeter.inPeakL > 0);
  assert.equal(mutedMeter.afterGainPeakL, 0);
  assert.equal(mutedMeter.afterGatePeakL, 0);
  assert.equal(mutedMeter.outPeakL, 0);

  const gatedMessages = [];
  const gatedProcessor = createWorkletProcessor(gatedMessages);
  gatedProcessor._ngThreshold = 0.1;
  const quietLeft = new Float32Array(128).fill(0.05);
  const quietRight = new Float32Array(128).fill(-0.05);
  processBlock(gatedProcessor, quietLeft, quietRight);
  processBlock(gatedProcessor, quietLeft, quietRight);

  const gatedMeter = gatedMessages.find(message => message.data.type === 'meters').data;
  assert.ok(gatedMeter.inPeakL > 0);
  assert.ok(gatedMeter.afterGainPeakL > 0);
  assert.equal(gatedMeter.afterGatePeakL, 0);
  assert.equal(gatedMeter.outPeakL, 0);
});

test('worklet diagnostic acknowledgement reports applied gain, mute, gate, and effects', () => {
  const messages = [];
  const processor = createWorkletProcessor(messages);
  processor._onMsg({ type: 'setGain', v: 1.5 });
  processor._onMsg({ type: 'setMuted', v: true });
  processor._onMsg({ type: 'setNoiseGate', v: 0.03 });
  processor._onMsg({ type: 'setEffect', v: 'reverb' });
  processor._onMsg({ type: 'setWetDry', v: 0.6 });
  processor._onMsg({ type: 'setDistAmount', v: 0.7 });
  processor._onMsg({ type: 'getDiagnostics' });

  const report = messages.find(message => message.data.type === 'dspDiagnostics').data.settings;
  assert.equal(report.gain, 1.5);
  assert.equal(report.muted, true);
  assert.equal(report.noiseGateThreshold, 0.03);
  assert.equal(report.effectType, 'reverb');
  assert.equal(report.wetDry, 0.6);
  assert.equal(report.distortion.amount, 0.7);
  assert.equal(report.eqBands.length, 10);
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
