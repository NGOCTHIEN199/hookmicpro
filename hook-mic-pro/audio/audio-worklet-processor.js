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
    this._formantCurrent = 1.0;
    this._formantApplied = 1.0;
    this._wetDry      = 1.0;
    this._effectType  = 'none';
    this._distAmount  = 0.4;
    this._bridgeEnabled = false;
    this._bridgeFramesPerPacket = 1024;
    this._bridgeFrameCount = 0;
    this._bridgeBuffer = new Float32Array(this._bridgeFramesPerPacket * 2);
    this._bridgeSequence = 0;
    this._bridgeDspMs = 0;
    this._bridgePacketReady = false;

    // Per-channel state keeps filters, envelopes, and time-based effects isolated.
    this._channels = [this._createChannelState(), this._createChannelState()];
    this._eqBands = Array.from({ length: 10 }, () => ({ freq: 0, gainDb: 0, q: 1 }));

    // Noise gate
    this._ngThreshold   = 0.015;
    this._ngHoldMax     = Math.floor(sampleRate * 0.05);

    // Compressor / limiter
    this._compThresh    = 0.7;
    this._compRatio     = 4.0;
    this._limCeiling    = 0.95;
    this._compAttack    = 1 - Math.exp(-1 / (sampleRate * 0.003));
    this._compRelease   = 1 - Math.exp(-1 / (sampleRate * 0.1));

    // Delay / echo
    this._delayTime     = 0.3;
    this._delayFeedback = 0.4;
    this._delayMix      = 0.4;

    // Chorus / flanger
    this._lfoRate       = 0.5;
    this._lfoDepth      = 0.003;
    this._flangerFb     = 0.5;

    // Reverb (simple FDN)
    this._rvGain        = 0.7;
    this._rvMix         = 0.4;

    // Distortion
    this._distCurve     = this._buildDistCurve(200);
    this._distMix       = 0.5;

    // Tremolo
    this._tremRate      = 5.0;
    this._tremDepth     = 0.5;

    // Vibrato
    this._vibRate       = 5.0;
    this._vibDepth      = 0.005;

    // EQ (10-band biquad)
    this._initDefaultEQ();

    // Bass boost
    this._bbGain        = 0;
    this._updateBassBoost(0);

    // Treble boost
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
    this._meterInputPeaks = [0, 0];
    this._meterOutputPeaks = [0, 0];
    this._meterInputSquares = [0, 0];
    this._meterOutputSquares = [0, 0];
    this._meterGainPeaks = [0, 0];
    this._meterGainSquares = [0, 0];
    this._meterGatePeaks = [0, 0];
    this._meterGateSquares = [0, 0];
    this._meterPreLimiterPeaks = [0, 0];
    this._meterPreLimiterSquares = [0, 0];
    this._inputClippedSamples = 0;
    this._limiterHits = 0;

    this.port.onmessage = (e) => this._onMsg(e.data);
  }

  _createBiquadState() {
    return { b0:1,b1:0,b2:0,a1:0,a2:0,x1:0,x2:0,y1:0,y2:0 };
  }

  _createChannelState() {
    return {
      gate: { open:false, hold:0, smooth:0 },
      compressorEnvelope: 0,
      eqFilters: Array.from({ length: 10 }, () => this._createBiquadState()),
      bassFilter: this._createBiquadState(),
      trebleFilter: this._createBiquadState(),
      formantFilters: Array.from({ length: 6 }, () => this._createBiquadState()),
      delayBuffer: new Float32Array(Math.ceil(sampleRate * 3)),
      delayWrite: 0,
      chorusBuffer: new Float32Array(Math.ceil(sampleRate * 0.075)),
      chorusWrite: 0,
      reverbBuffers: [3557,4013,4409,4801].map(n => new Float32Array(n)),
      reverbPointers: [0,0,0,0],
      lfoPhase: 0,
      tremoloPhase: 0,
      vibratoBuffer: new Float32Array(Math.ceil(sampleRate * 0.03)),
      vibratoWrite: 0,
      vibratoPhase: 0,
      pitch: {
        buffer: new Float32Array(Math.ceil(sampleRate * 0.06)),
        write: 0,
        phaseA: 0,
        phaseB: 0.5,
        smoothed: 1,
        mix: 0
      }
    };
  }

  // ── Message Handler ──────────────────────────────────────
  _onMsg(d) {
    switch (d.type) {
      case 'setActive':       this._active = d.v; break;
      case 'setBridgeEnabled':
        this._bridgeEnabled = d.enabled === true;
        if (!this._bridgeEnabled) {
          this._bridgeFrameCount = 0;
          this._bridgeDspMs = 0;
          this._bridgePacketReady = false;
        }
        break;
      case 'setMuted':        this._muted = d.v; break;
      case 'setGain':         this._gain = Math.max(0, Math.min(10, d.v)); break;
      case 'setPitch':        this._pitch = Math.max(0.25, Math.min(4, d.v)); break;
      case 'setFormant':
        this._formant = Math.max(0.5, Math.min(2, d.v));
        break;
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
      case 'setDistAmount':
        this._distAmount = d.v;
        this._distCurve = this._buildDistCurve(d.v * 500);
        break;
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
      case 'getDiagnostics':
        this.port.postMessage({
          type: 'dspDiagnostics',
          settings: {
            muted: this._muted,
            gain: this._gain,
            noiseGateThreshold: this._ngThreshold,
            compressorThreshold: this._compThresh,
            compressorRatio: this._compRatio,
            effectType: this._effectType,
            wetDry: this._wetDry,
            pitch: this._pitch,
            formant: this._formant,
            delay: {
              time: this._delayTime,
              feedback: this._delayFeedback,
              mix: this._delayMix
            },
            chorus: { rate: this._lfoRate, depth: this._lfoDepth },
            flanger: { feedback: this._flangerFb },
            reverb: { gain: this._rvGain, mix: this._rvMix },
            distortion: { amount: this._distAmount, mix: this._distMix },
            tremolo: { rate: this._tremRate, depth: this._tremDepth },
            vibrato: { rate: this._vibRate, depth: this._vibDepth },
            bassBoostDb: this._bbGain,
            trebleBoostDb: this._tbGain,
            widener: this._widener,
            eqBands: this._eqBands.map(band => ({ ...band }))
          }
        });
        break;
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
    this._eqBands[band] = { freq, gainDb, q };
    this._channels.forEach(channel => {
      this._setBiquad(channel.eqFilters[band], freq, gainDb, q);
    });
  }

  _setBiquad(filter, freq, gainDb, q) {
    const f = filter;
    freq = Math.max(10, Math.min(sampleRate * 0.49, freq));
    q = Math.max(0.1, q);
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

  _updateFormantFilters(ratio = this._formantCurrent) {
    // Broad fixed formant bands approximate vocal-tract envelope shifting;
    // this is not speaker-specific LPC formant tracking.
    const baseFormants = [500, 1500, 2500];
    const strength = Math.min(1, Math.abs(Math.log2(ratio)));
    this._channels.forEach(channel => {
      baseFormants.forEach((base, index) => {
        const source = base;
        const target = Math.max(120, Math.min(sampleRate * 0.42, base * ratio));
        this._setBiquad(channel.formantFilters[index * 2], source, -6 * strength, 1.1);
        this._setBiquad(channel.formantFilters[index * 2 + 1], target, 6 * strength, 1.1);
      });
    });
    this._formantApplied = ratio;
  }

  _applyFormant(s, channel) {
    if (Math.abs(this._formantCurrent - 1) < 0.001) return s;
    for (let i = 0; i < channel.formantFilters.length; i++) {
      s = this._biquadProcess(channel.formantFilters[i], s);
    }
    return s;
  }

  _applyEQ(s, channel) {
    let x = s;
    for (let i = 0; i < 10; i++) {
      const f = channel.eqFilters[i];
      const y = f.b0*x + f.b1*f.x1 + f.b2*f.x2 - f.a1*f.y1 - f.a2*f.y2;
      f.x2=f.x1; f.x1=x; f.y2=f.y1; f.y1=y;
      x = y;
    }
    return x;
  }

  // ── Biquad helpers ───────────────────────────────────────
  _updateBassBoost(gainDb) {
    this._channels.forEach(channel => this._setBiquad(channel.bassFilter, 80, gainDb, 0.7));
  }

  _updateTrebleBoost(gainDb) {
    this._channels.forEach(channel => this._setBiquad(channel.trebleFilter, 10000, gainDb, 0.7));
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
  _applyDelay(s, channel) {
    const dSamples = Math.floor(this._delayTime * sampleRate);
    let rd = channel.delayWrite - dSamples;
    if (rd < 0) rd += channel.delayBuffer.length;
    const delayed = channel.delayBuffer[rd];
    channel.delayBuffer[channel.delayWrite] = s + delayed * this._delayFeedback;
    channel.delayWrite = (channel.delayWrite + 1) % channel.delayBuffer.length;
    return s * (1 - this._delayMix) + delayed * this._delayMix;
  }

  _applyChorus(s, channel) {
    const lfo = Math.sin(2 * Math.PI * channel.lfoPhase) * 0.5 + 0.5;
    channel.lfoPhase = (channel.lfoPhase + this._lfoRate / sampleRate) % 1;
    const delaySamples = Math.floor((0.01 + lfo * this._lfoDepth) * sampleRate);
    const boundedDelay = Math.min(channel.chorusBuffer.length - 1, delaySamples);
    let rd = channel.chorusWrite - boundedDelay;
    if (rd < 0) rd += channel.chorusBuffer.length;
    const wet = channel.chorusBuffer[rd];
    channel.chorusBuffer[channel.chorusWrite] = s;
    channel.chorusWrite = (channel.chorusWrite + 1) % channel.chorusBuffer.length;
    return s * 0.5 + wet * 0.5;
  }

  _applyFlanger(s, channel) {
    const lfo = Math.sin(2 * Math.PI * channel.lfoPhase);
    channel.lfoPhase = (channel.lfoPhase + this._lfoRate / sampleRate) % 1;
    const delaySamples = Math.floor((0.001 + (lfo * 0.5 + 0.5) * this._lfoDepth) * sampleRate);
    const boundedDelay = Math.min(channel.chorusBuffer.length - 1, delaySamples);
    let rd = channel.chorusWrite - boundedDelay;
    if (rd < 0) rd += channel.chorusBuffer.length;
    const wet = channel.chorusBuffer[rd];
    channel.chorusBuffer[channel.chorusWrite] = s + wet * this._flangerFb;
    channel.chorusWrite = (channel.chorusWrite + 1) % channel.chorusBuffer.length;
    return s * 0.7 + wet * 0.7;
  }

  _applyReverb(s, channel) {
    let out = 0;
    for (let i = 0; i < 4; i++) {
      const buf = channel.reverbBuffers[i];
      const rd  = channel.reverbPointers[i];
      out += buf[rd];
      buf[rd] = s + buf[rd] * this._rvGain;
      channel.reverbPointers[i] = (rd + 1) % buf.length;
    }
    out /= 4;
    return s * (1 - this._rvMix) + out * this._rvMix;
  }

  _applyTremolo(s, channel) {
    const lfo = Math.sin(2 * Math.PI * channel.tremoloPhase);
    channel.tremoloPhase = (channel.tremoloPhase + this._tremRate / sampleRate) % 1;
    return s * (1 - this._tremDepth * 0.5 + lfo * this._tremDepth * 0.5);
  }

  _applyVibrato(s, channel) {
    const lfo = Math.sin(2 * Math.PI * channel.vibratoPhase);
    channel.vibratoPhase = (channel.vibratoPhase + this._vibRate / sampleRate) % 1;
    const maxDelay = channel.vibratoBuffer.length - 1;
    const delaySamples = Math.max(1, Math.min(maxDelay,
      Math.round((0.005 + lfo * this._vibDepth) * sampleRate)));
    let rd = channel.vibratoWrite - delaySamples;
    if (rd < 0) rd += channel.vibratoBuffer.length;
    channel.vibratoBuffer[channel.vibratoWrite] = s;
    channel.vibratoWrite = (channel.vibratoWrite + 1) % channel.vibratoBuffer.length;
    return channel.vibratoBuffer[rd];
  }

  _readCircular(buffer, writeIndex, delay) {
    let position = writeIndex - delay;
    while (position < 0) position += buffer.length;
    while (position >= buffer.length) position -= buffer.length;
    const index = Math.floor(position);
    const next = (index + 1) % buffer.length;
    const fraction = position - index;
    return buffer[index] * (1 - fraction) + buffer[next] * fraction;
  }

  _clockNow() {
    return typeof globalThis.performance?.now === 'function'
      ? globalThis.performance.now()
      : Date.now();
  }

  _recordDspTime(startedAt) {
    const finishedAt = this._clockNow();
    this._bridgeDspMs += Math.max(0, finishedAt - startedAt);
  }

  _flushBridgePacket() {
    if (!this._bridgePacketReady) return;
    const packStartedAt = this._clockNow();
    const byteOffset = 20;
    const buffer = new ArrayBuffer(byteOffset + this._bridgeBuffer.byteLength);
    const view = new DataView(buffer);
    const sequence = this._bridgeSequence = (this._bridgeSequence + 1) >>> 0;
    new Float32Array(buffer, byteOffset).set(this._bridgeBuffer);
    const packFinishedAt = this._clockNow();
    const packagingMs = Math.max(0, packFinishedAt - packStartedAt);
    const sentAt = Date.now();
    view.setUint32(0, sequence, true);
    view.setFloat64(4, sentAt, true);
    view.setFloat32(12, this._bridgeDspMs, true);
    view.setFloat32(16, packagingMs, true);
    this.port.postMessage({
      type: 'pcm',
      buffer,
      frames: this._bridgeFramesPerPacket,
      channels: 2,
      sampleRate,
      sequence,
      sentAt,
      dspMs: this._bridgeDspMs,
      packagingMs
    }, [buffer]);
    this._bridgeFrameCount = 0;
    this._bridgeDspMs = 0;
    this._bridgePacketReady = false;
  }

  _queueBridgeFrame(left, right) {
    if (!this._bridgeEnabled) return;
    if (this._bridgePacketReady) this._flushBridgePacket();
    const offset = this._bridgeFrameCount * 2;
    this._bridgeBuffer[offset] = left;
    this._bridgeBuffer[offset + 1] = right;
    this._bridgeFrameCount++;
    if (this._bridgeFrameCount === this._bridgeFramesPerPacket) {
      this._bridgePacketReady = true;
    }
  }

  _postMeters() {
    if (this._meterCnt < this._meterInterval) return;
    const frames = this._meterCnt;
    this.port.postMessage({
      type: 'meters',
      inPeak: this._inPeak,
      outPeak: this._outPeak,
      inPeakL: this._meterInputPeaks[0],
      inPeakR: this._meterInputPeaks[1],
      outPeakL: this._meterOutputPeaks[0],
      outPeakR: this._meterOutputPeaks[1],
      inRmsL: Math.sqrt(this._meterInputSquares[0] / frames),
      inRmsR: Math.sqrt(this._meterInputSquares[1] / frames),
      afterGainPeakL: this._meterGainPeaks[0],
      afterGainPeakR: this._meterGainPeaks[1],
      afterGainRmsL: Math.sqrt(this._meterGainSquares[0] / frames),
      afterGainRmsR: Math.sqrt(this._meterGainSquares[1] / frames),
      afterGatePeakL: this._meterGatePeaks[0],
      afterGatePeakR: this._meterGatePeaks[1],
      afterGateRmsL: Math.sqrt(this._meterGateSquares[0] / frames),
      afterGateRmsR: Math.sqrt(this._meterGateSquares[1] / frames),
      preLimiterPeakL: this._meterPreLimiterPeaks[0],
      preLimiterPeakR: this._meterPreLimiterPeaks[1],
      preLimiterRmsL: Math.sqrt(this._meterPreLimiterSquares[0] / frames),
      preLimiterRmsR: Math.sqrt(this._meterPreLimiterSquares[1] / frames),
      outRmsL: Math.sqrt(this._meterOutputSquares[0] / frames),
      outRmsR: Math.sqrt(this._meterOutputSquares[1] / frames),
      inputClippedSamples: this._inputClippedSamples,
      limiterHits: this._limiterHits,
      frames
    });
    this._meterCnt = 0;
    this._meterInputPeaks[0] = 0;
    this._meterInputPeaks[1] = 0;
    this._meterOutputPeaks[0] = 0;
    this._meterOutputPeaks[1] = 0;
    this._meterInputSquares[0] = 0;
    this._meterInputSquares[1] = 0;
    this._meterOutputSquares[0] = 0;
    this._meterOutputSquares[1] = 0;
    this._meterGainPeaks[0] = 0;
    this._meterGainPeaks[1] = 0;
    this._meterGainSquares[0] = 0;
    this._meterGainSquares[1] = 0;
    this._meterGatePeaks[0] = 0;
    this._meterGatePeaks[1] = 0;
    this._meterGateSquares[0] = 0;
    this._meterGateSquares[1] = 0;
    this._meterPreLimiterPeaks[0] = 0;
    this._meterPreLimiterPeaks[1] = 0;
    this._meterPreLimiterSquares[0] = 0;
    this._meterPreLimiterSquares[1] = 0;
    this._inputClippedSamples = 0;
    this._limiterHits = 0;
  }

  _applyPitch(s, channel) {
    const pitch = channel.pitch;
    const buffer = pitch.buffer;
    buffer[pitch.write] = s;

    pitch.smoothed += (this._pitch - pitch.smoothed) * 0.001;
    const grainSize = Math.floor(sampleRate * 0.032);
    const minDelay = Math.floor(sampleRate * 0.008);
    const readA = this._readCircular(buffer, pitch.write,
      minDelay + pitch.phaseA * grainSize);
    const readB = this._readCircular(buffer, pitch.write,
      minDelay + pitch.phaseB * grainSize);
    const weightA = 0.5 - 0.5 * Math.cos(2 * Math.PI * pitch.phaseA);
    const shifted = readA * weightA + readB * (1 - weightA);
    const targetMix = Math.abs(this._pitch - 1) > 0.001 ? 1 : 0;
    pitch.mix += (targetMix - pitch.mix) * 0.001;

    const phaseStep = (1 - pitch.smoothed) / grainSize;
    pitch.phaseA = (pitch.phaseA + phaseStep + 1) % 1;
    pitch.phaseB = (pitch.phaseB + phaseStep + 1) % 1;
    pitch.write = (pitch.write + 1) % buffer.length;
    return s * (1 - pitch.mix) + shifted * pitch.mix;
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
  _applyNoiseGate(s, channel) {
    const abs = Math.abs(s);
    if (abs > this._ngThreshold) {
      channel.gate.open = true;
      channel.gate.hold = this._ngHoldMax;
    } else if (channel.gate.hold > 0) {
      channel.gate.hold--;
    } else {
      channel.gate.open = false;
    }
    const target = channel.gate.open ? 1.0 : 0.0;
    channel.gate.smooth += (target - channel.gate.smooth) * 0.01;
    return s * channel.gate.smooth;
  }

  // ── Compressor ───────────────────────────────────────────
  _applyCompressor(s, channel) {
    const abs = Math.abs(s);
    channel.compressorEnvelope += (abs > channel.compressorEnvelope)
      ? this._compAttack * (abs - channel.compressorEnvelope)
      : this._compRelease * (abs - channel.compressorEnvelope);
    if (channel.compressorEnvelope > this._compThresh) {
      const excess = channel.compressorEnvelope - this._compThresh;
      const reduced = this._compThresh + excess / Math.max(1, this._compRatio);
      const gainRed = reduced / (channel.compressorEnvelope + 1e-9);
      return s * gainRed;
    }
    return s;
  }

  // ── Limiter ──────────────────────────────────────────────
  _applyLimiter(s) {
    return Math.max(-this._limCeiling, Math.min(this._limCeiling, s));
  }

  _processChannel(sample, channel, frame, channelIndex) {
    sample = this._applyNoiseGate(sample, channel);
    this._meterGatePeaks[channelIndex] = Math.max(
      this._meterGatePeaks[channelIndex],
      Math.abs(sample)
    );
    this._meterGateSquares[channelIndex] += sample * sample;
    sample = this._applyPitch(sample, channel);
    sample = this._applyFormant(sample, channel);
    sample = this._applyEQ(sample, channel);
    sample = this._biquadProcess(channel.bassFilter, sample);
    sample = this._biquadProcess(channel.trebleFilter, sample);

    const dry = sample;
    let wet = sample;
    switch (this._effectType) {
      case 'delay':     wet = this._applyDelay(sample, channel); break;
      case 'chorus':    wet = this._applyChorus(sample, channel); break;
      case 'flanger':   wet = this._applyFlanger(sample, channel); break;
      case 'reverb':    wet = this._applyReverb(sample, channel); break;
      case 'distortion':
        wet = sample * (1 - this._distMix) + this._applyDistortion(sample) * this._distMix;
        break;
      case 'tremolo':   wet = this._applyTremolo(sample, channel); break;
      case 'vibrato':   wet = this._applyVibrato(sample, channel); break;
      case 'robot':     wet = this._applyRobot(sample, frame); break;
      case 'radio':     wet = this._applyRadio(sample); break;
      case 'echo':
        wet = this._applyDelay(sample, channel);
        wet = this._applyReverb(wet, channel);
        break;
      case 'phone':
        wet = sample * 0.6 + this._applyDistortion(sample * 0.3);
        break;
    }

    const output = dry * (1 - this._wetDry) + wet * this._wetDry;
    const compressed = this._applyCompressor(output, channel);
    this._meterPreLimiterPeaks[channelIndex] = Math.max(
      this._meterPreLimiterPeaks[channelIndex],
      Math.abs(compressed)
    );
    this._meterPreLimiterSquares[channelIndex] += compressed * compressed;
    return compressed;
  }

  // ── Main process ─────────────────────────────────────────
  process(inputs, outputs) {
    if (!this._active) return true;

    const dspStartedAt = this._bridgeEnabled ? this._clockNow() : null;
    const input  = inputs[0];
    const output = outputs[0];
    if (!output || !output[0]) return true;
    if (!input || !input[0]) {
      output.forEach(channel => channel.fill(0));
      for (let i = 0; i < output[0].length; i++) {
        this._queueBridgeFrame(0, 0);
        this._meterCnt++;
      }
      this._recordDspTime(dspStartedAt);
      this._flushBridgePacket();
      this._postMeters();
      return true;
    }

    const inL = input[0];
    const inR = input[1] || input[0];
    const outL = output[0];
    const outR = output[1];
    this._formantCurrent += (this._formant - this._formantCurrent) * 0.1;
    if (Math.abs(this._formantCurrent - this._formantApplied) > 0.005) {
      this._updateFormantFilters();
    }
    for (let i = 0; i < outL.length; i++) {
      let sL = inL[i] || 0;
      let sR = inR[i] || 0;

      // Track input peak
      const inputAbsL = Math.abs(sL);
      const inputAbsR = Math.abs(sR);
      const inAbs = Math.max(Math.abs(sL), Math.abs(sR));
      this._inPeak = Math.max(this._inPeak * this._peakDecay, inAbs);
      this._meterInputPeaks[0] = Math.max(this._meterInputPeaks[0], inputAbsL);
      this._meterInputPeaks[1] = Math.max(this._meterInputPeaks[1], inputAbsR);
      this._meterInputSquares[0] += sL * sL;
      this._meterInputSquares[1] += sR * sR;
      if (inputAbsL >= 0.999) this._inputClippedSamples++;
      if (inputAbsR >= 0.999) this._inputClippedSamples++;

      if (this._muted) {
        sL = 0;
        sR = 0;
      } else {
        // Gain
        sL *= this._gain;
        sR *= this._gain;
      }

      this._meterGainPeaks[0] = Math.max(this._meterGainPeaks[0], Math.abs(sL));
      this._meterGainPeaks[1] = Math.max(this._meterGainPeaks[1], Math.abs(sR));
      this._meterGainSquares[0] += sL * sL;
      this._meterGainSquares[1] += sR * sR;

      if (!this._muted) {
        sL = this._processChannel(sL, this._channels[0], currentTime * sampleRate + i, 0);
        sR = this._processChannel(sR, this._channels[1], currentTime * sampleRate + i, 1);

        if (this._widener > 0) {
          const mid  = (sL + sR) * 0.5;
          const side = (sL - sR) * 0.5 * (1 + this._widener);
          sL = mid + side;
          sR = mid - side;
        }

        if (Math.abs(sL) > this._limCeiling || Math.abs(sR) > this._limCeiling) {
          this._limiterHits++;
        }
        sL = this._applyLimiter(sL);
        sR = this._applyLimiter(sR);
      }

      outL[i] = sL;
      if (outR) outR[i] = sR;
      else outL[i] = (sL + sR) * 0.5;
      this._queueBridgeFrame(sL, sR);

      // Track output peak
      this._meterOutputPeaks[0] = Math.max(this._meterOutputPeaks[0], Math.abs(sL));
      this._meterOutputPeaks[1] = Math.max(this._meterOutputPeaks[1], Math.abs(sR));
      this._meterOutputSquares[0] += sL * sL;
      this._meterOutputSquares[1] += sR * sR;
      const outAbs = Math.max(Math.abs(sL), Math.abs(sR));
      this._outPeak = Math.max(this._outPeak * this._peakDecay, outAbs);
      this._meterCnt++;
    }

    for (let ch = 2; ch < output.length; ch++) output[ch].fill(0);

    this._recordDspTime(dspStartedAt);
    this._flushBridgePacket();
    this._postMeters();
    return true;
  }
}

registerProcessor('hook-mic-processor', HookMicProcessor);
