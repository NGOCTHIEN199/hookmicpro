// ============================================================
// HOOK MIC PRO — Hotkey System
// ============================================================

export class HotkeySystem {
  constructor() {
    this._bindings  = this._load();
    this._listeners = {};
    this._capturing = false;
    this._captureCallback = null;
    this._keyDownHandler = null;
    this._init();
  }

  on(event, cb) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(cb);
    return () => {
      const listeners = this._listeners[event];
      if (!listeners) return;
      const index = listeners.indexOf(cb);
      if (index !== -1) listeners.splice(index, 1);
    };
  }
  emit(event, data) {
    [...(this._listeners[event] || [])].forEach(cb => cb(data));
  }

  _init() {
    if (this._keyDownHandler) return;
    this._keyDownHandler = e => {
      if (this._capturing) {
        e.preventDefault();
        const combo = this._comboFromEvent(e);
        if (combo && this._captureCallback) {
          this._captureCallback(combo);
          this._capturing = false;
          this._captureCallback = null;
        }
        return;
      }
      const combo = this._comboFromEvent(e);
      if (!combo) return;
      const action = this._bindings[combo];
      if (action && action !== 'toggle_panel') {
        e.preventDefault();
        this.emit('action', { action, combo });
      }
    };
    document.addEventListener('keydown', this._keyDownHandler);
  }

  dispose() {
    if (this._keyDownHandler) {
      document.removeEventListener('keydown', this._keyDownHandler);
      this._keyDownHandler = null;
    }
    this._capturing = false;
    this._captureCallback = null;
    this._listeners = {};
  }

  _comboFromEvent(e) {
    if (['Control','Alt','Shift','Meta'].includes(e.key)) return null;
    const parts = [];
    if (e.ctrlKey)  parts.push('Ctrl');
    if (e.altKey)   parts.push('Alt');
    if (e.shiftKey) parts.push('Shift');
    parts.push(e.key.length === 1 ? e.key.toUpperCase() : e.key);
    return parts.join('+');
  }

  captureNext(cb) {
    this._capturing       = true;
    this._captureCallback = cb;
  }

  bind(combo, action) {
    // Check conflicts
    for (const [existingCombo, existingAction] of Object.entries(this._bindings)) {
      if (existingCombo === combo && existingAction !== action) {
        return { conflict: existingAction };
      }
    }
    this._bindings[combo] = action;
    this._save();
    return { ok: true };
  }

  unbind(combo) {
    delete this._bindings[combo];
    this._save();
  }

  unbindAction(action) {
    for (const combo of Object.keys(this._bindings)) {
      if (this._bindings[combo] === action) delete this._bindings[combo];
    }
    this._save();
  }

  getBindings() { return { ...this._bindings }; }
  getForAction(action) {
    return Object.entries(this._bindings)
      .filter(([,a]) => a === action)
      .map(([c]) => c);
  }

  _load() {
    try {
      return JSON.parse(localStorage.getItem('hookmic_hotkeys') || '{}');
    } catch { return {}; }
  }

  _save() {
    localStorage.setItem('hookmic_hotkeys', JSON.stringify(this._bindings));
  }
}

export const HOTKEY_ACTIONS = [
  { id: 'toggle_engine',       label: 'Toggle Engine On/Off'    },
  { id: 'toggle_mute',         label: 'Mute / Unmute Mic'       },
  { id: 'toggle_voice_changer',label: 'Toggle Voice Changer'    },
  { id: 'toggle_monitor',      label: 'Toggle Mic Monitor'      },
  { id: 'preset_next',         label: 'Next Voice Preset'       },
  { id: 'preset_prev',         label: 'Previous Voice Preset'   },
  { id: 'stop_all_sounds',     label: 'Stop All Sounds'         },
  { id: 'toggle_panel',        label: 'Open/Close Panel'        }
];
