export function syncMuteControls(muted, { checkbox, icon, label }) {
  if (typeof muted !== 'boolean') {
    throw new TypeError('Mute state must be a boolean.');
  }
  if (!checkbox || !icon || !label) {
    throw new TypeError('Mute controls are required.');
  }

  checkbox.checked = muted;
  icon.innerHTML = `<use href="#icon-${muted ? 'volume' : 'volume-x'}"></use>`;
  label.textContent = muted ? 'UNMUTE' : 'MUTE';
}
