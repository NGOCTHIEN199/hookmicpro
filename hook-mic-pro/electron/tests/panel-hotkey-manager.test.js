'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { PanelHotkeyManager } = require('../panel-hotkey-manager');

function createHarness() {
  const callbacks = new Map();
  const registerCalls = [];
  const unregisterCalls = [];
  const conflicts = new Set();
  const window = {
    visible: true,
    minimized: false,
    destroyed: false,
    hideCalls: 0,
    showCalls: 0,
    restoreCalls: 0,
    focusCalls: 0,
    isVisible() { return this.visible; },
    isMinimized() { return this.minimized; },
    isDestroyed() { return this.destroyed; },
    hide() { this.hideCalls++; this.visible = false; },
    show() { this.showCalls++; this.visible = true; },
    restore() { this.restoreCalls++; this.minimized = false; this.visible = true; },
    focus() { this.focusCalls++; }
  };
  const globalShortcut = {
    register(accelerator, callback) {
      registerCalls.push(accelerator);
      if (conflicts.has(accelerator) || callbacks.has(accelerator)) return false;
      callbacks.set(accelerator, callback);
      return true;
    },
    unregister(accelerator) {
      unregisterCalls.push(accelerator);
      callbacks.delete(accelerator);
    }
  };
  let missingWindowCalls = 0;
  let currentWindow = window;
  const manager = new PanelHotkeyManager({
    globalShortcut,
    getWindow: () => currentWindow,
    onWindowMissing: () => { missingWindowCalls++; }
  });
  return {
    manager,
    callbacks,
    conflicts,
    registerCalls,
    unregisterCalls,
    window,
    setCurrentWindow(value) { currentWindow = value; },
    getMissingWindowCalls: () => missingWindowCalls
  };
}

test('unassigned panel hotkeys do not register and duplicate accelerators register once', () => {
  const harness = createHarness();
  assert.deepEqual(harness.manager.setAccelerators([]), []);
  assert.deepEqual(harness.registerCalls, []);

  assert.deepEqual(
    harness.manager.setAccelerators(['Ctrl+Alt+P', 'Ctrl+Alt+P']),
    ['Ctrl+Alt+P']
  );
  assert.deepEqual(harness.registerCalls, ['Ctrl+Alt+P']);
  assert.deepEqual(harness.manager.setAccelerators(['Ctrl+Alt+P']), ['Ctrl+Alt+P']);
  assert.deepEqual(harness.registerCalls, ['Ctrl+Alt+P']);
});

test('panel hotkey hides a visible window, restores a minimized one, and reopens a hidden one', () => {
  const harness = createHarness();
  harness.manager.setAccelerators(['Ctrl+Alt+P']);
  const toggle = harness.callbacks.get('Ctrl+Alt+P');

  toggle();
  assert.equal(harness.window.visible, false);
  assert.equal(harness.window.hideCalls, 1);

  toggle();
  assert.equal(harness.window.visible, true);
  assert.equal(harness.window.showCalls, 1);
  assert.equal(harness.window.focusCalls, 1);

  harness.window.minimized = true;
  toggle();
  assert.equal(harness.window.restoreCalls, 1);
  assert.equal(harness.window.focusCalls, 2);
});

test('panel hotkey can target a reopened BrowserWindow without duplicate registration', () => {
  const harness = createHarness();
  harness.manager.setAccelerators(['Ctrl+Alt+P']);
  harness.window.destroyed = true;

  assert.equal(harness.callbacks.get('Ctrl+Alt+P')(), false);
  assert.equal(harness.getMissingWindowCalls(), 1);

  const reopenedWindow = {
    visible: false,
    minimized: false,
    isVisible() { return this.visible; },
    isMinimized() { return this.minimized; },
    isDestroyed() { return false; },
    hide() { this.visible = false; },
    show() { this.visible = true; },
    restore() { this.minimized = false; this.visible = true; },
    focus() {}
  };
  harness.setCurrentWindow(reopenedWindow);
  harness.manager.setAccelerators(['Ctrl+Alt+P']);
  assert.deepEqual(harness.registerCalls, ['Ctrl+Alt+P']);
  assert.equal(harness.callbacks.get('Ctrl+Alt+P')(), true);
  assert.equal(reopenedWindow.visible, true);
});

test('registration conflicts roll back new accelerators and preserve existing ones', () => {
  const harness = createHarness();
  harness.manager.setAccelerators(['Ctrl+Alt+P']);
  harness.conflicts.add('Ctrl+Alt+Q');

  assert.throws(
    () => harness.manager.setAccelerators(['Ctrl+Alt+P', 'Ctrl+Alt+Q']),
    /already registered or unavailable/
  );
  assert.deepEqual([...harness.manager.registered.keys()], ['Ctrl+Alt+P']);
  assert.deepEqual(harness.unregisterCalls, []);
});

test('clearing and disposing panel hotkeys unregisters each accelerator once', () => {
  const harness = createHarness();
  harness.manager.setAccelerators(['Ctrl+Alt+P', 'Ctrl+Shift+K']);
  harness.manager.setAccelerators([]);
  harness.manager.dispose();

  assert.deepEqual(harness.unregisterCalls, ['Ctrl+Alt+P', 'Ctrl+Shift+K']);
  assert.equal(harness.callbacks.size, 0);
});

test('panel hotkeys reject unmodified or unsupported accelerators', () => {
  const harness = createHarness();
  assert.throws(() => harness.manager.setAccelerators(['P']), /Unsupported panel hotkey/);
  assert.throws(() => harness.manager.setAccelerators(['Ctrl+Ctrl+P']), /Unsupported panel hotkey/);
  assert.deepEqual(harness.registerCalls, []);
});
