// ============================================================
// HOOK MIC PRO — Voice Changer Preset Definitions
// ============================================================

export const VOICE_PRESETS = {
  none: {
    label: 'Original',
    icon: 'mic',
    settings: {
      pitch: 1.0, formant: 1.0, effectType: 'none', wetDry: 0,
      gain: 1.0, bassBoost: 0, trebleBoost: 0
    }
  },
  deep: {
    label: 'Deep Voice',
    icon: 'wave',
    settings: {
      pitch: 0.6, formant: 0.8, effectType: 'reverb',
      wetDry: 0.3, reverbMix: 0.3, bassBoost: 8, trebleBoost: -3
    }
  },
  highPitch: {
    label: 'High Pitch',
    icon: 'activity',
    settings: {
      pitch: 1.8, formant: 1.5, effectType: 'none',
      wetDry: 0, trebleBoost: 4, bassBoost: -2
    }
  },
  robot: {
    label: 'Robot',
    icon: 'activity',
    settings: {
      pitch: 1.0, formant: 1.0, effectType: 'robot',
      wetDry: 0.9, distAmount: 0.3, bassBoost: 2
    }
  },
  demon: {
    label: 'Demon Voice',
    icon: 'wave',
    settings: {
      pitch: 0.4, formant: 0.6, effectType: 'distortion',
      wetDry: 0.5, distAmount: 0.7, reverbMix: 0.5,
      bassBoost: 10, trebleBoost: -5
    }
  },
  chipmunk: {
    label: 'Chipmunk',
    icon: 'activity',
    settings: {
      pitch: 2.0, formant: 2.0, effectType: 'none',
      wetDry: 0, trebleBoost: 6, bassBoost: -4
    }
  },
  radio: {
    label: 'Radio Voice',
    icon: 'activity',
    settings: {
      pitch: 1.0, formant: 1.0, effectType: 'radio',
      wetDry: 0.8, distAmount: 0.2, bassBoost: -6, trebleBoost: 2
    }
  },
  telephone: {
    label: 'Telephone',
    icon: 'link',
    settings: {
      pitch: 1.0, formant: 1.1, effectType: 'phone',
      wetDry: 0.9, bassBoost: -8, trebleBoost: -4
    }
  },
  alien: {
    label: 'Alien Voice',
    icon: 'wave',
    settings: {
      pitch: 1.3, formant: 1.6, effectType: 'chorus',
      wetDry: 0.8, lfoRate: 3, lfoDepth: 0.01, trebleBoost: 3
    }
  },
  monster: {
    label: 'Monster',
    icon: 'wave',
    settings: {
      pitch: 0.5, formant: 0.7, effectType: 'distortion',
      wetDry: 0.6, distAmount: 0.5, reverbMix: 0.6,
      bassBoost: 12, tremDepth: 0.2, tremRate: 3
    }
  },
  female: {
    label: 'Female-style',
    icon: 'mic',
    settings: {
      pitch: 1.4, formant: 1.3, effectType: 'none',
      wetDry: 0, trebleBoost: 2, bassBoost: -1
    }
  },
  male: {
    label: 'Male-style',
    icon: 'mic',
    settings: {
      pitch: 0.75, formant: 0.85, effectType: 'none',
      wetDry: 0, bassBoost: 4, trebleBoost: -1
    }
  },
  child: {
    label: 'Child-like',
    icon: 'mic',
    settings: {
      pitch: 1.7, formant: 1.8, effectType: 'none',
      wetDry: 0, trebleBoost: 5, bassBoost: -3
    }
  },
  echo: {
    label: 'Echo Chamber',
    icon: 'wave',
    settings: {
      pitch: 1.0, formant: 1.0, effectType: 'echo',
      wetDry: 0.7, delayTime: 0.4, delayFb: 0.6, reverbMix: 0.5
    }
  },
  ghost: {
    label: 'Ghost',
    icon: 'wave',
    settings: {
      pitch: 0.85, formant: 0.9, effectType: 'reverb',
      wetDry: 0.8, reverbMix: 0.9, reverbGain: 0.9, widener: 0.8
    }
  }
};

export class VoiceChanger {
  constructor(engine) {
    this.engine      = engine;
    this.activeKey   = 'none';
    this.customPresets = this._loadCustomPresets();
  }

  apply(key) {
    const preset = VOICE_PRESETS[key] || this.customPresets[key];
    if (!preset) return;
    this.activeKey = key;
    Object.entries(preset.settings).forEach(([k, v]) => {
      this.engine.set(k, v);
    });
  }

  getPresets() {
    return { ...VOICE_PRESETS, ...this.customPresets };
  }

  saveCustomPreset(key, label, settings) {
    this.customPresets[key] = { label, icon: 'star', settings };
    this._saveCustomPresets();
  }

  deleteCustomPreset(key) {
    delete this.customPresets[key];
    this._saveCustomPresets();
  }

  _loadCustomPresets() {
    try {
      return JSON.parse(localStorage.getItem('hookmic_custom_presets') || '{}');
    } catch { return {}; }
  }

  _saveCustomPresets() {
    localStorage.setItem('hookmic_custom_presets', JSON.stringify(this.customPresets));
  }
}
