'use strict';

const { contextBridge, ipcRenderer } = require('electron');

const CHANNELS = Object.freeze({
  hostStart: 'hookmic:native-host:start',
  hostStop: 'hookmic:native-host:stop',
  hostStatus: 'hookmic:native-host:status',
  hostStatusChanged: 'hookmic:native-host:status-changed',
  windowMinimize: 'hookmic:window:minimize',
  windowClose: 'hookmic:window:close'
});
const HOST_STATUSES = new Set(['starting', 'running', 'stopping', 'stopped', 'error']);
const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function validateStatus(value) {
  if (!value || !HOST_STATUSES.has(value.status) || typeof value.detail !== 'string') {
    throw new Error('Received an invalid Native Host status.');
  }
  return Object.freeze({
    status: value.status,
    detail: value.detail.slice(0, 1000),
    running: value.status === 'running'
  });
}

const api = Object.freeze({
  nativeHost: Object.freeze({
    async start() {
      const result = await ipcRenderer.invoke(CHANNELS.hostStart);
      const status = validateStatus(result);
      if (status.status !== 'running' || !TOKEN_PATTERN.test(result.pairingToken || '')) {
        throw new Error('Native Host did not return a valid pairing token.');
      }
      return Object.freeze({ ...status, pairingToken: result.pairingToken });
    },
    async stop() {
      return validateStatus(await ipcRenderer.invoke(CHANNELS.hostStop));
    },
    async status() {
      return validateStatus(await ipcRenderer.invoke(CHANNELS.hostStatus));
    },
    onStatus(callback) {
      if (typeof callback !== 'function') {
        throw new TypeError('Native Host status listener must be a function.');
      }
      const listener = (_event, value) => {
        try {
          callback(validateStatus(value));
        } catch (error) {
          console.error('[Preload] Invalid Native Host status event:', error.message);
        }
      };
      ipcRenderer.on(CHANNELS.hostStatusChanged, listener);
      return () => ipcRenderer.removeListener(CHANNELS.hostStatusChanged, listener);
    }
  }),
  window: Object.freeze({
    minimize: () => ipcRenderer.invoke(CHANNELS.windowMinimize),
    close: () => ipcRenderer.invoke(CHANNELS.windowClose)
  })
});

contextBridge.exposeInMainWorld('hookMicDesktop', api);
console.info('[HOOK MIC PRO] Preload bridge initialized');
