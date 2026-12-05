// ============================================================
// HOOK MIC PRO — Content Script
// ============================================================
(function () {
  'use strict';
  // Relay hotkey events from page to panel
  document.addEventListener('keydown', (e) => {
    chrome.runtime.sendMessage({
      type: 'HOTKEY_EVENT',
      key: e.key,
      code: e.code,
      ctrl: e.ctrlKey,
      shift: e.shiftKey,
      alt: e.altKey
    }).catch(() => {});
  });
})();
