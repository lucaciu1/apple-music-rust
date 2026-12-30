/**
 * Classic iTunes 4 Visualizer (Inspired by Apple iTunes 4 / SoundSpectrum G-Force)
 * Features ping-pong optical feedback warp trails, morphing RGB colormaps,
 * live WebAudio FFT / time-domain waveforms, musical stream fallback,
 * Small / Medium / Large render scale, and classic top-left track info fade.
 */
class ITunes4Visualizer {
  constructor() {
    this.activeHost = null; // { container, canvas, overlayEl, opts }
    this.rafId = null;
    this.startMs = performance.now();
    this.lastFrameMs = 0;

    // Offscreen ping-pong feedback buffer for hypnotic G-Force trails
    this.fbCanvas = document.createElement('canvas');
    this.fbCtx = this.fbCanvas.getContext('2d', { alpha: false });
    this.fbW = 0;
    this.fbH = 0;

    // Time-domain + frequency buffers
    this.waveBuf = new Uint8Array(256);
    this.freqBuf = new Uint8Array(128);
    this.smoothBass = 0.2;
    this.smoothMid = 0.16;
    this.smoothHigh = 0.14;
    this.beatPulse = 0;

    // Classic iTunes 4 Visualizer settings & auto-cycling
    this.sizePreset = 'large'; // 'small' | 'medium' | 'large'
    this.autoCycle = true;
    this.modeIdx = 0;
    this.paletteIdx = 0;
    this.nextPaletteIdx = 1;
    this.paletteBlend = 0;
    this.lastSwitchMs = performance.now();
    this.infoHoldUntil = 0;
    this.particles = [];
    this.track = null;
    this.trackArtSrc = '';
    this.isPlayingFn = () => false;

    this.modes = [
      { id: 'ribbons', name: 'G-Force Ribbons' },
      { id: 'mandala', name: 'Solar Kaleidoscope' },
      { id: 'corona', name: 'Starburst Tunnel' },
      { id: 'vortex', name: 'Twin Helix Vortex' },
      { id: 'aurora', name: 'Spectrum Corona' },
    ];

    this.palettes = [
      { name: 'Aqua Indigo', c1: [38, 198, 255], c2: [76, 98, 255], c3: [230, 248, 255] },
      { name: 'Solar Flare', c1: [255, 196, 48], c2: [250, 56, 78], c3: [255, 242, 198] },
      { name: 'Phosphor Mint', c1: [62, 245, 152], c2: [18, 178, 214], c3: [224, 255, 240] },
      { name: 'Ultraviolet', c1: [244, 78, 210], c2: [110, 68, 255], c3: [250, 224, 255] },
      { name: 'Deep Crimson', c1: [255, 92, 64], c2: [178, 36, 196], c3: [255, 232, 224] },
    ];

    this.reducedMotion = typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;

    this.appleLogoImg = typeof Image !== 'undefined' ? new Image() : null;
    this.appleLogoReady = false;
    if (this.appleLogoImg) {
      this.appleLogoImg.onload = () => { this.appleLogoReady = true; };
      this.appleLogoImg.src = 'icons/itunes4/viz-apple.png';
    }

    this.applePath = typeof Path2D !== 'undefined'
      ? new Path2D('M 15.0 7.7 C 14.6 4.2 17.5 1.0 21.4 0.2 C 21.7 3.8 18.8 7.3 15.0 7.7 Z M 15.1 9.5 C 17.2 9.5 19.0 8.0 21.8 8.1 C 24.0 8.2 26.2 9.1 27.3 11.2 C 21.6 13.0 21.6 19.6 27.8 21.3 C 26.9 24.6 24.5 31.4 21.2 31.7 C 19.1 31.9 17.6 30.5 15.1 30.5 C 12.6 30.5 11.1 31.9 9.0 31.7 C 5.5 31.3 1.7 23.6 1.7 16.5 C 1.7 11.1 5.5 8.1 9.3 8.1 C 11.8 8.1 13.6 9.5 15.1 9.5 Z')
      : null;
  }

  setPlayingCheck(fn) {
    if (typeof fn === 'function') this.isPlayingFn = fn;
  }

  setSizePreset(size) {
    if (!['small', 'medium', 'large'].includes(size)) return;
    this.sizePreset = size;
    this.fbW = 0; // force clean resize next frame
  }

  nextMode(manual = true) {
    this.modeIdx = (this.modeIdx + 1) % this.modes.length;
    this.lastSwitchMs = performance.now();
    if (manual) this.flashStatus(`${this.modes[this.modeIdx].name}`);
    return this.modes[this.modeIdx];
  }

  nextPalette(manual = true) {
    this.paletteIdx = (this.paletteIdx + 1) % this.palettes.length;
    this.nextPaletteIdx = (this.paletteIdx + 1) % this.palettes.length;
    this.paletteBlend = 0;
    if (manual) this.flashStatus(`Colors: ${this.palettes[this.paletteIdx].name}`);
    return this.palettes[this.paletteIdx];
  }

  toggleAutoCycle() {
    this.autoCycle = !this.autoCycle;
    this.lastSwitchMs = performance.now();
    this.flashStatus(this.autoCycle ? 'Auto-Morph: On' : 'Mode Locked');
    return this.autoCycle;
  }

  showTrackInfo(durationMs = 5500) {
    this.infoHoldUntil = performance.now() + durationMs;
    this.updateOverlayDom();
  }

  notifyTrack(track, artSrc) {
    const changed = !this.track || (track && this.track.id !== track.id);
    this.track = track || null;
    this.trackArtSrc = artSrc || '';
    if (changed) {
      this.beatPulse = Math.max(this.beatPulse, 0.7);
      this.showTrackInfo(6000);
    } else {
      this.updateOverlayDom();
    }
  }

  flashStatus(text) {
    if (!this.activeHost?.statusEl) return;
    const el = this.activeHost.statusEl;
    el.textContent = text;
    el.classList.add('visible');
    clearTimeout(this._statusTimer);
    this._statusTimer = setTimeout(() => {
      el.classList.remove('visible');
    }, 2100);
  }

  mount(host) {
    // host: { id, canvas, infoCardEl, artEl, titleEl, artistEl, albumEl, statusEl }
    this.activeHost = host;
    this.fbW = 0;
    this.lastFrameMs = 0;
    this.particles = [];
    this.showTrackInfo(6000);
    this.updateOverlayDom();
    if (!this.rafId) {
      this.rafId = requestAnimationFrame((ts) => this.loop(ts));
    }
  }

  unmount(hostId = null) {
    if (hostId && this.activeHost?.id !== hostId) return;
    this.activeHost = null;
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  updateOverlayDom() {
    const h = this.activeHost;
    if (!h) return;
    const t = this.track;
    if (h.titleEl) h.titleEl.textContent = t?.title || 'iTunes Visualizer';
    if (h.artistEl) h.artistEl.textContent = t?.artist || 'Select a song to play';
    if (h.albumEl) h.albumEl.textContent = t?.album || '';
    if (h.artEl) {
      if (this.trackArtSrc) {
        if (h.artEl.getAttribute('src') !== this.trackArtSrc) h.artEl.src = this.trackArtSrc;
        h.artEl.style.display = 'block';
      } else {
        h.artEl.style.display = 'none';
      }
    }
  }

  sampleAudio(tSec, dt) {
    const playing = !!this.isPlayingFn();
    const eng = window.coverShaderEngine;
    let usedLiveFft = false;
    let bass = 0;
    let mid = 0;
    let high = 0;

    if (eng?.analyser && playing) {
      try {
        eng.analyser.getByteTimeDomainData(this.waveBuf);
        eng.analyser.getByteFrequencyData(this.freqBuf);
        let energySum = 0;
        const n = this.freqBuf.length;
        for (let i = 0; i < n; i++) {
          const v = this.freqBuf[i] / 255;
          energySum += v;
          if (i < 8) bass += v;
          else if (i < 38) mid += v;
          else high += v;
        }
        if (energySum > 0.6) {
          usedLiveFft = true;
          bass /= 8;
          mid /= 30;
          high /= Math.max(1, n - 38);
        }
      } catch (_) {}
    }

    if (!usedLiveFft) {
      // Musical beat-synced fallback when streaming via external MusicKit WebView or paused
      const tempo = playing ? 2.15 : 0.45;
      const amp = playing ? 0.72 : 0.16;
      const kick = Math.pow(Math.max(0, Math.sin(tSec * Math.PI * tempo)), 6);
      const snare = Math.pow(Math.max(0, Math.sin(tSec * Math.PI * tempo + Math.PI * 0.5)), 8);
      bass = (0.22 + kick * 0.68 + 0.1 * Math.sin(tSec * 1.9)) * amp;
      mid = (0.24 + 0.35 * Math.sin(tSec * 3.7) * Math.cos(tSec * 1.4) + snare * 0.4) * amp;
      high = (0.18 + snare * 0.55 + 0.25 * Math.abs(Math.sin(tSec * 7.3))) * amp;

      for (let i = 0; i < this.waveBuf.length; i++) {
        const x = i / this.waveBuf.length;
        const env = Math.sin(x * Math.PI);
        const w =
          Math.sin(x * 12 + tSec * 6.5) * (0.38 + bass * 0.55) +
          Math.sin(x * 29 - tSec * 11.2) * (0.22 + mid * 0.45) +
          Math.cos(x * 53 + tSec * 17.0) * (0.12 + high * 0.35);
        this.waveBuf[i] = Math.max(0, Math.min(255, Math.round(128 + w * env * (playing ? 76 : 22))));
      }
      for (let i = 0; i < this.freqBuf.length; i++) {
        const u = i / this.freqBuf.length;
        const band = u < 0.2 ? bass : u < 0.6 ? mid : high;
        const ripple = 0.5 + 0.5 * Math.sin(i * 0.45 + tSec * (4 + u * 6));
        this.freqBuf[i] = Math.max(0, Math.min(255, Math.round((band * 0.75 + ripple * band * 0.45) * 240)));
      }
    }

    const alpha = Math.min(1, dt * 12);
    const prevBass = this.smoothBass;
    this.smoothBass += (bass - this.smoothBass) * alpha;
    this.smoothMid += (mid - this.smoothMid) * alpha;
    this.smoothHigh += (high - this.smoothHigh) * alpha;

    if (bass - prevBass > 0.14 && playing) {
      this.beatPulse = Math.min(1.0, this.beatPulse + 0.55);
    } else {
      this.beatPulse = Math.max(0, this.beatPulse - dt * 2.1);
    }
  }

  getColor(mixFactor, alpha = 1) {
    const pA = this.palettes[this.paletteIdx];
    const pB = this.palettes[this.nextPaletteIdx];
    const b = this.paletteBlend;
    const lerp = (a, c) => a + (c - a) * b;

    const c1 = [lerp(pA.c1[0], pB.c1[0]), lerp(pA.c1[1], pB.c1[1]), lerp(pA.c1[2], pB.c1[2])];
    const c2 = [lerp(pA.c2[0], pB.c2[0]), lerp(pA.c2[1], pB.c2[1]), lerp(pA.c2[2], pB.c2[2])];
    const c3 = [lerp(pA.c3[0], pB.c3[0]), lerp(pA.c3[1], pB.c3[1]), lerp(pA.c3[2], pB.c3[2])];

    const t = Math.max(0, Math.min(1, mixFactor));
    let r, g, bl;
    if (t < 0.65) {
      const k = t / 0.65;
      r = Math.round(c1[0] + (c2[0] - c1[0]) * k);
      g = Math.round(c1[1] + (c2[1] - c1[1]) * k);
      bl = Math.round(c1[2] + (c2[2] - c1[2]) * k);
    } else {
      const k = (t - 0.65) / 0.35;
      r = Math.round(c2[0] + (c3[0] - c2[0]) * k);
      g = Math.round(c2[1] + (c3[1] - c2[1]) * k);
      bl = Math.round(c2[2] + (c3[2] - c2[2]) * k);
    }
    return `rgba(${r}, ${g}, ${bl}, ${alpha.toFixed(3)})`;
  }

  ensureBufferSize(dispW, dispH) {
    const scaleMap = { small: 0.48, medium: 0.72, large: 1.0 };
    const ratio = (scaleMap[this.sizePreset] || 1.0) * Math.min(window.devicePixelRatio || 1, 1.5);
    const targetW = Math.max(160, Math.round(dispW * ratio));
    const targetH = Math.max(100, Math.round(dispH * ratio));
    if (this.fbW === targetW && this.fbH === targetH) return;

    // Preserve prior trails during resize
    const prev = document.createElement('canvas');
    prev.width = this.fbW || targetW;
    prev.height = this.fbH || targetH;
    if (this.fbW > 0 && this.fbH > 0) {
      prev.getContext('2d').drawImage(this.fbCanvas, 0, 0);
    }
    this.fbW = targetW;
    this.fbH = targetH;
    this.fbCanvas.width = targetW;
    this.fbCanvas.height = targetH;
    this.fbCtx.fillStyle = '#000';
    this.fbCtx.fillRect(0, 0, targetW, targetH);
    if (prev.width > 0 && prev.height > 0) {
      this.fbCtx.drawImage(prev, 0, 0, targetW, targetH);
    }
  }

  stepFeedback(w, h, tSec, dt, modeId) {
    const ctx = this.fbCtx;
    const frameScale = Math.min(3, Math.max(0.05, dt * 60));
    // Snapshot current frame to display canvas temporarily? No: scale-copy onto self via canvas element!
    const zoomBase = Math.pow(
      this.reducedMotion ? 1.004 : (1.022 + this.smoothBass * 0.032 + this.beatPulse * 0.02),
      frameScale
    );
    let rot = 0;
    let dx = 0;
    let dy = 0;

    if (!this.reducedMotion) {
      if (modeId === 'mandala') {
        rot = Math.sin(tSec * 0.37) * 0.022 * frameScale;
      } else if (modeId === 'vortex') {
        rot = (0.018 * Math.sin(tSec * 0.25) + 0.012) * frameScale;
      } else if (modeId === 'ribbons') {
        dx = Math.sin(tSec * 0.9) * 1.4 * frameScale;
        dy = Math.cos(tSec * 0.7) * 1.4 * frameScale;
        rot = Math.sin(tSec * 0.45) * 0.008 * frameScale;
      } else if (modeId === 'corona') {
        rot = Math.cos(tSec * 0.3) * 0.011 * frameScale;
      } else {
        dx = Math.cos(tSec * 0.6) * 2.0 * frameScale;
        rot = -0.006 * frameScale;
      }
    }

    ctx.save();
    ctx.globalCompositeOperation = 'copy';
    ctx.globalAlpha = Math.pow(0.92, frameScale);
    ctx.translate(w / 2 + dx, h / 2 + dy);
    ctx.rotate(rot);
    ctx.scale(zoomBase, zoomBase);
    ctx.drawImage(this.fbCanvas, -w / 2, -h / 2, w, h);
    ctx.restore();

    // Gentle dark decay veil so highlights glow against deep black without clipping white
    const baseVeil = this.reducedMotion ? 0.14 : 0.085;
    const veilAlpha = 1 - Math.pow(1 - baseVeil, frameScale);
    ctx.save();
    ctx.globalCompositeOperation = 'source-over';
    ctx.fillStyle = `rgba(0, 0, 0, ${veilAlpha.toFixed(4)})`;
    ctx.fillRect(0, 0, w, h);
    ctx.restore();
  }

  drawFrame(w, h, tSec, dt) {
    const ctx = this.fbCtx;
    const mode = this.modes[this.modeIdx].id;
    const bass = this.smoothBass;
    const mid = this.smoothMid;
    const high = this.smoothHigh;
    const scale = Math.min(w, h) / 520;

    ctx.save();
    ctx.globalCompositeOperation = 'lighter';
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';

    const cx = w / 2;
    const cy = h / 2;
    const waveLen = this.waveBuf.length;

    if (mode === 'ribbons') {
      // Classic G-Force twin mirrored glowing horizontal oscilloscope ribbons
      for (let pass = 0; pass < 2; pass++) {
        ctx.beginPath();
        const amp = (48 + bass * 130) * scale * (pass === 0 ? 1 : -0.78);
        for (let i = 0; i < waveLen; i++) {
          const u = i / (waveLen - 1);
          const x = u * w;
          const v = (this.waveBuf[i] - 128) / 128;
          const twist = Math.sin(u * Math.PI * 2 + tSec * 2.2) * (16 + mid * 42) * scale;
          const y = cy + v * amp + twist * (pass === 0 ? 1 : -1);
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.strokeStyle = this.getColor(pass === 0 ? 0.35 : 0.85, pass === 0 ? 0.72 : 0.55);
        ctx.lineWidth = (pass === 0 ? 2.6 : 1.8) * scale;
        ctx.stroke();

        // Outer neon aura pass
        ctx.strokeStyle = this.getColor(pass === 0 ? 0.2 : 0.65, 0.22);
        ctx.lineWidth = 7.5 * scale;
        ctx.stroke();
      }
    } else if (mode === 'mandala') {
      // 6-fold Apple iTunes Kaleidoscope Petals
      const folds = 6;
      const baseR = Math.min(w, h) * (0.17 + bass * 0.14);
      for (let f = 0; f < folds; f++) {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate((f / folds) * Math.PI * 2 + tSec * 0.35);
        ctx.beginPath();
        for (let i = 0; i < 64; i++) {
          const u = i / 63;
          const v = (this.waveBuf[i * 4] - 128) / 128;
          const ang = u * (Math.PI / folds) * 2;
          const rad = baseR * (0.65 + 0.5 * Math.sin(u * Math.PI)) + v * (75 + mid * 95) * scale;
          const px = Math.cos(ang) * rad;
          const py = Math.sin(ang) * rad;
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = this.getColor((f % 2 === 0 ? 0.4 : 0.92), 0.74);
        ctx.lineWidth = 2.2 * scale;
        ctx.stroke();
        ctx.restore();
      }
    } else if (mode === 'corona') {
      // Starburst Tunnel + Radial Polar Oscilloscope Ring
      const ringR = Math.min(w, h) * (0.19 + bass * 0.12 + this.beatPulse * 0.05);
      ctx.beginPath();
      for (let i = 0; i <= waveLen; i++) {
        const idx = i % waveLen;
        const a = (i / waveLen) * Math.PI * 2 + tSec * 0.45;
        const v = (this.waveBuf[idx] - 128) / 128;
        const r = ringR + v * (62 + bass * 90) * scale;
        const px = cx + Math.cos(a) * r;
        const py = cy + Math.sin(a) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.strokeStyle = this.getColor(0.88, 0.85);
      ctx.lineWidth = 2.6 * scale;
      ctx.stroke();
      ctx.strokeStyle = this.getColor(0.3, 0.28);
      ctx.lineWidth = 8.0 * scale;
      ctx.stroke();

      // Radial spectrum rays
      const rays = 36;
      for (let i = 0; i < rays; i++) {
        const bin = this.freqBuf[Math.floor((i / rays) * 64)] / 255;
        const a = (i / rays) * Math.PI * 2 - tSec * 0.22;
        const r0 = ringR * 0.55;
        const r1 = ringR * (0.85 + bin * 1.1);
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        ctx.lineTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.strokeStyle = this.getColor(i / rays, 0.4 + bin * 0.45);
        ctx.lineWidth = 2.0 * scale;
        ctx.stroke();
      }
    } else if (mode === 'vortex') {
      // Twin Lissajous Parametric Figure + Center Glow
      const rx = w * (0.28 + bass * 0.14);
      const ry = h * (0.31 + mid * 0.14);
      for (let loop = 0; loop < 2; loop++) {
        ctx.beginPath();
        const steps = 160;
        const fA = loop === 0 ? 3 : 5;
        const fB = loop === 0 ? 2 : 4;
        const phase = tSec * (loop === 0 ? 1.1 : -0.85);
        for (let i = 0; i <= steps; i++) {
          const a = (i / steps) * Math.PI * 2;
          const samp = (this.waveBuf[i % waveLen] - 128) / 128;
          const px = cx + Math.sin(fA * a + phase) * rx * (1 + samp * 0.22);
          const py = cy + Math.cos(fB * a + phase * 0.7) * ry * (1 + samp * 0.22);
          if (i === 0) ctx.moveTo(px, py);
          else ctx.lineTo(px, py);
        }
        ctx.strokeStyle = this.getColor(loop === 0 ? 0.25 : 0.78, 0.72);
        ctx.lineWidth = (loop === 0 ? 2.4 : 1.7) * scale;
        ctx.stroke();
      }
    } else {
      // Spectrum Aurora Waves
      const bands = 48;
      const bw = w / bands;
      for (let b = 0; b < bands; b++) {
        const val = this.freqBuf[Math.min(127, Math.floor((b / bands) * 72))] / 255;
        const bh = Math.max(4, val * h * 0.42);
        const x = b * bw + bw * 0.5;
        const grad = ctx.createLinearGradient(x, cy - bh, x, cy + bh);
        grad.addColorStop(0, this.getColor(0.2, 0.05));
        grad.addColorStop(0.5, this.getColor(b / bands, 0.75));
        grad.addColorStop(1, this.getColor(0.9, 0.05));
        ctx.strokeStyle = grad;
        ctx.lineWidth = Math.max(2, bw * 0.58);
        ctx.beginPath();
        ctx.moveTo(x, cy - bh);
        ctx.lineTo(x, cy + bh);
        ctx.stroke();
      }
    }

    // Center Beat Glow Core + Reactive Spark Particles (classic iTunes 4 energy!)
    const coreR = (28 + bass * 68 + this.beatPulse * 42) * scale;
    const radial = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR);
    radial.addColorStop(0, this.getColor(0.98, 0.22 + bass * 0.22));
    radial.addColorStop(0.45, this.getColor(0.45, 0.1));
    radial.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = radial;
    ctx.beginPath();
    ctx.arc(cx, cy, coreR, 0, Math.PI * 2);
    ctx.fill();

    // Spawn bursts on beat / highs
    if (!this.reducedMotion && (this.beatPulse > 0.35 || high > 0.38) && this.particles.length < 70) {
      const count = this.beatPulse > 0.5 ? 5 : 2;
      for (let i = 0; i < count; i++) {
        const ang = Math.random() * Math.PI * 2;
        const spd = (45 + Math.random() * 165) * scale * (0.6 + bass);
        this.particles.push({
          x: cx + Math.cos(ang) * 8 * scale,
          y: cy + Math.sin(ang) * 8 * scale,
          vx: Math.cos(ang) * spd,
          vy: Math.sin(ang) * spd,
          life: 1.0,
          hueShift: Math.random(),
          r: (1.5 + Math.random() * 2.2) * scale,
        });
      }
    }

    const drag = Math.pow(0.985, Math.min(3, Math.max(0.05, dt * 60)));
    for (let i = this.particles.length - 1; i >= 0; i--) {
      const p = this.particles[i];
      p.x += p.vx * dt;
      p.y += p.vy * dt;
      p.vx *= drag;
      p.vy *= drag;
      p.life -= dt * 0.85;
      if (p.life <= 0 || p.x < -20 || p.x > w + 20 || p.y < -20 || p.y > h + 20) {
        this.particles.splice(i, 1);
        continue;
      }
      ctx.fillStyle = this.getColor(p.hueShift, p.life * 0.85);
      ctx.beginPath();
      ctx.arc(p.x, p.y, p.r, 0, Math.PI * 2);
      ctx.fill();
    }

    ctx.restore();
  }

  drawCenterAppleLogo(ctx, w, h) {
    const minDim = Math.min(w, h);
    const pulse = this.reducedMotion ? 0 : (this.smoothBass * 0.08 + this.beatPulse * 0.06);
    const size = Math.round(minDim * 0.17 * (1 + pulse));

    ctx.save();
    ctx.shadowColor = this.getColor(0.55, 0.72);
    ctx.shadowBlur = Math.max(8, size * 0.26);

    if (this.appleLogoReady && this.appleLogoImg) {
      // Exact OG iTunes 4 100x100 translucent white Apple visualizer sprite (PICT 4000)
      ctx.globalAlpha = this.reducedMotion ? 0.92 : Math.min(1, 0.85 + this.beatPulse * 0.15);
      ctx.drawImage(this.appleLogoImg, (w - size) / 2, (h - size) / 2, size, size);
      ctx.restore();
      return;
    }

    if (!this.applePath) {
      ctx.restore();
      return;
    }
    const s = size / 32;
    ctx.translate(w / 2, h / 2);
    ctx.scale(s, s);
    ctx.translate(-14.9, -16.8);
    ctx.fillStyle = `rgba(255, 255, 255, ${(0.52 + (this.reducedMotion ? 0 : this.beatPulse * 0.24)).toFixed(3)})`;
    ctx.fill(this.applePath);
    ctx.restore();
  }

  loop(nowMs) {
    if (!this.activeHost) {
      this.rafId = null;
      return;
    }
    if (typeof document !== 'undefined' && document.hidden) {
      this.lastFrameMs = 0;
      this.rafId = requestAnimationFrame((ts) => this.loop(ts));
      return;
    }

    const host = this.activeHost;
    const canvas = host.canvas;
    const dt = this.lastFrameMs ? Math.min(0.05, (nowMs - this.lastFrameMs) / 1000) : 0.016;
    this.lastFrameMs = nowMs;
    const tSec = (nowMs - this.startMs) / 1000;

    // Color palette slow morphing
    this.paletteBlend += dt * 0.14;
    if (this.paletteBlend >= 1) {
      this.paletteBlend -= 1;
      this.paletteIdx = this.nextPaletteIdx;
      this.nextPaletteIdx = (this.paletteIdx + 1) % this.palettes.length;
    }

    // Auto-cycle modes every 16 seconds like OG iTunes 4
    if (this.autoCycle && nowMs - this.lastSwitchMs > 16000) {
      this.nextMode(false);
    }

    // Update top-left iTunes 4 track overlay fade
    if (host.infoCardEl) {
      host.infoCardEl.classList.toggle('is-visible', nowMs < this.infoHoldUntil);
    }

    const rect = canvas.getBoundingClientRect();
    const dispW = Math.round(rect.width);
    const dispH = Math.round(rect.height);
    if (dispW >= 16 && dispH >= 16) {
      this.ensureBufferSize(dispW, dispH);
      if (canvas.width !== this.fbW || canvas.height !== this.fbH) {
        canvas.width = this.fbW;
        canvas.height = this.fbH;
      }

      this.sampleAudio(tSec, dt);
      this.stepFeedback(this.fbW, this.fbH, tSec, dt, this.modes[this.modeIdx].id);
      this.drawFrame(this.fbW, this.fbH, tSec, dt);

      const outCtx = canvas.getContext('2d', { alpha: false });
      outCtx.drawImage(this.fbCanvas, 0, 0);
      this.drawCenterAppleLogo(outCtx, this.fbW, this.fbH);
    }

    this.rafId = requestAnimationFrame((ts) => this.loop(ts));
  }
}

window.itunesVisualizer = new ITunes4Visualizer();
