// ============================================================
// HOOK MIC PRO — Background Service Worker
// ============================================================

let panelWindowId = null;

chrome.action.onClicked.addListener(async (tab) => {
  if (panelWindowId !== null) {
    try {
      await chrome.windows.update(panelWindowId, { focused: true });
      return;
    } catch {
      panelWindowId = null;
    }
  }
  const win = await chrome.windows.create({
    url: chrome.runtime.getURL('panel/index.html'),
    type: 'popup',
    width: 1100,
    height: 750,
    focused: true
  });
  panelWindowId = win.id;
});

chrome.windows.onRemoved.addListener((windowId) => {
  if (windowId === panelWindowId) panelWindowId = null;
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg.type === 'GET_PANEL_STATE') {
    sendResponse({ panelOpen: panelWindowId !== null });
  }
  if (msg.type === 'OPEN_PANEL') {
    chrome.action.onClicked.dispatch({});
  }
});
