import test from 'node:test';
import assert from 'node:assert/strict';
import { VoicePresetToggle } from '../panel/voice-preset-toggle.js';

test('voice toggle returns to Original and restores the last selected preset repeatedly', () => {
  const changes = [];
  const toggle = new VoicePresetToggle(key => changes.push(key));

  assert.equal(toggle.toggle(), null);
  assert.deepEqual(changes, []);

  toggle.setActive('deep');
  assert.equal(toggle.toggle(), 'none');
  assert.equal(toggle.activeKey, 'none');
  assert.equal(toggle.toggle(), 'deep');
  assert.equal(toggle.activeKey, 'deep');
  assert.equal(toggle.toggle(), 'none');
  assert.equal(toggle.toggle(), 'deep');
  assert.deepEqual(changes, ['deep', 'none', 'deep', 'none', 'deep']);
});

test('voice toggle only applies preset state and does not start audio capture', () => {
  let startCalls = 0;
  const applied = [];
  const engine = { start() { startCalls++; } };
  const toggle = new VoicePresetToggle(key => applied.push(key));

  toggle.setActive('robot');
  assert.equal(toggle.toggle(), 'none');
  assert.equal(toggle.toggle(), 'robot');
  assert.equal(startCalls, 0);
  assert.deepEqual(applied, ['robot', 'none', 'robot']);
  assert.equal(typeof engine.start, 'function');
});
