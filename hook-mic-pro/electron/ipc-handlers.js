'use strict';

const { pathToFileURL } = require('node:url');
const { validateAccelerators } = require('./panel-hotkey-manager');

const CHANNELS = Object.freeze({
  hostStart: 'hookmic:native-host:start',
  hostStop: 'hookmic:native-host:stop',
  hostStatus: 'hookmic:native-host:status',
  hostStatusChanged: 'hookmic:native-host:status-changed',
  trayMicrophoneAction: 'hookmic:tray:microphone-action',
  microphonePermissionStatus: 'hookmic:microphone:permission-status',
  windowMinimize: 'hookmic:window:minimize',
  windowClose: 'hookmic:window:close',
  windowOpenMicrophoneSettings: 'hookmic:window:open-microphone-settings',
  windowOpenSoundSettings: 'hookmic:window:open-sound-settings',
  windowOpenVbAudioWebsite: 'hookmic:window:open-vb-audio-website',
  windowGetStartup: 'hookmic:window:get-startup',
  windowSetStartup: 'hookmic:window:set-startup',
  windowPanelHotkeys: 'hookmic:window:panel-hotkeys'
});
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HOST_STATUSES = new Set(['starting', 'running', 'stopping', 'stopped', 'error']);

function registerIpcHandlers({
  ipcMain,
  app,
  shell,
  getWindow,
  nativeHostManager,
  microphonePermissionManager,
  panelHotkeyManager,
  panelPath
} = {}) {
  if (!ipcMain || !app || !shell || typeof shell.openExternal !== 'function' ||
      typeof getWindow !== 'function' || !nativeHostManager ||
      !microphonePermissionManager ||
      !panelHotkeyManager || !panelPath) {
    throw new TypeError('IPC registration requires ipcMain, shell, getWindow, NativeHostManager, MicrophonePermissionManager, PanelHotkeyManager, and panelPath.');
  }

  const expectedPanelUrl = pathToFileURL(panelPath).href;
  const assertTrustedSender = event => {
    const window = getWindow();
    if (!window || event.sender !== window.webContents ||
        event.senderFrame?.url !== expectedPanelUrl) {
      throw new Error('Rejected IPC request from an untrusted renderer.');
    }
    return window;
  };
  const assertNoArguments = args => {
    if (args.length) throw new Error('This IPC action does not accept arguments.');
  };
  const startupSupported = process.platform === 'win32' && app.isPackaged === true &&
    typeof app.getLoginItemSettings === 'function' &&
    typeof app.setLoginItemSettings === 'function';

  ipcMain.handle(CHANNELS.hostStart, async (event, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    const result = await nativeHostManager.start();
    if (result.status !== 'running' || !TOKEN_PATTERN.test(result.pairingToken || '') ||
        !Number.isInteger(result.port) || result.port < 1 || result.port > 65535) {
      throw new Error('Native Host started without a valid authenticated pairing token and listener port.');
    }
    return {
      status: 'running',
      detail: String(result.detail || 'Native Host is running.').slice(0, 1000),
      pairingToken: result.pairingToken,
      port: result.port
    };
  });

  ipcMain.handle(CHANNELS.hostStop, async (event, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    return nativeHostManager.stop();
  });

  ipcMain.handle(CHANNELS.hostStatus, (event, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    return nativeHostManager.getStatus();
  });

  ipcMain.handle(CHANNELS.microphonePermissionStatus, (event, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    const status = microphonePermissionManager.getStatus();
    if (!['prompt', 'granted', 'denied'].includes(status)) {
      throw new Error('Microphone Permission Manager returned an invalid status.');
    }
    return status;
  });

  ipcMain.handle(CHANNELS.windowMinimize, (event, ...args) => {
    const window = assertTrustedSender(event);
    assertNoArguments(args);
    window.minimize();
    return true;
  });

  ipcMain.handle(CHANNELS.windowClose, (event, ...args) => {
    const window = assertTrustedSender(event);
    assertNoArguments(args);
    window.close();
    return true;
  });

  ipcMain.handle(CHANNELS.windowOpenMicrophoneSettings, async (event, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    await shell.openExternal('ms-settings:privacy-microphone');
    return true;
  });

  ipcMain.handle(CHANNELS.windowOpenSoundSettings, async (event, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    await shell.openExternal('ms-settings:sound');
    return true;
  });

  ipcMain.handle(CHANNELS.windowOpenVbAudioWebsite, async (event, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    await shell.openExternal('https://vb-audio.com/Cable/');
    return true;
  });

  ipcMain.handle(CHANNELS.windowGetStartup, (event, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    if (!startupSupported) return { supported: false, enabled: false };
    return {
      supported: true,
      enabled: app.getLoginItemSettings().openAtLogin === true
    };
  });

  ipcMain.handle(CHANNELS.windowSetStartup, (event, enabled, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    if (typeof enabled !== 'boolean') {
      throw new TypeError('Windows startup preference must be a boolean.');
    }
    if (!startupSupported) {
      throw new Error('Start with Windows is available only in the packaged Windows app.');
    }
    app.setLoginItemSettings({ openAtLogin: enabled });
    const actual = app.getLoginItemSettings().openAtLogin === true;
    if (actual !== enabled) {
      throw new Error('Windows did not apply the requested startup preference.');
    }
    return { supported: true, enabled: actual };
  });

  ipcMain.handle(CHANNELS.windowPanelHotkeys, (event, accelerators, ...args) => {
    assertTrustedSender(event);
    assertNoArguments(args);
    return panelHotkeyManager.setAccelerators(validateAccelerators(accelerators));
  });

  const onHostStatus = status => {
    const window = getWindow();
    if (!window || window.isDestroyed() || !HOST_STATUSES.has(status?.status)) return;
    window.webContents.send(CHANNELS.hostStatusChanged, {
      status: status.status,
      detail: String(status.detail || '').slice(0, 1000),
      running: status.status === 'running'
    });
  };
  nativeHostManager.on('status', onHostStatus);

  return () => {
    nativeHostManager.removeListener('status', onHostStatus);
    for (const channel of Object.values(CHANNELS)) {
      if (channel !== CHANNELS.hostStatusChanged &&
          channel !== CHANNELS.trayMicrophoneAction) {
        ipcMain.removeHandler(channel);
      }
    }
  };
}

module.exports = { CHANNELS, registerIpcHandlers };
