import test from 'node:test';
import assert from 'node:assert/strict';
import { HotkeySystem } from '../audio/hotkeys.js';

function createSystem(t, storedBindings = {}) {
  const listeners = new Map();
  const added = [];
  const removed = [];
  globalThis.document = {
    addEventListener(type, handler) {
      listeners.set(type, handler);
      added.push(handler);
    },
    removeEventListener(type, handler) {
      if (listeners.get(type) === handler) listeners.delete(type);
      removed.push(handler);
    }
  };
  globalThis.localStorage = {
    getItem: () => JSON.stringify(storedBindings),
    setItem() {}
  };
  t.after(() => {
    delete globalThis.document;
    delete globalThis.localStorage;
  });
  return { system: new HotkeySystem(), listeners, added, removed };
}

function keyEvent(key, { ctrlKey = false, altKey = false, shiftKey = false } = {}) {
  let prevented = false;
  return {
    event: {
      key,
      ctrlKey,
      altKey,
      shiftKey,
      preventDefault() { prevented = true; }
    },
    wasPrevented: () => prevented
  };
}

test('HotkeySystem dispatches only assigned renderer actions and disposes its listener once', t => {
  const { system, listeners, added, removed } = createSystem(t);
  const actions = [];
  const unsubscribe = system.on('action', action => actions.push(action.action));
  system.bind('Ctrl+M', 'toggle_mute');

  const assigned = keyEvent('m', { ctrlKey: true });
  listeners.get('keydown')(assigned.event);
  assert.deepEqual(actions, ['toggle_mute']);
  assert.equal(assigned.wasPrevented(), true);

  const unassigned = keyEvent('z', { ctrlKey: true });
  listeners.get('keydown')(unassigned.event);
  assert.deepEqual(actions, ['toggle_mute']);
  assert.equal(unassigned.wasPrevented(), false);

  system._init();
  assert.equal(added.length, 1);
  unsubscribe();
  system.dispose();
  system.dispose();
  assert.equal(removed.length, 1);
  assert.equal(listeners.size, 0);
});

test('toggle_panel is not dispatched by the renderer listener', t => {
  const { system, listeners } = createSystem(t);
  const actions = [];
  system.on('action', action => actions.push(action.action));
  system.bind('Ctrl+Alt+P', 'toggle_panel');

  const event = keyEvent('p', { ctrlKey: true, altKey: true });
  listeners.get('keydown')(event.event);
  assert.deepEqual(actions, []);
  assert.equal(event.wasPrevented(), false);
  system.dispose();
});
