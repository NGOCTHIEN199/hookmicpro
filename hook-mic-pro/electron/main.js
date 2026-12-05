'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const {
  app,
  BrowserWindow,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  safeStorage,
  session,
  shell,
  Tray,
  utilityProcess
} = require('electron');
const { StartupLogger } = require('./startup-logger');
const { PanelHotkeyManager } = require('./panel-hotkey-manager');
const { MicrophonePermissionManager, isPanelFileUrl } = require('./microphone-permission');
const { TrayManager } = require('./tray-manager');

const PRODUCT_NAME = 'HOOK MIC PRO';
const APP_DATA_FOLDER = 'NGUYEN NGOC THIEN';
let mainWindow = null;
let nativeHostManager = null;
let microphonePermissionManager = null;
let panelHotkeyManager = null;
let trayManager = null;
let removeIpcHandlers = null;
let applicationStartPromise = null;
let quitRequested = false;
let fatalErrorHandled = false;
const TRAY_MICROPHONE_ACTION_CHANNEL = 'hookmic:tray:microphone-action';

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

panelHotkeyManager = new PanelHotkeyManager({
  globalShortcut,
  getWindow: () => mainWindow,
  onWindowMissing: () => {
    if (app.isReady() && !quitRequested) {
      startApplication().catch(error => reportFatalError('application-reopen-failed', error));
    }
  }
});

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

function configureMicrophonePermissions(panelPath) {
  if (!microphonePermissionManager) {
    microphonePermissionManager = new MicrophonePermissionManager({
      session: session.defaultSession,
      dialog,
      getWindow: () => mainWindow,
      panelPath,
      consentPath: path.join(app.getPath('userData'), 'microphone-consent.json'),
      logger
    });
  }
  microphonePermissionManager.configure();
}

function startApplication() {
  if (applicationStartPromise) return applicationStartPromise;
  applicationStartPromise = createApplicationWindow().finally(() => {
    applicationStartPromise = null;
  });
  return applicationStartPromise;
}

function showMainWindow() {
  const ready = mainWindow && !mainWindow.isDestroyed()
    ? Promise.resolve()
    : startApplication();
  return ready.then(() => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.show();
    mainWindow.focus();
  });
}

function createSystemTray() {
  if (trayManager) return;
  const iconPath = path.join(app.getAppPath(), 'assets', 'icons', 'icon128.png');
  trayManager = new TrayManager({
    Tray,
    Menu,
    iconPath,
    onOpen: () => {
      showMainWindow().catch(error => reportFatalError('tray-window-open-failed', error));
    },
    onStart: () => {
      showMainWindow().then(() => {
        mainWindow?.webContents.send(TRAY_MICROPHONE_ACTION_CHANNEL, 'start');
      }).catch(error => reportFatalError('tray-microphone-start-failed', error));
    },
    onStop: () => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send(TRAY_MICROPHONE_ACTION_CHANNEL, 'stop');
      }
    },
    onExit: () => app.quit()
  });
  logger.log('system-tray-created', { iconPath });
}

async function createApplicationWindow() {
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
  const hostPackagePath = path.join(path.dirname(hostPath), 'package.json');
  const workletPath = path.join(appPath, 'audio', 'audio-worklet-processor.js');
  const stylePath = path.join(appPath, 'panel', 'style.css');

  for (const [label, resourcePath] of [
    ['Panel', panelPath],
    ['Preload', preloadPath],
    ['Native Host', hostPath],
    ['Native Host module configuration', hostPackagePath],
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
    shell,
    getWindow: () => mainWindow,
    nativeHostManager,
    app,
    microphonePermissionManager,
    panelHotkeyManager,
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
  mainWindow.on('close', event => {
    logger.log('window-close-requested');
    if (!quitRequested) {
      event.preventDefault();
      mainWindow.hide();
      logger.log('window-close-hidden-to-tray');
    }
  });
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
  createSystemTray();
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
  panelHotkeyManager?.dispose();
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

app.on('will-quit', () => {
  trayManager?.dispose();
  trayManager = null;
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
