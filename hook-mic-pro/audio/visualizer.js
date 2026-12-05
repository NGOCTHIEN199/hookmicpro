// ============================================================
// HOOK MIC PRO — Audio Visualizer
// ============================================================

export class Visualizer {
  constructor() {
    this.analyser   = null;
    this.canvas     = null;
    this.ctx        = null;
    this.mode       = 'spectrum'; // spectrum | waveform | bars | circle
    this.running    = false;
    this._rafId     = null;
    this._hue       = 0;
    this._peakBars  = [];
  }

  attach(analyser, canvas) {
    this.analyser = analyser;
    this.canvas   = canvas;
    this.ctx      = canvas.getContext('2d');
    this.analyser.fftSize = 2048;
    this.analyser.smoothingTimeConstant = 0.8;
    this._peakBars = new Array(this.analyser.frequencyBinCount).fill(0);
  }

  setMode(mode) { this.mode = mode; }

  start() {
    if (this.running) return;
    this.running = true;
    this._loop();
  }

  stop() {
    this.running = false;
    if (this._rafId) cancelAnimationFrame(this._rafId);
    this._rafId = null;
    if (this.ctx && this.canvas) {
      this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
    }
  }

  _loop() {
    if (!this.running) return;
    this._rafId = requestAnimationFrame(() => this._loop());
    this._draw();
  }

  _draw() {
    if (!this.analyser || !this.ctx) return;
    const W = this.canvas.width;
    const H = this.canvas.height;
    this._hue = (this._hue + 0.5) % 360;

    switch (this.mode) {
      case 'spectrum':  this._drawSpectrum(W, H); break;
      case 'waveform':  this._drawWaveform(W, H); break;
      case 'bars':      this._drawBars(W, H);     break;
      case 'circle':    this._drawCircle(W, H);   break;
      default:          this._drawSpectrum(W, H);
    }
  }

  _drawSpectrum(W, H) {
    const bufLen = this.analyser.frequencyBinCount;
    const data   = new Uint8Array(bufLen);
    this.analyser.getByteFrequencyData(data);
    const ctx = this.ctx;

    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.fillRect(0, 0, W, H);

    const barW = W / bufLen * 2.5;
    let x = 0;
    for (let i = 0; i < bufLen; i++) {
      const barH = (data[i] / 255) * H;
      const hue  = (i / bufLen * 240 + this._hue) % 360;
      ctx.fillStyle = `hsl(${hue},100%,50%)`;
      ctx.fillRect(x, H - barH, barW, barH);

      // Peak hold
      if (barH > this._peakBars[i]) this._peakBars[i] = barH;
      else this._peakBars[i] = Math.max(0, this._peakBars[i] - 0.5);

      ctx.fillStyle = `hsl(${hue},100%,80%)`;
      ctx.fillRect(x, H - this._peakBars[i] - 2, barW, 2);

      x += barW + 1;
    }
  }

  _drawWaveform(W, H) {
    const bufLen = this.analyser.fftSize;
    const data   = new Float32Array(bufLen);
    this.analyser.getFloatTimeDomainData(data);
    const ctx = this.ctx;

    ctx.fillStyle = 'rgba(0,0,0,0.4)';
    ctx.fillRect(0, 0, W, H);

    ctx.lineWidth = 2;
    ctx.strokeStyle = `hsl(${this._hue},100%,60%)`;
    ctx.shadowColor  = `hsl(${this._hue},100%,60%)`;
    ctx.shadowBlur   = 8;
    ctx.beginPath();

    const sliceW = W / bufLen;
    let x = 0;
    for (let i = 0; i < bufLen; i++) {
      const v = data[i];
      const y = H / 2 + v * H / 2;
      i === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
      x += sliceW;
    }
    ctx.stroke();
    ctx.shadowBlur = 0;
  }

  _drawBars(W, H) {
    const bufLen = this.analyser.frequencyBinCount;
    const data   = new Uint8Array(bufLen);
    this.analyser.getByteFrequencyData(data);
    const ctx = this.ctx;
    const barCount = 64;
    const barW     = W / barCount - 2;

    ctx.fillStyle = 'rgba(0,0,0,0.5)';
    ctx.fillRect(0, 0, W, H);

    for (let i = 0; i < barCount; i++) {
      const idx  = Math.floor(i / barCount * bufLen);
      const barH = (data[idx] / 255) * H;
      const hue  = (i / barCount * 300 + this._hue) % 360;

      const grad = ctx.createLinearGradient(0, H - barH, 0, H);
      grad.addColorStop(0, `hsl(${hue},100%,70%)`);
      grad.addColorStop(1, `hsl(${hue},100%,30%)`);
      ctx.fillStyle = grad;
      ctx.shadowColor = `hsl(${hue},100%,60%)`;
      ctx.shadowBlur  = 10;
      const x = i * (barW + 2);
      ctx.fillRect(x, H - barH, barW, barH);
    }
    ctx.shadowBlur = 0;
  }

  _drawCircle(W, H) {
    const bufLen = this.analyser.frequencyBinCount;
    const data   = new Uint8Array(bufLen);
    this.analyser.getByteFrequencyData(data);
    const ctx = this.ctx;
    const cx  = W / 2;
    const cy  = H / 2;
    const r   = Math.min(W, H) * 0.3;

    ctx.fillStyle = 'rgba(0,0,0,0.3)';
    ctx.fillRect(0, 0, W, H);

    const slices = 128;
    for (let i = 0; i < slices; i++) {
      const idx    = Math.floor(i / slices * bufLen);
      const amp    = data[idx] / 255;
      const angle  = (i / slices) * Math.PI * 2 - Math.PI / 2;
      const hue    = (i / slices * 360 + this._hue) % 360;
      const rInner = r;
      const rOuter = r + amp * r * 0.8;

      ctx.strokeStyle = `hsl(${hue},100%,60%)`;
      ctx.lineWidth   = 2;
      ctx.shadowColor = `hsl(${hue},100%,60%)`;
      ctx.shadowBlur  = 6;
      ctx.beginPath();
      ctx.moveTo(cx + Math.cos(angle) * rInner, cy + Math.sin(angle) * rInner);
      ctx.lineTo(cx + Math.cos(angle) * rOuter, cy + Math.sin(angle) * rOuter);
      ctx.stroke();
    }
    ctx.shadowBlur = 0;
  }
}
