// ============================================================
// HOOK MIC PRO — Soundboard Pro
// ============================================================

export class Soundboard {
  constructor(ctx, destStream) {
    this.ctx         = ctx;
    this.destStream  = destStream;
    this.sounds      = this._loadSounds();
    this.activeSources = new Map(); // id → AudioBufferSourceNode
    this.maxConcurrent = 8;
    this._listeners  = {};
  }

  on(event, cb) {
    if (!this._listeners[event]) this._listeners[event] = [];
    this._listeners[event].push(cb);
  }
  emit(event, data) {
    (this._listeners[event] || []).forEach(cb => cb(data));
  }

  updateContext(ctx, destStream) {
    this.ctx        = ctx;
    this.destStream = destStream;
    this.activeSources.clear();
  }

  async importFile(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = async (e) => {
        try {
          const arrayBuffer = e.target.result;
          // Store base64 for persistence
          const base64 = btoa(String.fromCharCode(...new Uint8Array(arrayBuffer)));
          const sound = {
            id:       Date.now().toString(36) + Math.random().toString(36).slice(2),
            name:     file.name.replace(/\.[^.]+$/, ''),
            type:     file.type,
            data:     base64,
            volume:   1.0,
            loop:     false,
            hotkey:   null,
            category: 'Default',
            favorite: false
          };
          this.sounds.push(sound);
          this._saveSounds();
          this.emit('soundAdded', sound);
          resolve(sound);
        } catch (err) { reject(err); }
      };
      reader.readAsArrayBuffer(file);
    });
  }

  async play(id) {
    if (!this.ctx) return;
    if (this.activeSources.size >= this.maxConcurrent) return;

    const sound = this.sounds.find(s => s.id === id);
    if (!sound) return;

    try {
      const binary = atob(sound.data);
      const bytes  = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);

      const audioBuffer = await this.ctx.decodeAudioData(bytes.buffer);
      const source      = this.ctx.createBufferSource();
      const gainNode    = this.ctx.createGain();
      gainNode.gain.value = sound.volume;

      source.buffer = audioBuffer;
      source.loop   = sound.loop;
      source.connect(gainNode);

      // Connect to virtual mic output destination
      if (this.destStream) {
        const dest = this.ctx.createMediaStreamDestination();
        gainNode.connect(dest);
        // Merge with main output via stream
      }
      gainNode.connect(this.ctx.destination);

      source.start();
      this.activeSources.set(id, { source, gainNode });
      this.emit('playing', { id });

      source.onended = () => {
        this.activeSources.delete(id);
        this.emit('stopped', { id });
      };
    } catch (err) {
      console.error('[Soundboard] play error:', err);
    }
  }

  stop(id) {
    const active = this.activeSources.get(id);
    if (active) {
      try { active.source.stop(); } catch {}
      this.activeSources.delete(id);
      this.emit('stopped', { id });
    }
  }

  stopAll() {
    this.activeSources.forEach((active, id) => {
      try { active.source.stop(); } catch {}
      this.emit('stopped', { id });
    });
    this.activeSources.clear();
  }

  setVolume(id, volume) {
    const sound = this.sounds.find(s => s.id === id);
    if (sound) { sound.volume = volume; this._saveSounds(); }
    const active = this.activeSources.get(id);
    if (active) active.gainNode.gain.value = volume;
  }

  setLoop(id, loop) {
    const sound = this.sounds.find(s => s.id === id);
    if (sound) { sound.loop = loop; this._saveSounds(); }
    const active = this.activeSources.get(id);
    if (active) active.source.loop = loop;
  }

  delete(id) {
    this.stop(id);
    this.sounds = this.sounds.filter(s => s.id !== id);
    this._saveSounds();
    this.emit('soundDeleted', { id });
  }

  rename(id, name) {
    const sound = this.sounds.find(s => s.id === id);
    if (sound) { sound.name = name; this._saveSounds(); }
  }

  setHotkey(id, hotkey) {
    const sound = this.sounds.find(s => s.id === id);
    if (sound) { sound.hotkey = hotkey; this._saveSounds(); }
  }

  setFavorite(id, fav) {
    const sound = this.sounds.find(s => s.id === id);
    if (sound) { sound.favorite = fav; this._saveSounds(); }
  }

  setCategory(id, category) {
    const sound = this.sounds.find(s => s.id === id);
    if (sound) { sound.category = category; this._saveSounds(); }
  }

  getAll()     { return this.sounds; }
  getActive()  { return [...this.activeSources.keys()]; }

  _loadSounds() {
    try {
      return JSON.parse(localStorage.getItem('hookmic_sounds') || '[]');
    } catch { return []; }
  }

  _saveSounds() {
    try {
      localStorage.setItem('hookmic_sounds', JSON.stringify(this.sounds));
    } catch { console.warn('[Soundboard] storage quota exceeded'); }
  }
}
