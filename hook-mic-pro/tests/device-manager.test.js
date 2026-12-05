import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DeviceManager,
  detectVbAudioCableEndpoints,
  getPreferredOutputDevice
} from '../audio/device-manager.js';

function setNavigator(value) {
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value
  });
}

test('device enumeration does not request microphone permission', async () => {
  let captureRequests = 0;
  setNavigator({
    mediaDevices: {
      getUserMedia: async () => {
        captureRequests++;
        throw new Error('unexpected capture prompt');
      },
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'mic-1', label: '', groupId: 'group-1' },
        { kind: 'audiooutput', deviceId: 'speaker-1', label: 'Speakers', groupId: 'group-2' }
      ]
    }
  });
  const manager = new DeviceManager();

  const devices = await manager.enumerate();

  assert.equal(captureRequests, 0);
  assert.equal(devices.inputs[0].id, 'mic-1');
  assert.match(devices.inputs[0].label, /permission may be required/);
  assert.equal(devices.outputs[0].label, 'Speakers');
  assert.equal(devices.outputs.some(device => device.id === 'default'), true);
});

test('enumeration uses the live microphone track label when Chromium hides device labels', async () => {
  setNavigator({
    mediaDevices: {
      enumerateDevices: async () => []
    }
  });
  const manager = new DeviceManager();
  manager.setActiveStream({
    getAudioTracks: () => [{
      label: 'Internal Microphone (Cirrus Logic CS4208)',
      readyState: 'live',
      getSettings: () => ({ deviceId: 'live-mic', groupId: 'input-group' })
    }]
  });

  const devices = await manager.enumerate();

  assert.equal(devices.inputs.length, 1);
  assert.equal(devices.inputs[0].id, 'live-mic');
  assert.equal(devices.inputs[0].label, 'Internal Microphone (Cirrus Logic CS4208)');
  assert.equal(devices.inputs[0].labelAvailable, true);
  manager.dispose();
});

test('active capture metadata is not retained after stream removal', async () => {
  setNavigator({
    mediaDevices: {
      enumerateDevices: async () => [
        { kind: 'audioinput', deviceId: 'mic-1', label: '', groupId: '' }
      ]
    }
  });
  const manager = new DeviceManager();
  manager.setActiveStream({
    getAudioTracks: () => [{
      label: 'Private microphone name',
      readyState: 'live',
      getSettings: () => ({ deviceId: 'mic-1' })
    }]
  });
  assert.equal((await manager.enumerate()).inputs[0].label, 'Private microphone name');

  manager.setActiveStream(null);

  const devices = await manager.enumerate();
  assert.match(devices.inputs[0].label, /permission may be required/);
  assert.equal(devices.inputs[0].labelAvailable, false);
  manager.dispose();
});

test('output preference preserves a saved device and otherwise detects VB-CABLE', () => {
  const outputs = [
    { id: 'speaker-1', label: 'Speakers' },
    { id: 'cable-1', label: 'CABLE Input (VB-Audio Virtual Cable)' },
    { id: 'default', label: 'System default output' }
  ];

  assert.equal(getPreferredOutputDevice(outputs, 'speaker-1'), 'speaker-1');
  assert.equal(getPreferredOutputDevice(outputs, null), 'cable-1');
  assert.equal(getPreferredOutputDevice([{ id: 'default', label: 'System default output' }], null), '');
  assert.equal(
    getPreferredOutputDevice([{ id: 'default', label: 'System default output' }], 'saved-device'),
    'saved-device'
  );
});

test('VB-CABLE detection distinguishes playback and recording endpoints and hidden labels', () => {
  const endpoints = detectVbAudioCableEndpoints({
    inputs: [
      { id: 'mic', label: 'Microphone', labelAvailable: true },
      { id: 'cable-output', label: 'CABLE Output (VB-Audio Virtual Cable)', labelAvailable: true }
    ],
    outputs: [
      { id: 'speaker', label: 'Speakers', labelAvailable: true },
      { id: 'cable-input', label: 'CABLE Input (VB-Audio Virtual Cable)', labelAvailable: true }
    ]
  });
  assert.equal(endpoints.playback.status, 'detected');
  assert.equal(endpoints.playback.device.id, 'cable-input');
  assert.equal(endpoints.recording.status, 'detected');
  assert.equal(endpoints.recording.device.id, 'cable-output');

  const hidden = detectVbAudioCableEndpoints({
    inputs: [{ id: 'mic', label: 'Microphone (permission may be required)', labelAvailable: false }],
    outputs: [{ id: 'default', label: 'System default', labelAvailable: true }]
  });
  assert.equal(hidden.recording.status, 'unknown');
  assert.equal(hidden.playback.status, 'not-detected');
});

test('device watcher refreshes from actual devicechange events and can be disposed', async () => {
  const listeners = new Map();
  let currentDevices = [{ kind: 'audioinput', deviceId: 'mic-1', label: 'Mic 1' }];
  const mediaDevices = {
    enumerateDevices: async () => currentDevices,
    addEventListener: (event, callback) => listeners.set(event, callback),
    removeEventListener: (event, callback) => {
      if (listeners.get(event) === callback) listeners.delete(event);
    }
  };
  setNavigator({ mediaDevices });
  const manager = new DeviceManager();
  let changed;
  manager.on('deviceChanged', devices => { changed = devices; });

  manager.startWatching();
  currentDevices = [{ kind: 'audioinput', deviceId: 'mic-2', label: 'Mic 2' }];
  await listeners.get('devicechange')();

  assert.equal(changed.inputs[0].id, 'mic-2');
  manager.dispose();
  assert.equal(listeners.has('devicechange'), false);
});

test('devicechange refreshes labels from the active capture stream', async () => {
  const listeners = new Map();
  const mediaDevices = {
    enumerateDevices: async () => [
      { kind: 'audioinput', deviceId: 'mic-1', label: '', groupId: '' }
    ],
    addEventListener: (event, callback) => listeners.set(event, callback),
    removeEventListener: (event, callback) => listeners.delete(event)
  };
  setNavigator({ mediaDevices });
  const manager = new DeviceManager();
  manager.setActiveStream({
    getAudioTracks: () => [{
      label: 'Internal Microphone (Cirrus Logic CS4208)',
      readyState: 'live',
      getSettings: () => ({ deviceId: 'mic-1' })
    }]
  });
  let changed;
  manager.on('deviceChanged', devices => { changed = devices; });

  manager.startWatching();
  await listeners.get('devicechange')();

  assert.equal(changed.inputs[0].id, 'mic-1');
  assert.equal(changed.inputs[0].label, 'Internal Microphone (Cirrus Logic CS4208)');
  manager.dispose();
});

test('microphone permission query reports unsupported APIs instead of granting access', async () => {
  setNavigator({ mediaDevices: {} });
  const manager = new DeviceManager();
  assert.equal(await manager.getMicrophonePermission(), 'unknown');

  setNavigator({
    permissions: {
      query: async () => ({ state: 'denied' })
    },
    mediaDevices: {}
  });
  assert.equal(await manager.getMicrophonePermission(), 'denied');
});

test('device test measures the capture stream and cleans its silent-output graph', async () => {
  const tracks = [{
    stopped: false,
    stop() { this.stopped = true; },
    getSettings: () => ({ channelCount: 2 })
  }];
  const stream = {
    getTracks: () => tracks,
    getAudioTracks: () => tracks
  };
  let context;
  const nodes = [];
  class TestNode {
    constructor() { this.connections = []; }
    connect(node) { this.connections.push(node); }
    disconnect() {}
  }
  class TestAudioContext {
    constructor() {
      this.state = 'running';
      this.sampleRate = 48000;
      this.destination = new TestNode();
      context = this;
    }
    createMediaStreamSource() { const node = new TestNode(); nodes.push(node); return node; }
    createAnalyser() {
      const node = new TestNode();
      node.fftSize = 0;
      node.getFloatTimeDomainData = samples => samples.fill(0.25);
      nodes.push(node);
      return node;
    }
    createGain() {
      const node = new TestNode();
      node.gain = { value: 1 };
      nodes.push(node);
      return node;
    }
    async close() { this.state = 'closed'; }
  }
  setNavigator({ mediaDevices: { getUserMedia: async () => stream } });
  globalThis.AudioContext = TestAudioContext;

  const result = await new DeviceManager().testDevice('mic-1', 250);

  assert.equal(result.ok, true);
  assert.ok(Math.abs(result.rms - 0.25) < 0.001);
  assert.equal(result.channels, 2);
  assert.equal(nodes[2].gain.value, 0);
  assert.equal(tracks[0].stopped, true);
  assert.equal(context.state, 'closed');
});
