'use strict';

const fs = require('node:fs');
const path = require('node:path');

const REDACTED = '[REDACTED]';
const SECRET_KEY_PATTERN = /token|password|credential|pcm|samples|audioBuffer/i;
const TOKEN_VALUE_PATTERN = /[A-Za-z0-9_-]{43}/g;
const MAX_STRING_LENGTH = 16000;

function sanitize(value, key = '') {
  if (SECRET_KEY_PATTERN.test(key)) return REDACTED;
  if (typeof value === 'string') {
    return value.slice(0, MAX_STRING_LENGTH).replace(TOKEN_VALUE_PATTERN, REDACTED);
  }
  if (value instanceof Error) {
    return {
      name: sanitize(value.name),
      message: sanitize(value.message),
      stack: sanitize(value.stack || '')
    };
  }
  if (Array.isArray(value)) return value.slice(0, 100).map(item => sanitize(item));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).slice(0, 100)
      .map(([entryKey, entryValue]) => [entryKey, sanitize(entryValue, entryKey)]));
  }
  if (typeof value === 'number' || typeof value === 'boolean' || value === null) {
    return value;
  }
  return value === undefined ? null : sanitize(String(value));
}

class StartupLogger {
  constructor(userDataPath, { fileSystem = fs, clock = () => new Date() } = {}) {
    if (typeof userDataPath !== 'string' || !path.isAbsolute(userDataPath)) {
      throw new TypeError('StartupLogger requires an absolute Electron userData path.');
    }
    this.filePath = path.join(userDataPath, 'startup.log');
    this.fileSystem = fileSystem;
    this.clock = clock;
  }

  log(event, details = {}) {
    const record = sanitize({
      timestamp: this.clock().toISOString(),
      event,
      details
    });
    try {
      this.fileSystem.mkdirSync(path.dirname(this.filePath), { recursive: true });
      this.fileSystem.appendFileSync(this.filePath, `${JSON.stringify(record)}\n`, 'utf8');
      return true;
    } catch (error) {
      const message = sanitize(error.message || String(error));
      console.error(`[StartupDiagnostics] Could not write ${this.filePath}: ${message}`);
      return false;
    }
  }

  error(event, error, details = {}) {
    const normalized = error instanceof Error ? error : new Error(String(error));
    return this.log(event, {
      ...details,
      error: {
        name: normalized.name,
        message: normalized.message,
        stack: normalized.stack || ''
      }
    });
  }
}

module.exports = { StartupLogger };
