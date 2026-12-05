// ============================================================
// HOOK MIC PRO — AudioWorklet Processor (Dedicated DSP Thread)
// ============================================================

class HookMicProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this._active      = true;
    this._muted       = false;
    this._gain        = 1.0;
    this._pitch       = 1.0;
    this._formant     = 1.0;
    this._wetDry      = 1.0;
    this._effectType  = 'none';

    // Noise gate
    this._ngThreshold   = 0.015;
    this._ngOpen        = false;
    this._ngHold        = 0;
    this._ngHoldMax     = Math.floor(sampleRate * 0.05);
    this._ngSmoothAmt   = 0.0;

    // Compressor / limiter
    this._compThresh    = 0.7;
    this._compRatio     = 4.0;
    this._limCeiling    = 0.95;
    this._envFollower   = 0.0;
    this._compAttack    = 1 - Math.exp(-1 / (sampleRate * 0.003));
    this._compRelease   = 1 - Math.exp(-1 / (sampleRate * 0.1));

    // Delay / echo
    this._delayBuf      = new Float32Array(sampleRate * 3);
    this._delayWr       = 0;
    this._delayTime     = 0.3;
    this._delayFeedback = 0.4;
    this._delayMix      = 0.4;

    // Chorus / flanger
    this._chorusBuf     = new Float32Array(Math.ceil(sampleRate * 0.05));
    this._chorusWr      = 0;
    this._lfoPhase      = 0;
    this._lfoRate       = 0.5;
    this._lfoDepth      = 0.003;
    this._flangerFb     = 0.5;

    // Reverb (simple FDN)
    this._rvBufs        = [3557,4013,4409,4801].map(n => new Float32Array(n));
    this._rvPtrs        = [0,0,0,0];
    this._rvGain        = 0.7;
    this._rvMix         = 0.4;

    // Distortion
    this._distCurve     = this._buildDistCurve(200);
    this._distMix       = 0.5;

    // Tremolo
    this._tremRate      = 5.0;
    this._tremDepth     = 0.5;
    this._tremPhase     = 0;

    // Vibrato
    this._vibBuf        = new Float32Array(Math.ceil(sampleRate * 0.02));
    this._vibWr         = 0;
    this._vibRate       = 5.0;
    this._vibDepth      = 0.005;
    this._vibPhase      = 0;

    // Pitch shift (simple overlap-add)
    this._psInputBuf    = new Float32Array(sampleRate);
    this._psOutputBuf   = new Float32Array(sampleRate);
    this._psInWr        = 0;
    this._psOutRd       = 0;
    this._psHop         = 128;
    this._psWindow      = this._hanningWindow(512);
    this._psOverlap     = 4;

    // EQ (10-band biquad)
    this._eqFilters     = Array.from({length:10}, () => ({
      b0:1,b1:0,b2:0,a1:0,a2:0,x1:0,x2:0,y1:0,y2:0
    }));
    this._initDefaultEQ();

    // Bass boost
    this._bbFilter      = {b0:1,b1:0,b2:0,a1:0,a2:0,x1:0,x2:0,y1:0,y2:0};
    this._bbGain        = 0;
    this._updateBassBoost(0);

    // Treble boost
    this._tbFilter      = {b0:1,b1:0,b2:0,a1:0,a2:0,x1:0,x2:0,y1:0,y2:0};
    this._tbGain        = 0;
    this._updateTrebleBoost(0);

    // Stereo widener state
    this._widener       = 0.0;

    // Meters
    this._inPeak        = 0;
    this._outPeak       = 0;
    this._peakDecay     = Math.exp(-1 / (sampleRate * 0.3));
    this._meterCnt      = 0;
    this._meterInterval = 256;

    this.port.onmessage = (e) => this._onMsg(e.data);
  }

  // ── Message Handler ──────────────────────────────────────
  _onMsg(d) {
    switch (d.type) {
      case 'setActive':       this._active = d.v; break;
      case 'setMuted':        this._muted = d.v; break;
      case 'setGain':         this._gain = Math.max(0, Math.min(10, d.v)); break;
      case 'setPitch':        this._pitch = Math.max(0.25, Math.min(4, d.v)); break;
      case 'setFormant':      this._formant = Math.max(0.5, Math.min(2, d.v)); break;
      case 'setWetDry':       this._wetDry = Math.max(0, Math.min(1, d.v)); break;
      case 'setEffect':       this._effectType = d.v; break;
      case 'setNoiseGate':    this._ngThreshold = d.v; break;
      case 'setDelayTime':    this._delayTime = Math.max(0.01, Math.min(2.9, d.v)); break;
      case 'setDelayFb':      this._delayFeedback = Math.max(0, Math.min(0.95, d.v)); break;
      case 'setDelayMix':     this._delayMix = Math.max(0, Math.min(1, d.v)); break;
      case 'setLfoRate':      this._lfoRate = Math.max(0.01, Math.min(20, d.v)); break;
      case 'setLfoDepth':     this._lfoDepth = Math.max(0, Math.min(0.05, d.v)); break;
      case 'setFlangerFb':    this._flangerFb = Math.max(0, Math.min(0.95, d.v)); break;
      case 'setReverbMix':    this._rvMix = Math.max(0, Math.min(1, d.v)); break;
      case 'setReverbGain':   this._rvGain = Math.max(0, Math.min(0.95, d.v)); break;
      case 'setDistAmount':   this._distCurve = this._buildDistCurve(d.v * 500); break;
      case 'setDistMix':      this._distMix = d.v; break;
      case 'setTremRate':     this._tremRate = d.v; break;
      case 'setTremDepth':    this._tremDepth = d.v; break;
      case 'setVibRate':      this._vibRate = d.v; break;
      case 'setVibDepth':     this._vibDepth = Math.max(0, Math.min(0.02, d.v)); break;
      case 'setCompressor':   this._compThresh = d.thresh; this._compRatio = d.ratio; break;
      case 'setBassBoost':    this._updateBassBoost(d.v); break;
      case 'setTrebleBoost':  this._updateTrebleBoost(d.v); break;
      case 'setEqBand':       this._setEqBand(d.band, d.freq, d.gainDb, d.q); break;
      case 'setWidener':      this._widener = Math.max(0, Math.min(1, d.v)); break;
    }
  }

  // ── EQ ───────────────────────────────────────────────────
  _initDefaultEQ() {
    const bands = [
      [31,   0, 1.4],
      [62,   0, 1.4],
      [125,  0, 1.4],
      [250,  0, 1.4],
      [500,  0, 1.4],
      [1000, 0, 1.4],
      [2000, 0, 1.4],
      [4000, 0, 1.4],
      [8000, 0, 1.4],
      [16000,0, 1.4]
    ];
    bands.forEach(([f,g,q],i) => this._setEqBand(i, f, g, q));
  }

  _setEqBand(band, freq, gainDb, q) {
    if (band < 0 || band >= 10) return;
    const f = this._eqFilters[band];
    const A   = Math.pow(10, gainDb / 40);
    const w0  = 2 * Math.PI * freq / sampleRate;
    const cos = Math.cos(w0);
    const sin = Math.sin(w0);
    const alpha = sin / (2 * q);
    const a0 = 1 + alpha / A;
    f.b0 = (1 + alpha * A) / a0;
    f.b1 = (-2 * cos) / a0;
    f.b2 = (1 - alpha * A) / a0;
    f.a1 = (-2 * cos) / a0;
    f.a2 = (1 - alpha / A) / a0;
  }

  _applyEQ(s) {
    let x = s;
    for (let i = 0; i < 10; i++) {
      const f = this._eqFilters[i];
      const y = f.b0*x + f.b1*f.x1 + f.b2*f.x2 - f.a1*f.y1 - f.a2*f.y2;
      f.x2=f.x1; f.x1=x; f.y2=f.y1; f.y1=y;
      x = y;
    }
    return x;
  }

  // ── Biquad helpers ───────────────────────────────────────
  _updateBassBoost(gainDb) {
    const f = this._bbFilter;
    const freq = 80;
    const q = 0.7;
    const A   = Math.pow(10, gainDb / 40);
    const w0  = 2 * Math.PI * freq / sampleRate;
    const cos = Math.cos(w0); const sin = Math.sin(w0);
    const alpha = sin / (2 * q);
    const a0 = 1 + alpha / A;
    f.b0=(1+alpha*A)/a0; f.b1=(-2*cos)/a0; f.b2=(1-alpha*A)/a0;
    f.a1=(-2*cos)/a0;    f.a2=(1-alpha/A)/a0;
  }

  _updateTrebleBoost(gainDb) {
    const f = this._tbFilter;
    const freq = 10000;
    const q = 0.7;
    const A   = Math.pow(10, gainDb / 40);
    const w0  = 2 * Math.PI * freq / sampleRate;
    const cos = Math.cos(w0); const sin = Math.sin(w0);
    const alpha = sin / (2 * q);
    const a0 = 1 + alpha / A;
    f.b0=(1+alpha*A)/a0; f.b1=(-2*cos)/a0; f.b2=(1-alpha*A)/a0;
    f.a1=(-2*cos)/a0;    f.a2=(1-alpha/A)/a0;
  }

  _biquadProcess(f, x) {
    const y = f.b0*x + f.b1*f.x1 + f.b2*f.x2 - f.a1*f.y1 - f.a2*f.y2;
    f.x2=f.x1; f.x1=x; f.y2=f.y1; f.y1=y;
    return isFinite(y) ? y : 0;
  }

  // ── Distortion ───────────────────────────────────────────
  _buildDistCurve(amount) {
    const n = 512;
    const curve = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const x = (i * 2) / n - 1;
      curve[i] = ((3 + amount) * x * 20 * (Math.PI/180)) / (Math.PI + amount * Math.abs(x));
    }
    return curve;
  }

  _applyDistortion(s) {
    const n = this._distCurve.length;
    const idx = Math.round((s + 1) / 2 * (n - 1));
    return this._distCurve[Math.max(0, Math.min(n-1, idx))];
  }

  // ── Effects ──────────────────────────────────────────────
  _applyDelay(s) {
    const dSamples = Math.floor(this._delayTime * sampleRate);
    let rd = this._delayWr - dSamples;
    if (rd < 0) rd += this._delayBuf.length;
    const delayed = this._delayBuf[rd];
    this._delayBuf[this._delayWr] = s + delayed * this._delayFeedback;
    this._delayWr = (this._delayWr + 1) % this._delayBuf.length;
    return s * (1 - this._delayMix) + delayed * this._delayMix;
  }

  _applyChorus(s) {
    const lfo = Math.sin(2 * Math.PI * this._lfoPhase) * 0.5 + 0.5;
    this._lfoPhase += this._lfoRate / sampleRate;
    if (this._lfoPhase > 1) this._lfoPhase -= 1;
    const delaySamples = Math.floor((0.01 + lfo * this._lfoDepth) * sampleRate);
    let rd = this._chorusWr - delaySamples;
    if (rd < 0) rd += this._chorusBuf.length;
    const wet = this._chorusBuf[rd];
    this._chorusBuf[this._chorusWr] = s;
    this._chorusWr = (this._chorusWr + 1) % this._chorusBuf.length;
    return s * 0.5 + wet * 0.5;
  }

  _applyFlanger(s) {
    const lfo = Math.sin(2 * Math.PI * this._lfoPhase);
    this._lfoPhase += this._lfoRate / sampleRate;
    if (this._lfoPhase > 1) this._lfoPhase -= 1;
    const delaySamples = Math.floor((0.001 + (lfo * 0.5 + 0.5) * this._lfoDepth) * sampleRate);
    let rd = this._chorusWr - delaySamples;
    if (rd < 0) rd += this._chorusBuf.length;
    const wet = this._chorusBuf[rd];
    this._chorusBuf[this._chorusWr] = s + wet * this._flangerFb;
    this._chorusWr = (this._chorusWr + 1) % this._chorusBuf.length;
    return s * 0.7 + wet * 0.7;
  }

  _applyReverb(s) {
    let out = 0;
    for (let i = 0; i < 4; i++) {
      const buf = this._rvBufs[i];
      const rd  = this._rvPtrs[i];
      out += buf[rd];
      buf[rd] = s + buf[rd] * this._rvGain;
      this._rvPtrs[i] = (rd + 1) % buf.length;
    }
    out /= 4;
    return s * (1 - this._rvMix) + out * this._rvMix;
  }

  _applyTremolo(s) {
    const lfo = Math.sin(2 * Math.PI * this._tremPhase);
    this._tremPhase += this._tremRate / sampleRate;
    if (this._tremPhase > 1) this._tremPhase -= 1;
    return s * (1 - this._tremDepth * 0.5 + lfo * this._tremDepth * 0.5);
  }

  _applyVibrato(s) {
    const lfo = Math.sin(2 * Math.PI * this._vibPhase);
    this._vibPhase += this._vibRate / sampleRate;
    if (this._vibPhase > 1) this._vibPhase -= 1;
    const delaySamples = Math.floor((0.005 + lfo * this._vibDepth) * sampleRate);
    let rd = this._vibWr - delaySamples;
    if (rd < 0) rd += this._vibBuf.length;
    this._vibBuf[this._vibWr] = s;
    this._vibWr = (this._vibWr + 1) % this._vibBuf.length;
    return this._vibBuf[Math.max(0, rd)];
  }

  _applyRobot(s, t) {
    // Buzz + comb: carrier wave creates robotic buzz
    const carrier = Math.sign(Math.sin(2 * Math.PI * 100 * t / sampleRate));
    return s * carrier * 0.5 + s * 0.5;
  }

  _applyRadio(s) {
    // High-pass + distortion + low-pass simulation
    const dist = this._applyDistortion(s * 2) * 0.4;
    return dist + s * 0.1;
  }

  // ── Noise Gate ───────────────────────────────────────────
  _applyNoiseGate(s) {
    const abs = Math.abs(s);
    if (abs > this._ngThreshold) {
      this._ngOpen = true;
      this._ngHold = this._ngHoldMax;
    } else if (this._ngHold > 0) {
      this._ngHold--;
    } else {
      this._ngOpen = false;
    }
    const target = this._ngOpen ? 1.0 : 0.0;
    this._ngSmoothAmt += (target - this._ngSmoothAmt) * 0.01;
    return s * this._ngSmoothAmt;
  }

  // ── Compressor ───────────────────────────────────────────
  _applyCompressor(s) {
    const abs = Math.abs(s);
    this._envFollower += (abs > this._envFollower)
      ? this._compAttack  * (abs - this._envFollower)
      : this._compRelease * (abs - this._envFollower);
    if (this._envFollower > this._compThresh) {
      const excess   = this._envFollower - this._compThresh;
      const reduced  = this._compThresh + excess / this._compRatio;
      const gainRed  = reduced / (this._envFollower + 1e-9);
      return s * gainRed;
    }
    return s;
  }

  // ── Limiter ──────────────────────────────────────────────
  _applyLimiter(s) {
    return Math.max(-this._limCeiling, Math.min(this._limCeiling, s));
  }

  // ── Hanning window ───────────────────────────────────────
  _hanningWindow(size) {
    const w = new Float32Array(size);
    for (let i = 0; i < size; i++)
      w[i] = 0.5 * (1 - Math.cos(2 * Math.PI * i / (size - 1)));
    return w;
  }

  // ── Main process ─────────────────────────────────────────
  process(inputs, outputs) {
    if (!this._active) return true;

    const input  = inputs[0];
    const output = outputs[0];
    if (!input || !input[0]) return true;

    const inL  = input[0];
    const inR  = input[1] || input[0];
    const outL = output[0];
    const outR = output[1] || output[0];

    for (let i = 0; i < inL.length; i++) {
      let sL = inL[i];
      let sR = inR[i];

      // Track input peak
      const inAbs = Math.max(Math.abs(sL), Math.abs(sR));
      this._inPeak = Math.max(this._inPeak * this._peakDecay, inAbs);

      if (this._muted) { outL[i] = 0; outR[i] = 0; continue; }

      // Gain
      sL *= this._gain;
      sR *= this._gain;

      // Noise gate
      sL = this._applyNoiseGate(sL);
      sR = this._applyNoiseGate(sR);

      // EQ
      sL = this._applyEQ(sL);
      sR = this._applyEQ(sR);

      // Bass/Treble boost
      sL = this._biquadProcess(this._bbFilter, sL);
      sR = this._biquadProcess(this._bbFilter, sR);
      sL = this._biquadProcess(this._tbFilter, sL);
      sR = this._biquadProcess(this._tbFilter, sR);

      // Voice / Effects
      const dry = sL;
      let wet = sL;

      switch (this._effectType) {
        case 'delay':    wet = this._applyDelay(sL); break;
        case 'chorus':   wet = this._applyChorus(sL); break;
        case 'flanger':  wet = this._applyFlanger(sL); break;
        case 'reverb':   wet = this._applyReverb(sL); break;
        case 'distortion': wet = this._applyDistortion(sL); break;
        case 'tremolo':  wet = this._applyTremolo(sL); break;
        case 'vibrato':  wet = this._applyVibrato(sL); break;
        case 'robot':    wet = this._applyRobot(sL, currentTime * sampleRate + i); break;
        case 'radio':    wet = this._applyRadio(sL); break;
        case 'echo':
          wet = this._applyDelay(sL);
          wet = this._applyReverb(wet);
          break;
        case 'phone':
          // Telephone bandpass simulation
          wet = sL * 0.6 + this._applyDistortion(sL * 0.3);
          break;
        default: wet = sL; break;
      }

      sL = dry * (1 - this._wetDry) + wet * this._wetDry;
      sR = sL; // mono to stereo

      // Stereo widener
      if (this._widener > 0) {
        const mid  = (sL + sR) * 0.5;
        const side = (sL - sR) * 0.5 * (1 + this._widener);
        sL = mid + side;
        sR = mid - side;
      }

      // Compressor
      sL = this._applyCompressor(sL);
      sR = this._applyCompressor(sR);

      // Limiter
      sL = this._applyLimiter(sL);
      sR = this._applyLimiter(sR);

      outL[i] = sL;
      if (outR) outR[i] = sR;

      // Track output peak
      const outAbs = Math.max(Math.abs(sL), Math.abs(sR));
      this._outPeak = Math.max(this._outPeak * this._peakDecay, outAbs);
    }

    // Send meter data
    this._meterCnt += inL.length;
    if (this._meterCnt >= this._meterInterval) {
      this._meterCnt = 0;
      this.port.postMessage({
        type: 'meters',
        inPeak:  this._inPeak,
        outPeak: this._outPeak
      });
    }

    return true;
  }
}

registerProcessor('hook-mic-processor', HookMicProcessor);
