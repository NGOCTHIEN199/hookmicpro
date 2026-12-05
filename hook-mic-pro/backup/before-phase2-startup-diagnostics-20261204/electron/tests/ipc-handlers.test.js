'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { EventEmitter } = require('node:events');
const { CHANNELS, registerIpcHandlers } = require('../ipc-handlers');

function createHarness() {
  const handlers = new Map();
  const sent = [];
  const manager = new EventEmitter();
  const calls = { start: 0, stop: 0 };
  manager.start = async () => {
    calls.start++;
    return {
      status: 'running',
      detail: 'Host ready',
      pairingToken: 'A'.repeat(43)
    };
  };
  manager.stop = async () => {
    calls.stop++;
    return { status: 'stopped', detail: 'Host stopped', running: false };
  };
  manager.getStatus = () => ({ status: 'stopped', detail: 'Host stopped', running: false });

  const panelPath = path.join('C:\\Program Files\\HOOK MIC PRO', 'panel', 'index.html');
  const panelUrl = pathToFileURL(panelPath).href;
  const webContents = {
    send: (channel, payload) => sent.push({ channel, payload })
  };
  const window = {
    webContents,
    isDestroyed: () => false,
    minimizeCalls: 0,
    closeCalls: 0,
    minimize() { this.minimizeCalls++; },
    close() { this.closeCalls++; }
  };
  const ipcMain = {
    handle: (channel, handler) => handlers.set(channel, handler),
    removeHandler: channel => handlers.delete(channel)
  };
  const removeHandlers = registerIpcHandlers({
    ipcMain,
    getWindow: () => window,
    nativeHostManager: manager,
    panelPath
  });
  const event = { sender: webContents, senderFrame: { url: panelUrl } };
  return { handlers, manager, calls, sent, window, event, panelUrl, removeHandlers };
}

test('IPC exposes only validated host and window actions to the trusted panel', async t => {
  const harness = createHarness();
  t.after(harness.removeHandlers);
  const start = await harness.handlers.get(CHANNELS.hostStart)(harness.event);
  assert.equal(start.status, 'running');
  assert.equal(start.pairingToken, 'A'.repeat(43));
  assert.equal(harness.calls.start, 1);
  await harness.handlers.get(CHANNELS.hostStop)(harness.event);
  assert.equal(harness.calls.stop, 1);
  assert.equal(await harness.handlers.get(CHANNELS.windowMinimize)(harness.event), true);
  assert.equal(await harness.handlers.get(CHANNELS.windowClose)(harness.event), true);
  assert.equal(harness.window.minimizeCalls, 1);
  assert.equal(harness.window.closeCalls, 1);

  harness.manager.emit('status', {
    status: 'running',
    detail: 'Host ready',
    pairingToken: 'secret must not be forwarded'
  });
  assert.deepEqual(harness.sent, [{
    channel: CHANNELS.hostStatusChanged,
    payload: { status: 'running', detail: 'Host ready', running: true }
  }]);
});

test('IPC rejects renderer spoofing and unexpected payloads', async t => {
  const harness = createHarness();
  t.after(harness.removeHandlers);
  const start = harness.handlers.get(CHANNELS.hostStart);
  await assert.rejects(start({
    sender: harness.event.sender,
    senderFrame: { url: 'https://untrusted.example/' }
  }), /untrusted renderer/);
  await assert.rejects(start(harness.event, 'unexpected'), /does not accept arguments/);
  assert.equal(harness.calls.start, 0);
});

test('IPC rejects malformed Native Host tokens before exposing them', async t => {
  const harness = createHarness();
  t.after(harness.removeHandlers);
  harness.manager.start = async () => ({
    status: 'running',
    detail: 'Host ready',
    pairingToken: 'not-a-token'
  });
  await assert.rejects(
    harness.handlers.get(CHANNELS.hostStart)(harness.event),
    /valid authenticated pairing token/
  );
});
