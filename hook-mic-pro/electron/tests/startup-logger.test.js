'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { StartupLogger } = require('../startup-logger');

test('startup logger writes timestamped diagnostics under userData and redacts secrets', async t => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'hookmic-startup-'));
  t.after(() => fs.rm(userDataPath, { recursive: true, force: true }));
  const token = 'A'.repeat(43);
  const logger = new StartupLogger(userDataPath, {
    clock: () => new Date('2026-12-04T00:00:00.000Z')
  });

  assert.equal(logger.log('window-created', {
    visible: false,
    pairingToken: token,
    errorMessage: `Unexpected token ${token}`
  }), true);

  const log = await fs.readFile(logger.filePath, 'utf8');
  const record = JSON.parse(log.trim());
  assert.equal(record.timestamp, '2026-12-04T00:00:00.000Z');
  assert.equal(record.event, 'window-created');
  assert.equal(record.details.pairingToken, '[REDACTED]');
  assert.equal(record.details.errorMessage, 'Unexpected token [REDACTED]');
  assert.equal(log.includes(token), false);
});

test('startup logger preserves error name, message, and stack without PCM data', async t => {
  const userDataPath = await fs.mkdtemp(path.join(os.tmpdir(), 'hookmic-startup-'));
  t.after(() => fs.rm(userDataPath, { recursive: true, force: true }));
  const logger = new StartupLogger(userDataPath);
  const error = new Error('Renderer startup failed');
  error.stack = 'Error: Renderer startup failed\n    at main.js:10';

  assert.equal(logger.error('renderer-failed', error, { pcmSamples: [0.2, 0.4] }), true);

  const record = JSON.parse((await fs.readFile(logger.filePath, 'utf8')).trim());
  assert.equal(record.event, 'renderer-failed');
  assert.equal(record.details.error.name, 'Error');
  assert.match(record.details.error.stack, /main\.js:10/);
  assert.equal(record.details.pcmSamples, '[REDACTED]');
});
