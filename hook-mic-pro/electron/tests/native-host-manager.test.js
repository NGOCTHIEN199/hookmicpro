'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');
const { NativeHostManager } = require('../native-host-manager');

async function createHarness(options = {}) {
  const userData = await fs.mkdtemp(path.join(os.tmpdir(), 'hookmic-electron-test-'));
  const children = [];
  const forkOptions = [];
  const utilityProcess = {
    fork: (_hostPath, _args, electronOptions) => {
      if (options.forkError) throw options.forkError;
      const child = new EventEmitter();
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.postMessage = message => {
        if (message.type === 'shutdown' && options.shutdownHangs !== true) {
          setImmediate(() => child.emit('exit', 0));
        }
      };
      child.kill = () => setImmediate(() => child.emit('exit', 1));
      children.push(child);
      forkOptions.push(electronOptions);
      if (options.startup !== false) {
        setImmediate(() => child.stdout.write('[Host] Listening on ws://127.0.0.1:43127\n'));
      }
      return child;
    }
  };
  const safeStorage = {
    isEncryptionAvailable: () => options.encryptionAvailable !== false,
    encryptString: value => Buffer.from(value).toString('base64'),
    decryptString: value => Buffer.from(value.toString(), 'base64').toString()
  };
  const manager = new NativeHostManager({
    app: { getPath: () => userData },
    utilityProcess,
    safeStorage,
    hostPath: path.join(userData, 'native', 'host.js'),
    startupTimeoutMs: options.startupTimeoutMs || 100
  });
  return { manager, children, forkOptions, userData };
}

test('Native Host manager construction does not launch a Host process', async t => {
  const { manager, children, forkOptions, userData } = await createHarness();
  t.after(() => fs.rm(userData, { recursive: true, force: true }));

  assert.equal(manager.getStatus().status, 'stopped');
  assert.equal(children.length, 0);
});

test('Native Host manager starts once, encrypts the pairing token, and shuts down cleanly', async t => {
  const { manager, children, forkOptions, userData } = await createHarness();
  t.after(() => fs.rm(userData, { recursive: true, force: true }));

  const [first, second] = await Promise.all([manager.start(), manager.start()]);
  assert.equal(first.status, 'running');
  assert.equal(first.port, 43127);
  assert.equal(second.pairingToken, first.pairingToken);
  assert.equal(second.port, first.port);
  assert.match(first.pairingToken, /^[A-Za-z0-9_-]{43}$/);
  assert.equal(children.length, 1);
  assert.equal(forkOptions[0].env.HOOKMIC_PORT, '0');
  assert.equal(forkOptions[0].env.HOOKMIC_ELECTRON_MODE, '1');

  const storedToken = await fs.readFile(path.join(userData, 'native', 'pairing-token.bin'), 'utf8');
  assert.equal(storedToken.includes(first.pairingToken), false);
  assert.equal(manager.getStatus().running, true);

  const stopped = await manager.stop();
  assert.equal(stopped.status, 'stopped');
  assert.equal(manager.child, null);
});

test('Native Host manager reports launch errors and refuses insecure token storage', async t => {
  const launch = await createHarness({ forkError: new Error('spawn denied') });
  t.after(() => fs.rm(launch.userData, { recursive: true, force: true }));
  await assert.rejects(launch.manager.start(), /spawn denied/);
  assert.equal(launch.manager.getStatus().status, 'error');
  assert.equal(launch.children.length, 0);

  const storage = await createHarness({ encryptionAvailable: false });
  t.after(() => fs.rm(storage.userData, { recursive: true, force: true }));
  await assert.rejects(storage.manager.start(), /Secure token storage is unavailable/);
  assert.equal(storage.children.length, 0);
});

test('unexpected Native Host exit is visible and can be restarted with the stored token', async t => {
  const { manager, children, userData } = await createHarness();
  t.after(() => fs.rm(userData, { recursive: true, force: true }));

  const first = await manager.start();
  children[0].emit('exit', 7);
  assert.equal(manager.getStatus().status, 'error');

  const second = await manager.start();
  assert.equal(children.length, 2);
  assert.equal(second.pairingToken, first.pairingToken);
  await manager.stop();
});
