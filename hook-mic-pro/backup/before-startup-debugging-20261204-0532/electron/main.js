'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath, pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  safeStorage,
  session,
  utilityProcess
} = require('electron');
const { NativeHostManager } = require('./native-host-manager');
const { registerIpcHandlers } = require('./ipc-handlers');

const PRODUCT_NAME = 'HOOK MIC PRO';
const APP_DATA_FOLDER = 'NGUYEN NGOC THIEN';
let mainWindow = null;
let nativeHostManager = null;
let removeIpcHandlers = null;
let quitRequested = false;

app.setName(PRODUCT_NAME);
const developmentUserData = !app.isPackaged && process.env.HOOKMIC_DEV_USER_DATA;
app.setPath('userData', developmentUserData
  ? path.resolve(developmentUserData)
  : path.join(app.getPath('appData'), APP_DATA_FOLDER, PRODUCT_NAME));

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  app.whenReady().then(startApplication).catch(error => {
    dialog.showErrorBox(`${PRODUCT_NAME} could not start`, error.message);
    app.quit();
  });
}

function isPanelFileUrl(url, panelPath) {
  try {
    return new URL(url).protocol === 'file:' &&
      path.resolve(fileURLToPath(url)) === path.resolve(panelPath);
  } catch {
    return false;
  }
}

function configureMicrophonePermissions(panelPath) {
  const defaultSession = session.defaultSession;
  defaultSession.setPermissionRequestHandler((webContents, permission, callback, details) => {
    const requestedMedia = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
    const audioOnly = requestedMedia.includes('audio') &&
      requestedMedia.every(mediaType => mediaType === 'audio');
    const trusted = webContents === mainWindow?.webContents &&
      isPanelFileUrl(details?.requestingUrl || webContents.getURL(), panelPath);
    callback(permission === 'media' && audioOnly && trusted);
  });
  defaultSession.setPermissionCheckHandler((webContents, permission, requestingOrigin) =>
    permission === 'media' &&
    requestingOrigin === 'file://' &&
    webContents === mainWindow?.webContents &&
    isPanelFileUrl(webContents.getURL(), panelPath));
}

async function startApplication() {
  if (process.platform === 'win32' && process.arch !== 'x64') {
    throw new Error('This Windows build requires a 64-bit operating system.');
  }

  const appPath = app.getAppPath();
  const panelPath = path.join(appPath, 'panel', 'index.html');
  const preloadPath = path.join(__dirname, 'preload.js');
  const hostPath = app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'host.js')
    : path.join(appPath, 'native', 'host.js');

  for (const [label, resourcePath] of [
    ['Panel', panelPath],
    ['Preload', preloadPath],
    ['Native Host', hostPath]
  ]) {
    if (!fs.existsSync(resourcePath)) {
      throw new Error(`${label} resource is missing: ${resourcePath}`);
    }
  }

  if (!nativeHostManager) {
    nativeHostManager = new NativeHostManager({
      app,
      utilityProcess,
      safeStorage,
      hostPath
    });
  }
  configureMicrophonePermissions(panelPath);
  const expectedPanelUrl = pathToFileURL(panelPath).href;

  mainWindow = new BrowserWindow({
    width: 1100,
    height: 750,
    minWidth: 900,
    minHeight: 650,
    show: false,
    frame: false,
    autoHideMenuBar: true,
    backgroundColor: '#07070f',
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
      allowRunningInsecureContent: false,
      webviewTag: false
    }
  });
  mainWindow.removeMenu();

  removeIpcHandlers = registerIpcHandlers({
    ipcMain,
    getWindow: () => mainWindow,
    nativeHostManager,
    panelPath
  });

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isPanelFileUrl(url, panelPath)) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());
  mainWindow.webContents.on('did-fail-load', (_event, code, description, validatedUrl) => {
    if (validatedUrl === expectedPanelUrl && code !== -3) {
      dialog.showErrorBox(`${PRODUCT_NAME} could not load`, `${description} (${code})`);
    }
  });
  mainWindow.once('ready-to-show', () => mainWindow?.show());
  mainWindow.on('closed', () => {
    mainWindow = null;
    removeIpcHandlers?.();
    removeIpcHandlers = null;
  });

  await mainWindow.loadFile(panelPath);
}

app.on('before-quit', event => {
  if (quitRequested) return;
  event.preventDefault();
  quitRequested = true;
  Promise.resolve(nativeHostManager?.stop())
    .catch(error => {
      dialog.showErrorBox(`${PRODUCT_NAME} shutdown warning`, error.message);
    })
    .finally(() => app.quit());
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (mainWindow) {
    mainWindow.show();
    return;
  }
  if (app.isReady()) startApplication().catch(error => {
    dialog.showErrorBox(`${PRODUCT_NAME} could not reopen`, error.message);
  });
});
