'use strict';

const MAX_ACCELERATORS = 8;
const MODIFIERS = new Set(['Ctrl', 'Alt', 'Shift']);
const ALLOWED_KEYS = /^(?:[A-Z0-9]|F(?:[1-9]|1[0-2])|Space|Tab|Escape|Enter|Backspace|Delete|Insert|Home|End|PageUp|PageDown|ArrowUp|ArrowDown|ArrowLeft|ArrowRight)$/;
const ELECTRON_KEY_NAMES = Object.freeze({
  ArrowUp: 'Up',
  ArrowDown: 'Down',
  ArrowLeft: 'Left',
  ArrowRight: 'Right'
});

function validateAccelerators(value) {
  if (!Array.isArray(value) || value.length > MAX_ACCELERATORS) {
    throw new TypeError(`Panel hotkeys must be an array of at most ${MAX_ACCELERATORS} accelerators.`);
  }

  const unique = new Set();
  for (const accelerator of value) {
    if (typeof accelerator !== 'string' || accelerator.length > 64) {
      throw new TypeError('Panel hotkeys must contain valid accelerator strings.');
    }

    const parts = accelerator.split('+');
    const key = parts.pop();
    const modifiers = parts;
    if (!modifiers.length ||
        modifiers.some(modifier => !MODIFIERS.has(modifier)) ||
        new Set(modifiers).size !== modifiers.length ||
        !ALLOWED_KEYS.test(key)) {
      throw new TypeError(`Unsupported panel hotkey: ${accelerator}`);
    }
    unique.add(accelerator);
  }

  return [...unique];
}

function toElectronAccelerator(accelerator) {
  return accelerator.split('+').map(part => ELECTRON_KEY_NAMES[part] || part).join('+');
}

class PanelHotkeyManager {
  constructor({ globalShortcut, getWindow, onWindowMissing = () => {} } = {}) {
    if (!globalShortcut ||
        typeof globalShortcut.register !== 'function' ||
        typeof globalShortcut.unregister !== 'function' ||
        typeof getWindow !== 'function' ||
        typeof onWindowMissing !== 'function') {
      throw new TypeError('PanelHotkeyManager requires globalShortcut and window callbacks.');
    }
    this.globalShortcut = globalShortcut;
    this.getWindow = getWindow;
    this.onWindowMissing = onWindowMissing;
    this.registered = new Map();
  }

  setAccelerators(accelerators) {
    const requested = validateAccelerators(accelerators);
    const requestedSet = new Set(requested);
    const additions = [];

    try {
      for (const accelerator of requested) {
        if (this.registered.has(accelerator)) continue;
        const electronAccelerator = toElectronAccelerator(accelerator);
        const registered = this.globalShortcut.register(
          electronAccelerator,
          () => this.togglePanel()
        );
        if (!registered) {
          throw new Error(`Panel hotkey ${accelerator} is already registered or unavailable.`);
        }
        additions.push([accelerator, electronAccelerator]);
      }
    } catch (error) {
      for (const [, electronAccelerator] of additions) {
        this.globalShortcut.unregister(electronAccelerator);
      }
      throw error;
    }

    for (const [accelerator, electronAccelerator] of this.registered) {
      if (!requestedSet.has(accelerator)) {
        this.globalShortcut.unregister(electronAccelerator);
      }
    }
    this.registered = new Map([
      ...[...this.registered].filter(([accelerator]) => requestedSet.has(accelerator)),
      ...additions
    ]);
    return [...this.registered.keys()];
  }

  togglePanel() {
    const window = this.getWindow();
    if (!window || window.isDestroyed()) {
      this.onWindowMissing();
      return false;
    }

    if (window.isVisible() && !window.isMinimized()) {
      window.hide();
      return false;
    }

    if (window.isMinimized()) window.restore();
    window.show();
    window.focus();
    return true;
  }

  dispose() {
    for (const electronAccelerator of this.registered.values()) {
      this.globalShortcut.unregister(electronAccelerator);
    }
    this.registered.clear();
  }
}

module.exports = { PanelHotkeyManager, validateAccelerators };
