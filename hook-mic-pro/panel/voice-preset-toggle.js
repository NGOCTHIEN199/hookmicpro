export class VoicePresetToggle {
  constructor(onChange = () => {}) {
    this.activeKey = 'none';
    this.lastEnabledKey = 'none';
    this.onChange = onChange;
  }

  setActive(key) {
    if (typeof key !== 'string' || !key) {
      throw new TypeError('Voice preset key must be a non-empty string.');
    }
    this.activeKey = key;
    if (key !== 'none') this.lastEnabledKey = key;
    this.onChange(key);
    return key;
  }

  toggle() {
    if (this.activeKey !== 'none') return this.setActive('none');
    if (this.lastEnabledKey === 'none') return null;
    return this.setActive(this.lastEnabledKey);
  }
}
