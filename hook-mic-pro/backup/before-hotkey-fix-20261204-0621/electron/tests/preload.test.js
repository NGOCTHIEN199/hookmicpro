'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { runInNewContext } = require('node:vm');

const SOURCE = readFileSync(path.join(__dirname, '../preload.js'), 'utf8');

function loadPreload(responses = {}) {
  const exposed = {};
  const calls = [];
  const listeners = new Map();
  const ipcRenderer = {
    invoke: async (channel, ...args) => {
      calls.push({ channel, args });
      if (responses[channel] instanceof Error) throw responses[channel];
      return responses[channel] ?? { status: 'stopped', detail: 'Stopped', running: false };
    },
    on: (channel, listener) => listeners.set(channel, listener),
    removeListener: (channel, listener) => {
      if (listeners.get(channel) === listener) listeners.delete(channel);
    }
  };
  const electron = {
    contextBridge: { exposeInMainWorld: (name, value) => { exposed[name] = value; } },
    ipcRenderer
  };
  runInNewContext(SOURCE, {
    require: name => {
      if (name !== 'electron') throw new Error(`Unexpected preload import: ${name}`);
      return electron;
    },
    module: { exports: {} },
    exports: {},
    console: { error() {}, info() {} },
    Object,
    Set,
    Error,
    TypeError
  });
  return { api: exposed.hookMicDesktop, calls, listeners };
}

test('preload exposes only allowlisted methods and validates host responses', async () => {
  const token = 'B'.repeat(43);
  const { api, calls } = loadPreload({
    'hookmic:native-host:start': {
      status: 'running',
      detail: 'Host ready',
      running: true,
      pairingToken: token
    },
    'hookmic:native-host:stop': {
      status: 'stopped',
      detail: 'Host stopped',
      running: false
    }
  });

  assert.deepEqual(Object.keys(api).sort(), ['nativeHost', 'window']);
  assert.deepEqual(Object.keys(api.nativeHost).sort(), ['onStatus', 'start', 'status', 'stop']);
  assert.equal((await api.nativeHost.start()).pairingToken, token);
  assert.equal((await api.nativeHost.stop()).status, 'stopped');
  await api.window.minimize();
  assert.deepEqual(calls.map(call => call.channel), [
    'hookmic:native-host:start',
    'hookmic:native-host:stop',
    'hookmic:window:minimize'
  ]);
});

test('preload rejects bad tokens and offers removable, validated status listeners', async () => {
  const { api, listeners, calls } = loadPreload({
    'hookmic:native-host:start': {
      status: 'running',
      detail: 'Host ready',
      pairingToken: 'invalid'
    }
  });
  await assert.rejects(api.nativeHost.start(), /valid pairing token/);
  assert.throws(() => api.nativeHost.onStatus('not a function'), /must be a function/);

  let received;
  const unsubscribe = api.nativeHost.onStatus(status => { received = status; });
  const listener = listeners.get('hookmic:native-host:status-changed');
  listener({}, { status: 'running', detail: 'Host ready', running: true });
  assert.equal(received.status, 'running');
  unsubscribe();
  assert.equal(listeners.size, 0);
  assert.equal(calls.length, 1);
});
