import test from 'node:test';
import assert from 'node:assert/strict';
import { mergeSettings, readSettings } from '../panel/settings-storage.js';

function createStorage(initialValue = null) {
  let value = initialValue;
  return {
    getItem(key) {
      assert.equal(key, 'hookmic_settings');
      return value;
    },
    setItem(key, nextValue) {
      assert.equal(key, 'hookmic_settings');
      value = nextValue;
    }
  };
}

test('output device selection persists and merges with existing settings', () => {
  const storage = createStorage(JSON.stringify({ gain: 1.5, muted: true }));

  mergeSettings(storage, { outputDeviceId: 'cable-input' });

  assert.deepEqual(readSettings(storage), {
    gain: 1.5,
    muted: true,
    outputDeviceId: 'cable-input'
  });
});

test('malformed settings storage safely defaults without losing output selection writes', () => {
  const storage = createStorage('{invalid');

  assert.deepEqual(readSettings(storage), {});
  mergeSettings(storage, { outputDeviceId: 'speaker-1' });
  assert.equal(readSettings(storage).outputDeviceId, 'speaker-1');
});
