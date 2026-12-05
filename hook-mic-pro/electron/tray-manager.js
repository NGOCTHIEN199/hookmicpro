'use strict';

class TrayManager {
  constructor({ Tray, Menu, iconPath, onOpen, onStart, onStop, onExit } = {}) {
    if (!Tray || !Menu || typeof iconPath !== 'string' ||
        typeof onOpen !== 'function' || typeof onStart !== 'function' ||
        typeof onStop !== 'function' || typeof onExit !== 'function') {
      throw new TypeError('TrayManager requires Electron tray/menu constructors and action handlers.');
    }

    this.tray = new Tray(iconPath);
    this.tray.setToolTip('HOOK MIC PRO');
    this.tray.setContextMenu(Menu.buildFromTemplate([
      { label: 'Open HOOK MIC PRO', click: onOpen },
      { type: 'separator' },
      { label: 'Start Microphone', click: onStart },
      { label: 'Stop Microphone', click: onStop },
      { type: 'separator' },
      { label: 'Exit', click: onExit }
    ]));
    this.tray.on('click', onOpen);
    this.tray.on('double-click', onOpen);
  }

  dispose() {
    if (!this.tray) return;
    this.tray.destroy();
    this.tray = null;
  }
}

module.exports = { TrayManager };
