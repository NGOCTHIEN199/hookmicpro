import test from 'node:test';
import assert from 'node:assert/strict';
import { syncMuteControls } from '../panel/mute-state.js';

test('mute synchronization updates Engine-backed checkbox and Home label for both states', () => {
  const controls = {
    checkbox: { checked: false },
    icon: { innerHTML: '' },
    label: { textContent: '' }
  };

  syncMuteControls(true, controls);
  assert.equal(controls.checkbox.checked, true);
  assert.equal(controls.icon.innerHTML, '<use href="#icon-volume"></use>');
  assert.equal(controls.label.textContent, 'UNMUTE');

  syncMuteControls(false, controls);
  assert.equal(controls.checkbox.checked, false);
  assert.equal(controls.icon.innerHTML, '<use href="#icon-volume-x"></use>');
  assert.equal(controls.label.textContent, 'MUTE');
});

test('mute synchronization rejects invalid state or missing controls', () => {
  assert.throws(() => syncMuteControls('muted', {}), /must be a boolean/);
  assert.throws(() => syncMuteControls(false, {}), /controls are required/);
});
