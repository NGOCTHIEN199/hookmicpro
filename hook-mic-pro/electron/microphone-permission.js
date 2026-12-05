'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { fileURLToPath } = require('node:url');

function isPanelFileUrl(url, panelPath) {
  try {
    return new URL(url).protocol === 'file:' &&
      path.resolve(fileURLToPath(url)) === path.resolve(panelPath);
  } catch {
    return false;
  }
}

class MicrophonePermissionManager {
  constructor({ session, dialog, getWindow, panelPath, consentPath, logger }) {
    if (!session || typeof session.setPermissionRequestHandler !== 'function' ||
        typeof session.setPermissionCheckHandler !== 'function' ||
        !dialog || typeof dialog.showMessageBox !== 'function' ||
        typeof getWindow !== 'function' || !panelPath || !consentPath ||
        !logger || typeof logger.log !== 'function' || typeof logger.error !== 'function') {
      throw new TypeError('MicrophonePermissionManager requires Session, dialog, trusted window, paths, and logger.');
    }

    this.session = session;
    this.dialog = dialog;
    this.getWindow = getWindow;
    this.panelPath = panelPath;
    this.consentPath = consentPath;
    this.logger = logger;
    this.granted = this._readGrant();
    this.lastDecision = this.granted ? 'granted' : 'prompt';
    this.speakerSelectionGranted = false;
    this.pendingConsent = null;
  }

  getStatus() {
    return this.granted ? 'granted' : this.lastDecision;
  }

  configure() {
    this.session.setPermissionCheckHandler((webContents, permission, requestingOrigin) => {
      const trustedPanel = requestingOrigin === 'file://' &&
        this._isTrusted(webContents, webContents?.getURL?.());
      if (permission === 'speaker-selection') {
        return trustedPanel && this.speakerSelectionGranted;
      }
      return permission === 'media' && trustedPanel && this.granted;
    });

    this.session.setPermissionRequestHandler((webContents, permission, callback, details) => {
      const requestingUrl = details?.requestingUrl || webContents?.getURL?.();
      if (permission === 'speaker-selection' &&
          this._isTrusted(webContents, requestingUrl)) {
        this.speakerSelectionGranted = true;
        this.logger.log('speaker-selection-permission-granted', {
          trustedPanel: true,
          prompt: 'user-selected output device'
        });
        this._respond(callback, true);
        return;
      }

      const mediaTypes = Array.isArray(details?.mediaTypes) ? details.mediaTypes : [];
      const audioOnly = mediaTypes.includes('audio') &&
        mediaTypes.every(mediaType => mediaType === 'audio');
      if (permission !== 'media' || !audioOnly ||
          !this._isTrusted(webContents, requestingUrl)) {
        this.logger.log('microphone-permission-request-rejected', {
          permission,
          audioOnly,
          trustedPanel: false
        });
        this._respond(callback, false);
        return;
      }

      if (this.granted) {
        this._respond(callback, true);
        return;
      }

      this._requestConsent().then(
        allowed => this._respond(callback, allowed),
        error => {
          this.logger.error('microphone-consent-dialog-failed', error);
          this._respond(callback, false);
        }
      );
    });

    this.logger.log('microphone-permission-handlers-configured', {
      consentSaved: this.granted,
      prompt: 'first user-initiated audio capture'
    });
  }

  _isTrusted(webContents, requestingUrl) {
    const window = this.getWindow();
    if (!window || window.isDestroyed?.() ||
        webContents !== window.webContents) return false;
    const panelUrl = webContents.getURL?.();
    return isPanelFileUrl(panelUrl, this.panelPath) &&
      isPanelFileUrl(requestingUrl || panelUrl, this.panelPath);
  }

  _respond(callback, allowed) {
    try {
      callback(allowed);
    } catch (error) {
      this.logger.error('microphone-permission-callback-failed', error);
    }
  }

  _requestConsent() {
    if (!this.pendingConsent) {
      const pending = this._showConsentDialog();
      this.pendingConsent = pending;
      pending.then(
        () => { if (this.pendingConsent === pending) this.pendingConsent = null; },
        () => { if (this.pendingConsent === pending) this.pendingConsent = null; }
      );
    }
    return this.pendingConsent;
  }

  async _showConsentDialog() {
    const window = this.getWindow();
    if (!window || window.isDestroyed?.()) return false;

    this.lastDecision = 'prompt';
    const { response } = await this.dialog.showMessageBox(window, {
      type: 'question',
      title: 'Microphone access',
      message: 'Allow HOOK MIC PRO to access your microphone?',
      detail: 'Microphone capture starts only after you choose Start. Windows desktop-app privacy settings may also block access.',
      buttons: ['Allow', "Don't allow"],
      defaultId: 1,
      cancelId: 1,
      noLink: true
    });
    const allowed = response === 0;
    this.lastDecision = allowed ? 'granted' : 'denied';
    this.logger.log('microphone-permission-consent', { allowed });
    if (!allowed) return false;

    this.granted = true;
    try {
      await fs.promises.mkdir(path.dirname(this.consentPath), { recursive: true });
      await fs.promises.writeFile(
        this.consentPath,
        JSON.stringify({ version: 1, microphone: 'granted' }),
        { encoding: 'utf8' }
      );
    } catch (error) {
      this.logger.error('microphone-consent-persist-failed', error);
    }
    return true;
  }

  _readGrant() {
    try {
      const stored = JSON.parse(fs.readFileSync(this.consentPath, 'utf8'));
      return stored?.version === 1 && stored.microphone === 'granted';
    } catch (error) {
      if (error.code !== 'ENOENT') {
        this.logger.error('microphone-consent-read-failed', error);
      }
      return false;
    }
  }
}

module.exports = { MicrophonePermissionManager, isPanelFileUrl };
