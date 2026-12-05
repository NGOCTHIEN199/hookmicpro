document.getElementById('open').addEventListener('click', () => {
  chrome.runtime.sendMessage({ type: 'OPEN_PANEL' });
  window.close();
});
