'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { MicrophonePermissionManager } = require('../microphone-permission');

async function createHarness(t, responses = []) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'hookmic-mic-permission-'));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  const panelPath = path.join(directory, 'panel', 'index.html');
  const panelUrl = pathToFileURL(panelPath).href;
  const webContents = { getURL: () => panelUrl };
  const window = {
    webContents,
    isDestroyed: () => false
  };
  const session = {
    setPermissionRequestHandler(handler) { this.requestHandler = handler; },
    setPermissionCheckHandler(handler) { this.checkHandler = handler; }
  };
  const calls = { dialogs: 0, logs: [], errors: [] };
  const dialog = {
    async showMessageBox(parent, options) {
      assert.equal(parent, window);
      assert.match(options.message, /Allow HOOK MIC PRO/);
      calls.dialogs++;
      return { response: responses.shift() ?? 1 };
    }
  };
  const logger = {
    log: (event, details) => calls.logs.push({ event, details }),
    error: (event, error) => calls.errors.push({ event, error })
  };
  const options = {
    session,
    dialog,
    getWindow: () => window,
    panelPath,
    consentPath: path.join(directory, 'user-data', 'microphone-consent.json'),
    logger
  };
  const manager = new MicrophonePermissionManager(options);
  manager.configure();

  return { calls, manager, options, panelUrl, session, webContents, window };
}

function requestAudio(session, webContents, requestingUrl) {
  return new Promise(resolve => {
    session.requestHandler(
      webContents,
      'media',
      resolve,
      { mediaTypes: ['audio'], requestingUrl }
    );
  });
}

function requestSpeakerSelection(session, webContents, requestingUrl) {
  return new Promise(resolve => {
    session.requestHandler(
      webContents,
      'speaker-selection',
      resolve,
      { requestingUrl }
    );
  });
}

test('microphone permission prompts only on capture request and persists an explicit grant', async t => {
  const harness = await createHarness(t, [0]);
  const { calls, options, session, webContents, panelUrl } = harness;

  assert.equal(calls.dialogs, 0);
  assert.equal(session.checkHandler(webContents, 'media', 'file://'), false);
  assert.equal(await requestAudio(session, webContents, panelUrl), true);
  assert.equal(calls.dialogs, 1);
  assert.equal(session.checkHandler(webContents, 'media', 'file://'), true);
  assert.equal(await requestAudio(session, webContents, panelUrl), true);
  assert.equal(calls.dialogs, 1);

  const restartedSession = {
    setPermissionRequestHandler(handler) { this.requestHandler = handler; },
    setPermissionCheckHandler(handler) { this.checkHandler = handler; }
  };
  const restarted = new MicrophonePermissionManager({
    ...options,
    session: restartedSession,
    dialog: {
      showMessageBox: async () => {
        throw new Error('Stored grant must not show the consent dialog.');
      }
    }
  });
  restarted.configure();
  assert.equal(restartedSession.checkHandler(webContents, 'media', 'file://'), true);
  assert.equal(await requestAudio(restartedSession, webContents, panelUrl), true);
});

test('microphone denial is returned and a later user-initiated retry may ask again', async t => {
  const harness = await createHarness(t, [1, 0]);
  const { calls, session, webContents, panelUrl } = harness;

  assert.equal(await requestAudio(session, webContents, panelUrl), false);
  assert.equal(session.checkHandler(webContents, 'media', 'file://'), false);
  assert.equal(await requestAudio(session, webContents, panelUrl), true);
  assert.equal(calls.dialogs, 2);
});

test('microphone permission handler rejects untrusted frames and non-audio requests', async t => {
  const harness = await createHarness(t);
  const { calls, session, webContents, panelUrl, window } = harness;
  const untrusted = { getURL: () => 'https://untrusted.example/' };

  const untrustedResult = await requestAudio(session, untrusted, untrusted.getURL());
  const videoResult = await new Promise(resolve => {
    session.requestHandler(
      webContents,
      'media',
      resolve,
      { mediaTypes: ['video'], requestingUrl: panelUrl }
    );
  });

  assert.equal(untrustedResult, false);
  assert.equal(videoResult, false);
  assert.equal(calls.dialogs, 0);
  assert.equal(window.isDestroyed(), false);
});

test('speaker selection permission is limited to the trusted Panel session', async t => {
  const harness = await createHarness(t);
  const { session, webContents, panelUrl } = harness;
  const untrusted = { getURL: () => 'https://untrusted.example/' };

  assert.equal(session.checkHandler(webContents, 'speaker-selection', 'file://'), false);
  assert.equal(await requestSpeakerSelection(session, untrusted, untrusted.getURL()), false);
  assert.equal(await requestSpeakerSelection(session, webContents, panelUrl), true);
  assert.equal(session.checkHandler(webContents, 'speaker-selection', 'file://'), true);
});
