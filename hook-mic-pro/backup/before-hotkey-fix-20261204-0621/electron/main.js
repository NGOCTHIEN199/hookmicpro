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
const { StartupLogger } = require('./startup-logger');

const PRODUCT_NAME = 'HOOK MIC PRO';
const APP_DATA_FOLDER = 'NGUYEN NGOC THIEN';
let mainWindow = null;
let nativeHostManager = null;
let removeIpcHandlers = null;
let quitRequested = false;
let fatalErrorHandled = false;

app.setName(PRODUCT_NAME);
const fallbackUserDataPath = app.getPath('userData');
let logger = new StartupLogger(fallbackUserDataPath);
const developmentUserData = !app.isPackaged && process.env.HOOKMIC_DEV_USER_DATA;
try {
  app.setPath('userData', developmentUserData
    ? path.resolve(developmentUserData)
    : path.join(app.getPath('appData'), APP_DATA_FOLDER, PRODUCT_NAME));
  logger = new StartupLogger(app.getPath('userData'));
} catch (error) {
  logger.error('user-data-configuration-failed', error);
  throw error;
}

logger.log('process-start', {
  electronVersion: process.versions.electron,
  nodeVersion: process.versions.node,
  execPath: process.execPath,
  resourcesPath: process.resourcesPath,
  appIsPackaged: app.isPackaged,
  platform: process.platform,
  architecture: process.arch,
  userDataPath: app.getPath('userData')
});

function reportFatalError(event, error) {
  const normalized = error instanceof Error ? error : new Error(String(error));
  logger.error(event, normalized);
  if (fatalErrorHandled) return;
  fatalErrorHandled = true;
  try {
    dialog.showErrorBox(
      `${PRODUCT_NAME} startup error`,
      `${normalized.message}\n\nDiagnostic log: ${logger.filePath}`
    );
  } catch (dialogError) {
    logger.error('fatal-error-dialog-failed', dialogError);
  }
  app.quit();
}

process.on('uncaughtException', error => reportFatalError('uncaught-exception', error));
process.on('unhandledRejection', reason => reportFatalError('unhandled-rejection', reason));
process.on('warning', warning => logger.error('process-warning', warning));

let NativeHostManager;
let registerIpcHandlers;
try {
  ({ NativeHostManager } = require('./native-host-manager'));
  ({ registerIpcHandlers } = require('./ipc-handlers'));
} catch (error) {
  logger.error('main-module-load-failed', error);
  throw error;
}

const hasSingleInstanceLock = app.requestSingleInstanceLock();
logger.log('single-instance-lock', { acquired: hasSingleInstanceLock });
if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    logger.log('second-instance-request');
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });

  logger.log('app-ready-waiting');
  app.whenReady().then(() => {
    logger.log('app-ready', { appIsReady: app.isReady() });
    return startApplication();
  }).catch(error => {
    reportFatalError('application-start-failed', error);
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
  logger.log('microphone-permission-handlers-configured', { permission: 'audio-only' });
}

async function startApplication() {
  logger.log('startup-resources-check-start');
  if (process.platform === 'win32' && process.arch !== 'x64') {
    throw new Error('This Windows build requires a 64-bit operating system.');
  }

  const appPath = app.getAppPath();
  const panelPath = path.join(appPath, 'panel', 'index.html');
  const preloadPath = path.join(__dirname, 'preload.js');
  const hostPath = app.isPackaged
    ? path.join(process.resourcesPath, 'native', 'host.js')
    : path.join(appPath, 'native', 'host.js');
  const workletPath = path.join(appPath, 'audio', 'audio-worklet-processor.js');
  const stylePath = path.join(appPath, 'panel', 'style.css');

  for (const [label, resourcePath] of [
    ['Panel', panelPath],
    ['Preload', preloadPath],
    ['Native Host', hostPath],
    ['Panel stylesheet', stylePath],
    ['AudioWorklet', workletPath]
  ]) {
    const exists = fs.existsSync(resourcePath);
    logger.log('startup-resource-check', { label, resourcePath, exists });
    if (!exists) {
      throw new Error(`${label} resource is missing: ${resourcePath}`);
    }
  }

  if (!nativeHostManager) {
    logger.log('native-host-manager-create-start', { hostPath });
    nativeHostManager = new NativeHostManager({
      app,
      utilityProcess,
      safeStorage,
      hostPath
    });
    nativeHostManager.on('status', status => {
      logger.log('native-host-status', {
        status: status.status,
        detail: status.detail
      });
    });
    logger.log('native-host-manager-created', { hostStarted: false });
  }
  configureMicrophonePermissions(panelPath);
  const expectedPanelUrl = pathToFileURL(panelPath).href;

  const windowOptions = {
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
  };
  logger.log('browser-window-create-start', {
    width: windowOptions.width,
    height: windowOptions.height,
    minWidth: windowOptions.minWidth,
    minHeight: windowOptions.minHeight,
    initiallyShown: !windowOptions.show,
    preloadPath
  });
  mainWindow = new BrowserWindow(windowOptions);
  logger.log('browser-window-created', {
    id: mainWindow.id,
    visible: mainWindow.isVisible(),
    webContentsId: mainWindow.webContents.id
  });
  mainWindow.removeMenu();

  logger.log('ipc-registration-start');
  removeIpcHandlers = registerIpcHandlers({
    ipcMain,
    getWindow: () => mainWindow,
    nativeHostManager,
    panelPath
  });
  logger.log('ipc-registration-complete');

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!isPanelFileUrl(url, panelPath)) event.preventDefault();
  });
  mainWindow.webContents.on('will-attach-webview', event => event.preventDefault());
  mainWindow.webContents.on('preload-error', (_event, failedPreloadPath, error) => {
    logger.error('preload-failed', error, { preloadPath: failedPreloadPath });
  });
  mainWindow.webContents.on('console-message', (event, legacyLevel, legacyMessage, legacyLine, legacySource) => {
    const details = {
      level: event.level ?? legacyLevel,
      message: event.message || legacyMessage,
      lineNumber: event.lineNumber ?? legacyLine,
      sourceId: event.sourceId || legacySource
    };
    if (details.level === 'error' || details.level === 3 ||
        details.level === 'warning' || details.level === 2) {
      logger.log('renderer-console-message', details);
    } else if (String(details.message).includes('Preload bridge initialized')) {
      logger.log('preload-initialized', { sourceId: details.sourceId });
    }
  });
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    logger.log('renderer-process-gone', details);
  });
  mainWindow.webContents.on('did-start-loading', () => logger.log('renderer-load-started'));
  mainWindow.webContents.on('did-finish-load', () => {
    logger.log('renderer-load-finished', { url: mainWindow?.webContents.getURL() });
  });
  mainWindow.webContents.on('did-fail-load', (_event, code, description, validatedUrl, isMainFrame) => {
    logger.log('renderer-load-failed', {
      code,
      description,
      validatedUrl,
      isMainFrame
    });
    if (validatedUrl === expectedPanelUrl && code !== -3) {
      dialog.showErrorBox(`${PRODUCT_NAME} could not load`, `${description} (${code})`);
    }
  });
  mainWindow.once('ready-to-show', () => {
    logger.log('window-ready-to-show');
    mainWindow?.show();
  });
  mainWindow.on('show', () => logger.log('window-shown'));
  mainWindow.on('hide', () => logger.log('window-hidden'));
  mainWindow.on('close', () => logger.log('window-close-requested'));
  mainWindow.on('closed', () => {
    logger.log('window-closed');
    mainWindow = null;
    removeIpcHandlers?.();
    removeIpcHandlers = null;
  });

  logger.log('load-file-start', { panelPath, expectedPanelUrl });
  try {
    await mainWindow.loadFile(panelPath);
    logger.log('load-file-resolved', { url: mainWindow.webContents.getURL() });
  } catch (error) {
    logger.error('load-file-rejected', error, { panelPath, expectedPanelUrl });
    throw error;
  }
  if (mainWindow && !mainWindow.isDestroyed() && !mainWindow.isVisible()) {
    logger.log('window-show-after-load-fallback');
    mainWindow.show();
  }
  logger.log('application-window-startup-complete', {
    visible: Boolean(mainWindow && mainWindow.isVisible()),
    url: mainWindow?.webContents.getURL()
  });
  if (!app.isPackaged && process.env.HOOKMIC_DEBUG === '1') {
    logger.log('devtools-open-requested');
    mainWindow.webContents.openDevTools({ mode: 'detach' });
  }
}

app.on('before-quit', event => {
  if (quitRequested) return;
  event.preventDefault();
  quitRequested = true;
  logger.log('application-quit-start');
  Promise.resolve(nativeHostManager?.stop())
    .catch(error => {
      logger.error('native-host-shutdown-failed', error);
      dialog.showErrorBox(`${PRODUCT_NAME} shutdown warning`, error.message);
    })
    .finally(() => {
      logger.log('application-quit-ready');
      app.quit();
    });
});

app.on('window-all-closed', () => {
  logger.log('all-windows-closed');
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  logger.log('application-activate');
  if (mainWindow) {
    mainWindow.show();
    return;
  }
  if (app.isReady()) startApplication().catch(error => {
    reportFatalError('application-reopen-failed', error);
  });
});
