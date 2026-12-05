'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const { EventEmitter } = require('node:events');

const TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;
const HOST_PORT = 0;
const SHUTDOWN_TIMEOUT_MS = 2500;

class NativeHostManager extends EventEmitter {
  constructor({ app, utilityProcess, safeStorage, hostPath, startupTimeoutMs = 10000 } = {}) {
    super();
    if (!app || !utilityProcess?.fork || !safeStorage || typeof hostPath !== 'string') {
      throw new TypeError('NativeHostManager requires Electron app, utilityProcess, safeStorage, and hostPath.');
    }

    this.app = app;
    this.utilityProcess = utilityProcess;
    this.safeStorage = safeStorage;
    this.hostPath = hostPath;
    this.startupTimeoutMs = startupTimeoutMs;
    this.child = null;
    this.pairingToken = null;
    this.port = null;
    this.status = 'stopped';
    this.detail = 'Native Host is stopped.';
    this.startPromise = null;
    this.stopPromise = null;
    this.stderrTail = '';
  }

  getStatus() {
    return {
      status: this.status,
      detail: this.detail,
      running: this.status === 'running'
    };
  }

  start() {
    if (this.status === 'running' && this.pairingToken) {
      return Promise.resolve(this._startResult());
    }
    if (this.stopPromise) {
      return this.stopPromise.then(() => this.start());
    }
    if (this.startPromise) return this.startPromise;

    const startPromise = this._start();
    this.startPromise = startPromise;
    return startPromise.finally(() => {
      if (this.startPromise === startPromise) this.startPromise = null;
    });
  }

  async _start() {
    this._setStatus('starting', 'Starting the localhost Native Host.');
    this.stderrTail = '';

    let token;
    try {
      token = await this._loadOrCreatePairingToken();
    } catch (error) {
      this._setStatus('error', error.message);
      throw error;
    }

    const userDataPath = this.app.getPath('userData');
    const childEnv = {
      PATH: process.env.PATH || '',
      SystemRoot: process.env.SystemRoot || '',
      WINDIR: process.env.WINDIR || '',
      TEMP: process.env.TEMP || '',
      TMP: process.env.TMP || '',
      LOCALAPPDATA: process.env.LOCALAPPDATA || '',
      APPDATA: process.env.APPDATA || '',
      HOOKMIC_PORT: String(HOST_PORT),
      HOOKMIC_TOKEN: token,
      HOOKMIC_ELECTRON_MODE: '1',
      HOOKMIC_CONFIG_DIR: path.join(userDataPath, 'native')
    };

    let child;
    try {
      child = this.utilityProcess.fork(this.hostPath, [], {
        cwd: path.dirname(this.hostPath),
        env: childEnv,
        stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (error) {
      this._setStatus('error', `Native Host could not be launched: ${error.message}`);
      throw error;
    }

    this.child = child;
    this.pairingToken = token;
    child.stderr?.on('data', chunk => {
      this.stderrTail = `${this.stderrTail}${String(chunk)}`.slice(-4096);
    });
    child.once('exit', code => this._handleExit(child, code));

    try {
      this.port = await this._waitUntilListening(child);
      if (this.child !== child) {
        throw new Error('Native Host exited during startup.');
      }
      this._setStatus('running', `Native Host is listening on 127.0.0.1:${this.port}.`);
      return this._startResult();
    } catch (error) {
      if (this.child === child) {
        try {
          child.kill();
        } catch (killError) {
          this._setStatus('error', `${error.message} Cleanup failed: ${killError.message}`);
          throw new Error(this.detail);
        }
      }
      this.pairingToken = null;
      this.port = null;
      const detail = this.stderrTail
        ? `${error.message} ${this.stderrTail.trim()}`
        : error.message;
      this._setStatus('error', detail);
      throw new Error(detail);
    }
  }

  async _loadOrCreatePairingToken() {
    if (!this.safeStorage.isEncryptionAvailable()) {
      throw new Error('Secure token storage is unavailable on this system.');
    }

    const tokenPath = path.join(this.app.getPath('userData'), 'native', 'pairing-token.bin');
    try {
      const encrypted = await fs.readFile(tokenPath);
      const token = this.safeStorage.decryptString(encrypted);
      if (!TOKEN_PATTERN.test(token)) {
        throw new Error('Stored Native Host pairing token is invalid.');
      }
      return token;
    } catch (error) {
      if (error.code !== 'ENOENT') {
        throw new Error(`Could not read the encrypted Native Host token: ${error.message}`);
      }
    }

    const token = crypto.randomBytes(32).toString('base64url');
    const encrypted = this.safeStorage.encryptString(token);
    await fs.mkdir(path.dirname(tokenPath), { recursive: true });
    const temporaryPath = `${tokenPath}.${crypto.randomBytes(8).toString('hex')}.tmp`;
    await fs.writeFile(temporaryPath, encrypted, { flag: 'wx', mode: 0o600 });
    await fs.rename(temporaryPath, tokenPath);
    return token;
  }

  _waitUntilListening(child) {
    return new Promise((resolve, reject) => {
      let partialLine = '';
      let settled = false;
      const finish = (error, port) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeout);
        child.stdout?.removeListener('data', onData);
        child.removeListener('exit', onExit);
        child.removeListener('error', onError);
        if (error) reject(error);
        else resolve(port);
      };
      const onData = chunk => {
        const lines = `${partialLine}${String(chunk)}`.split(/\r?\n/);
        partialLine = lines.pop().slice(-1024);
        const listeningLine = lines.find(line =>
          line.includes('Listening on ws://127.0.0.1:'));
        if (listeningLine) {
          const port = Number(listeningLine.match(/Listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1]);
          if (Number.isInteger(port) && port > 0 && port <= 65535) {
            finish(null, port);
          } else {
            finish(new Error('Native Host reported an invalid listening port.'));
          }
        }
      };
      const onExit = code => finish(new Error(`Native Host exited during startup (code ${code}).`));
      const onError = error => finish(new Error(`Native Host process error: ${error.message}`));
      const timeout = setTimeout(() => {
        const detail = this.stderrTail ? ` ${this.stderrTail.trim()}` : '';
        finish(new Error(`Native Host startup timed out.${detail}`));
      }, this.startupTimeoutMs);

      child.stdout?.on('data', onData);
      child.once('exit', onExit);
      child.once('error', onError);
    });
  }

  _handleExit(child, code) {
    if (this.child !== child) return;
    this.child = null;
    this.pairingToken = null;
    this.port = null;
    if (this.status === 'starting') return;
    if (this.status === 'stopping') {
      this._setStatus('stopped', 'Native Host stopped.');
    } else {
      this._setStatus('error', `Native Host exited unexpectedly (code ${code}).`);
    }
  }

  _startResult() {
    return { ...this.getStatus(), pairingToken: this.pairingToken, port: this.port };
  }

  _setStatus(status, detail) {
    this.status = status;
    this.detail = detail;
    this.emit('status', this.getStatus());
  }

  async stop() {
    if (this.stopPromise) return this.stopPromise;
    if (this.startPromise) {
      try {
        await this.startPromise;
      } catch {
        return this.getStatus();
      }
    }
    if (!this.child) {
      this.pairingToken = null;
      this.port = null;
      this._setStatus('stopped', 'Native Host is stopped.');
      return this.getStatus();
    }

    const child = this.child;
    this._setStatus('stopping', 'Stopping the Native Host.');
    const stopPromise = this._stopChild(child);
    this.stopPromise = stopPromise;
    try {
      return await stopPromise;
    } finally {
      if (this.stopPromise === stopPromise) this.stopPromise = null;
    }
  }

  async _stopChild(child) {
    try {
      child.postMessage({ type: 'shutdown' });
    } catch (error) {
      this._setStatus('error', `Could not send graceful Native Host shutdown: ${error.message}`);
    }

    let exited = await this._waitForExit(child, SHUTDOWN_TIMEOUT_MS);
    if (!exited && this.child === child) {
      try {
        child.kill();
      } catch (error) {
        this._setStatus('error', `Could not terminate Native Host: ${error.message}`);
        throw error;
      }
      exited = await this._waitForExit(child, 1000);
    }
    if (!exited && this.child === child) {
      const error = new Error('Native Host did not exit after shutdown.');
      this._setStatus('error', error.message);
      throw error;
    }
    if (this.status !== 'stopped') this._setStatus('stopped', 'Native Host stopped.');
    return this.getStatus();
  }

  _waitForExit(child, timeoutMs) {
    if (this.child !== child) return Promise.resolve(true);
    return new Promise(resolve => {
      let settled = false;
      const finish = exited => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        child.removeListener('exit', onExit);
        resolve(exited);
      };
      const onExit = () => finish(true);
      const timer = setTimeout(() => finish(this.child !== child), timeoutMs);
      child.once('exit', onExit);
    });
  }
}

module.exports = { NativeHostManager };
