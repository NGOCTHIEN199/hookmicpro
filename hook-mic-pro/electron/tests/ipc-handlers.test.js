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
  const calls = {
    start: 0,
    stop: 0,
    openExternal: [],
    permissionStatus: 0,
    startupSet: []
  };
  const app = {
    isPackaged: true,
    loginItemSettings: { openAtLogin: false },
    getLoginItemSettings() { return { ...this.loginItemSettings }; },
    setLoginItemSettings(settings) {
      calls.startupSet.push(settings.openAtLogin);
      this.loginItemSettings = { openAtLogin: settings.openAtLogin };
    }
  };
  const shell = {
    openExternal: async url => calls.openExternal.push(url)
  };
  const panelHotkeyCalls = [];
  const panelHotkeyManager = {
    setAccelerators(accelerators) {
      panelHotkeyCalls.push(accelerators);
      return accelerators;
    }
  };
  manager.start = async () => {
    calls.start++;
    return {
      status: 'running',
      detail: 'Host ready',
      pairingToken: 'A'.repeat(43),
      port: 43210
    };
  };
  manager.stop = async () => {
    calls.stop++;
    return { status: 'stopped', detail: 'Host stopped', running: false };
  };
  manager.getStatus = () => ({ status: 'stopped', detail: 'Host stopped', running: false });
  const microphonePermissionManager = {
    getStatus() {
      calls.permissionStatus++;
      return 'prompt';
    }
  };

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
    app,
    shell,
    getWindow: () => window,
    nativeHostManager: manager,
    microphonePermissionManager,
    panelHotkeyManager,
    panelPath
  });
  const event = { sender: webContents, senderFrame: { url: panelUrl } };
  return {
    handlers,
    app,
    manager,
    calls,
    panelHotkeyCalls,
    sent,
    window,
    event,
    panelUrl,
    removeHandlers
  };
}

test('IPC exposes only validated host and window actions to the trusted panel', async t => {
  const harness = createHarness();
  t.after(harness.removeHandlers);
  const start = await harness.handlers.get(CHANNELS.hostStart)(harness.event);
  assert.equal(start.status, 'running');
  assert.equal(start.pairingToken, 'A'.repeat(43));
  assert.equal(start.port, 43210);
  assert.equal(harness.calls.start, 1);
  assert.equal(
    harness.handlers.get(CHANNELS.microphonePermissionStatus)(harness.event),
    'prompt'
  );
  assert.equal(harness.calls.permissionStatus, 1);
  await harness.handlers.get(CHANNELS.hostStop)(harness.event);
  assert.equal(harness.calls.stop, 1);
  assert.equal(
    await harness.handlers.get(CHANNELS.windowOpenMicrophoneSettings)(harness.event),
    true
  );
  assert.deepEqual(harness.calls.openExternal, ['ms-settings:privacy-microphone']);
  assert.equal(
    await harness.handlers.get(CHANNELS.windowOpenSoundSettings)(harness.event),
    true
  );
  assert.equal(
    await harness.handlers.get(CHANNELS.windowOpenVbAudioWebsite)(harness.event),
    true
  );
  assert.deepEqual(harness.calls.openExternal, [
    'ms-settings:privacy-microphone',
    'ms-settings:sound',
    'https://vb-audio.com/Cable/'
  ]);
  assert.deepEqual(
    harness.handlers.get(CHANNELS.windowGetStartup)(harness.event),
    { supported: true, enabled: false }
  );
  assert.deepEqual(
    harness.handlers.get(CHANNELS.windowSetStartup)(harness.event, true),
    { supported: true, enabled: true }
  );
  assert.deepEqual(harness.calls.startupSet, [true]);
  assert.equal(await harness.handlers.get(CHANNELS.windowMinimize)(harness.event), true);
  assert.equal(await harness.handlers.get(CHANNELS.windowClose)(harness.event), true);
  assert.equal(harness.window.minimizeCalls, 1);
  assert.equal(harness.window.closeCalls, 1);
  assert.deepEqual(
    await harness.handlers.get(CHANNELS.windowPanelHotkeys)(harness.event, ['Ctrl+Alt+P']),
    ['Ctrl+Alt+P']
  );
  assert.deepEqual(harness.panelHotkeyCalls, [['Ctrl+Alt+P']]);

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
  assert.throws(
    () => harness.handlers.get(CHANNELS.windowPanelHotkeys)({
      sender: harness.event.sender,
      senderFrame: { url: 'https://untrusted.example/' }
    }, ['Ctrl+Alt+P']),
    /untrusted renderer/
  );
  await assert.rejects(start(harness.event, 'unexpected'), /does not accept arguments/);
  assert.throws(
    () => harness.handlers.get(CHANNELS.microphonePermissionStatus)({
      sender: harness.event.sender,
      senderFrame: { url: 'https://untrusted.example/' }
    }),
    /untrusted renderer/
  );
  await assert.rejects(
    harness.handlers.get(CHANNELS.windowOpenMicrophoneSettings)(harness.event, 'https://untrusted.example'),
    /does not accept arguments/
  );
  await assert.rejects(
    harness.handlers.get(CHANNELS.windowOpenSoundSettings)(harness.event, 'https://untrusted.example'),
    /does not accept arguments/
  );
  assert.throws(
    () => harness.handlers.get(CHANNELS.windowSetStartup)(harness.event, 'yes'),
    /must be a boolean/
  );
  await assert.rejects(
    harness.handlers.get(CHANNELS.windowOpenMicrophoneSettings)({
      sender: harness.event.sender,
      senderFrame: { url: 'https://untrusted.example/' }
    }),
    /untrusted renderer/
  );
  assert.throws(
    () => harness.handlers.get(CHANNELS.windowPanelHotkeys)(harness.event, ['P']),
    /Unsupported panel hotkey/
  );
  assert.equal(harness.calls.start, 0);
  assert.deepEqual(harness.calls.openExternal, []);
  assert.deepEqual(harness.calls.startupSet, []);
  assert.deepEqual(harness.panelHotkeyCalls, []);
});

test('IPC rejects malformed Native Host tokens before exposing them', async t => {
  const harness = createHarness();
  t.after(harness.removeHandlers);
  harness.manager.start = async () => ({
    status: 'running',
    detail: 'Host ready',
    pairingToken: 'not-a-token',
    port: 43210
  });
  await assert.rejects(
    harness.handlers.get(CHANNELS.hostStart)(harness.event),
    /valid authenticated pairing token/
  );
});

test('IPC rejects a Native Host result without a valid listening port', async t => {
  const harness = createHarness();
  t.after(harness.removeHandlers);
  harness.manager.start = async () => ({
    status: 'running',
    detail: 'Host ready',
    pairingToken: 'A'.repeat(43),
    port: 0
  });
  await assert.rejects(
    harness.handlers.get(CHANNELS.hostStart)(harness.event),
    /valid authenticated pairing token/
  );
});
