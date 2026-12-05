'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { TrayManager } = require('../tray-manager');

test('system tray exposes open, microphone start/stop, and exit actions', () => {
  const calls = [];
  let template;
  class FakeTray extends EventEmitter {
    constructor(iconPath) {
      super();
      this.iconPath = iconPath;
    }
    setToolTip(value) { this.tooltip = value; }
    setContextMenu(menu) { this.menu = menu; }
    destroy() { calls.push('destroy'); }
  }
  const manager = new TrayManager({
    Tray: FakeTray,
    Menu: { buildFromTemplate: value => { template = value; return value; } },
    iconPath: 'icon.png',
    onOpen: () => calls.push('open'),
    onStart: () => calls.push('start'),
    onStop: () => calls.push('stop'),
    onExit: () => calls.push('exit')
  });

  assert.equal(manager.tray.tooltip, 'HOOK MIC PRO');
  assert.deepEqual(template.filter(item => item.label).map(item => item.label), [
    'Open HOOK MIC PRO',
    'Start Microphone',
    'Stop Microphone',
    'Exit'
  ]);
  template.filter(item => item.click).forEach(item => item.click());
  manager.tray.emit('click');
  assert.deepEqual(calls, ['open', 'start', 'stop', 'exit', 'open']);

  manager.dispose();
  assert.equal(manager.tray, null);
  assert.equal(calls.at(-1), 'destroy');
});
