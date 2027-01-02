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
    this.lastDrawMs = 0;
    this.outCtx = null;

    // Offscreen ping-pong feedback buffer for hypnotic G-Force trails
    this.fbCanvas = document.createElement('canvas');
    this.fbCtx = this.fbCanvas.getContext('2d', { alpha: false });
    this.fbW = 0;
    this.fbH = 0;

    // Time-domain + frequency buffers
    this.waveBuf = new Uint8Array(256);
    this.freqBuf = new Uint8Array(128);
    this.webWaveBuf = new Uint8Array(1024);
    this.webFreqBuf = new Uint8Array(512);
    this.smoothBass = 0.14;
    this.smoothMid = 0.12;
    this.smoothHigh = 0.1;
    this.beatPulse = 0;

    // Frame-rate-independent adaptive beat detector state (local WebAudio + WASAPI bridge)
    this.beatHistory = new Float32Array(48);
    this.beatHistIdx = 0;
    this.beatHistFilled = 0;
    this.lastHistSampleMs = 0;
    this.prevSubBass = 0;
    this.lastBeatMs = 0;
    this.telemetry = null;
    this.telemetryAtMs = 0;
    this.telemetryInFlight = false;
    this.telemetrySupported = true;
    this.lastTelemetryReqMs = 0;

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
    this.appleGlowCanvas = null;
    if (this.appleLogoImg) {
      this.appleLogoImg.onload = () => {
        this.appleLogoReady = true;
        this._buildAppleGlowSprite();
      };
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

  _buildAppleGlowSprite() {
    if (!this.appleLogoImg || typeof document === 'undefined') return;
    try {
      const c = document.createElement('canvas');
      c.width = 128;
      c.height = 128;
      const g = c.getContext('2d');
      g.shadowColor = 'rgba(255, 255, 255, 0.85)';
      g.shadowBlur = 18;
      g.drawImage(this.appleLogoImg, 24, 24, 80, 80);
      this.appleGlowCanvas = c;
    } catch (_) {
      this.appleGlowCanvas = null;
    }
  }

  mount(host) {
    // host: { id, canvas, infoCardEl, artEl, titleEl, artistEl, albumEl, statusEl }
    this.activeHost = host;
    this.fbW = 0;
    this.lastFrameMs = 0;
    this.lastDrawMs = 0;
    this.outCtx = host?.canvas ? host.canvas.getContext('2d', { alpha: false }) : null;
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

  requestTelemetry(nowMs) {
    if (!this.telemetrySupported || this.telemetryInFlight) return;
    if (nowMs - this.lastTelemetryReqMs < 13) return;
    const invokeFn = window.__TAURI__?.core?.invoke;
    if (typeof invokeFn !== 'function') return;
    this.telemetryInFlight = true;
    this.lastTelemetryReqMs = nowMs;
    invokeFn('get_audio_telemetry')
      .then((res) => {
        if (!res) return;
        this.telemetrySupported = res.supported !== false;
        this.telemetry = res;
        this.telemetryAtMs = performance.now();
        window.coverShaderEngine?.setExternalTelemetry?.(res, this.telemetryAtMs);
      })
      .catch(() => {})
      .finally(() => {
        this.telemetryInFlight = false;
      });
  }

  sampleAudio(tSec, dt, nowMs = performance.now()) {
    const playing = !!this.isPlayingFn();
    const eng = window.coverShaderEngine;
    let usedRealAudio = false;
    let bass = 0;
    let mid = 0;
    let high = 0;

    // 1. Direct in-window WebAudio Analyser (zero-latency for local / CORS-safe <audio> decks)
    if (eng?.analyser && playing) {
      try {
        const fftSize = eng.analyser.fftSize || 1024;
        const binCount = eng.analyser.frequencyBinCount || Math.floor(fftSize / 2);
        if (this.webWaveBuf.length !== fftSize) this.webWaveBuf = new Uint8Array(fftSize);
        if (this.webFreqBuf.length !== binCount) this.webFreqBuf = new Uint8Array(binCount);

        eng.analyser.getByteTimeDomainData(this.webWaveBuf);
        eng.analyser.getByteFrequencyData(this.webFreqBuf);

        const sr = eng.audioCtx?.sampleRate || 48000;
        const hzPerBin = sr / fftSize;

        // Sub-bass + kick punch: 35 Hz - 165 Hz
        const b0 = Math.max(1, Math.floor(35 / hzPerBin));
        const b1 = Math.min(binCount - 1, Math.max(b0, Math.ceil(165 / hzPerBin)));
        // Snare body + vocals: 180 Hz - 2200 Hz
        const m0 = Math.min(binCount - 1, b1 + 1);
        const m1 = Math.min(binCount - 1, Math.max(m0, Math.ceil(2200 / hzPerBin)));
        // Hats / sparkle: 2400 Hz - 14000 Hz
        const h0 = Math.min(binCount - 1, m1 + 1);
        const h1 = Math.min(binCount - 1, Math.max(h0, Math.ceil(14000 / hzPerBin)));

        let energySum = 0;
        let bAvg = 0, bPeak = 0;
        for (let i = b0; i <= b1; i++) {
          const v = this.webFreqBuf[i] / 255;
          energySum += v;
          bAvg += v;
          if (v > bPeak) bPeak = v;
        }
        bass = (bAvg / Math.max(1, b1 - b0 + 1)) * 0.45 + bPeak * 0.55;

        let mAvg = 0, mPeak = 0;
        for (let i = m0; i <= m1; i++) {
          const v = this.webFreqBuf[i] / 255;
          energySum += v;
          mAvg += v;
          if (v > mPeak) mPeak = v;
        }
        mid = (mAvg / Math.max(1, m1 - m0 + 1)) * 0.55 + mPeak * 0.45;

        let hAvg = 0, hPeak = 0;
        for (let i = h0; i <= h1; i++) {
          const v = this.webFreqBuf[i] / 255;
          energySum += v;
          hAvg += v;
          if (v > hPeak) hPeak = v;
        }
        high = (hAvg / Math.max(1, h1 - h0 + 1)) * 0.55 + hPeak * 0.45;

        if (energySum > 0.25) {
          usedRealAudio = true;

          // Downsample time-domain waveform cleanly into 256 display samples
          const wStep = this.webWaveBuf.length / this.waveBuf.length;
          for (let i = 0; i < this.waveBuf.length; i++) {
            this.waveBuf[i] = this.webWaveBuf[Math.min(this.webWaveBuf.length - 1, Math.floor(i * wStep))];
          }

          // Map log-spaced spectrum (35 Hz .. 16 kHz) cleanly across 128 visualizer bins
          const fMin = 35;
          const fMax = Math.min(16000, sr * 0.44);
          for (let b = 0; b < this.freqBuf.length; b++) {
            const hz0 = fMin * Math.pow(fMax / fMin, b / this.freqBuf.length);
            const hz1 = fMin * Math.pow(fMax / fMin, (b + 1) / this.freqBuf.length);
            const k0 = Math.max(1, Math.min(binCount - 1, Math.floor(hz0 / hzPerBin)));
            const k1 = Math.max(k0, Math.min(binCount - 1, Math.ceil(hz1 / hzPerBin)));
            let pk = 0;
            for (let k = k0; k <= k1; k++) {
              if (this.webFreqBuf[k] > pk) pk = this.webFreqBuf[k];
            }
            this.freqBuf[b] = pk;
          }

          // Frame-rate-independent adaptive kick onset detector
          if (nowMs - this.lastHistSampleMs >= 15) {
            this.lastHistSampleMs = nowMs;
            this.beatHistory[this.beatHistIdx] = bass;
            this.beatHistIdx = (this.beatHistIdx + 1) % this.beatHistory.length;
            this.beatHistFilled = Math.min(this.beatHistory.length, this.beatHistFilled + 1);
          }
          let mean = bass * 0.85;
          let stdDev = 0.05;
          if (this.beatHistFilled > 4) {
            let sum = 0;
            for (let i = 0; i < this.beatHistFilled; i++) sum += this.beatHistory[i];
            mean = sum / this.beatHistFilled;
            let varSum = 0;
            for (let i = 0; i < this.beatHistFilled; i++) {
              const d = this.beatHistory[i] - mean;
              varSum += d * d;
            }
            stdDev = Math.sqrt(varSum / this.beatHistFilled);
          }
          const flux = Math.max(0, bass - this.prevSubBass);
          this.prevSubBass = bass;

          const cooldownOk = nowMs - this.lastBeatMs >= 135;
          const energyHit = bass > Math.max(0.08, mean * 1.24 + stdDev * 0.70 + 0.04);
          const fluxHit = flux > Math.max(0.045, mean * 0.34) && bass > mean * 1.06;
          if (cooldownOk && (energyHit || fluxHit)) {
            this.lastBeatMs = nowMs;
            const strength = Math.max(0.65, Math.min(1.0, (bass - mean) * 2.4 + flux * 2.6 + 0.62));
            this.beatPulse = Math.max(this.beatPulse, strength);
          } else {
            this.beatPulse *= Math.exp(-dt * 9.5);
            if (this.beatPulse < 0.005) this.beatPulse = 0;
          }
        }
      } catch (_) {}
    }

    // 2. Native Rust WASAPI Loopback Telemetry (captures MusicKit WebView DRM & CORS audio in real time!)
    if (!usedRealAudio && playing) {
      this.requestTelemetry(nowMs);
      const t = this.telemetry;
      if (t && nowMs - this.telemetryAtMs < 350 && t.activeSignal) {
        usedRealAudio = true;
        bass = Number(t.bass) || 0;
        mid = Number(t.mid) || 0;
        high = Number(t.high) || 0;

        const wIn = t.wave;
        if (Array.isArray(wIn) && wIn.length > 1) {
          const last = wIn.length - 1;
          for (let i = 0; i < this.waveBuf.length; i++) {
            const pos = (i / (this.waveBuf.length - 1)) * last;
            const i0 = Math.floor(pos);
            const i1 = Math.min(last, i0 + 1);
            const frac = pos - i0;
            this.waveBuf[i] = Math.round(wIn[i0] + (wIn[i1] - wIn[i0]) * frac);
          }
        }

        const fIn = t.freq;
        if (Array.isArray(fIn) && fIn.length > 1) {
          const last = fIn.length - 1;
          for (let i = 0; i < this.freqBuf.length; i++) {
            const pos = (i / (this.freqBuf.length - 1)) * last;
            const i0 = Math.floor(pos);
            const i1 = Math.min(last, i0 + 1);
            const frac = pos - i0;
            this.freqBuf[i] = Math.round(fIn[i0] + (fIn[i1] - fIn[i0]) * frac);
          }
        }

        const rustBeat = Number(t.beatPulse) || 0;
        if (t.isBeat || rustBeat > this.beatPulse) {
          this.beatPulse = Math.max(this.beatPulse, rustBeat, t.isBeat ? 0.72 : 0);
        } else {
          this.beatPulse *= Math.exp(-dt * 9.5);
          if (this.beatPulse < 0.005) this.beatPulse = 0;
        }
      }
    }

    // 3. Soft idle ambient glow when paused or completely silent (no fake mismatched BPM beat)
    if (!usedRealAudio) {
      const amp = playing ? 0.14 : 0.09;
      bass = (0.35 + 0.25 * Math.sin(tSec * 1.1)) * amp;
      mid = (0.32 + 0.25 * Math.sin(tSec * 1.6 + 1.0)) * amp;
      high = (0.25 + 0.2 * Math.cos(tSec * 2.1 + 0.6)) * amp;
      this.beatPulse *= Math.exp(-dt * 7.5);
      if (this.beatPulse < 0.005) this.beatPulse = 0;

      for (let i = 0; i < this.waveBuf.length; i++) {
        const x = i / this.waveBuf.length;
        const env = Math.sin(x * Math.PI);
        const w =
          Math.sin(x * 8 + tSec * 1.8) * (0.25 + bass) +
          Math.cos(x * 19 - tSec * 2.6) * (0.12 + mid);
        this.waveBuf[i] = Math.max(0, Math.min(255, Math.round(128 + w * env * 22)));
      }
      for (let i = 0; i < this.freqBuf.length; i++) {
        const u = i / this.freqBuf.length;
        const band = u < 0.25 ? bass : u < 0.6 ? mid : high;
        this.freqBuf[i] = Math.max(0, Math.min(255, Math.round(band * 170)));
      }
    }

    const atkBass = bass > this.smoothBass ? 28 : 11;
    const atkMid = mid > this.smoothMid ? 24 : 12;
    const atkHigh = high > this.smoothHigh ? 28 : 14;
    this.smoothBass += (bass - this.smoothBass) * Math.min(1, dt * atkBass);
    this.smoothMid += (mid - this.smoothMid) * Math.min(1, dt * atkMid);
    this.smoothHigh += (high - this.smoothHigh) * Math.min(1, dt * atkHigh);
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
    const capMap = { small: [480, 270, 0.45], medium: [680, 382, 0.65], large: [900, 506, 0.85] };
    const [maxW, maxH, scale] = capMap[this.sizePreset] || capMap.large;
    let targetW = Math.max(160, Math.round(dispW * scale));
    let targetH = Math.max(100, Math.round(dispH * scale));
    if (targetW > maxW || targetH > maxH) {
      const k = Math.min(maxW / targetW, maxH / targetH);
      targetW = Math.max(160, Math.round(targetW * k));
      targetH = Math.max(100, Math.round(targetH * k));
    }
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
      this.reducedMotion ? 1.004 : (1.016 + this.smoothBass * 0.028 + this.beatPulse * 0.036),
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
      // Spectrum Aurora Waves (single shared gradient avoids 48 GPU gradient allocations/frame)
      const bands = 44;
      const bw = w / bands;
      const halfMax = Math.max(16, h * 0.42);
      const sharedGrad = ctx.createLinearGradient(0, cy - halfMax, 0, cy + halfMax);
      sharedGrad.addColorStop(0, this.getColor(0.15, 0.08));
      sharedGrad.addColorStop(0.5, this.getColor(0.55, 0.82));
      sharedGrad.addColorStop(1, this.getColor(0.92, 0.08));
      ctx.fillStyle = sharedGrad;
      const barW = Math.max(2, bw * 0.58);
      for (let b = 0; b < bands; b++) {
        const val = this.freqBuf[Math.min(127, Math.floor((b / bands) * 72))] / 255;
        const bh = Math.max(4, val * halfMax);
        const x = b * bw + (bw - barW) * 0.5;
        ctx.fillRect(x, cy - bh, barW, bh * 2);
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
    if (this.appleGlowCanvas) {
      // Pre-rendered glow sprite: avoids per-frame Skia Gaussian shadowBlur GPU pass
      const gSize = Math.round(size * 1.6);
      ctx.globalAlpha = this.reducedMotion ? 0.88 : Math.min(1, 0.82 + this.beatPulse * 0.18);
      ctx.drawImage(this.appleGlowCanvas, (w - gSize) / 2, (h - gSize) / 2, gSize, gSize);
      ctx.restore();
      return;
    }

    if (this.appleLogoReady && this.appleLogoImg) {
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

    // Cap visualizer at ~45fps while playing (~10fps idle) instead of uncapped 120-240Hz GPU spin
    const playing = !!this.isPlayingFn();
    const minInterval = playing ? 21 : 95;
    if (this.lastDrawMs && (nowMs - this.lastDrawMs) < minInterval) {
      this.rafId = requestAnimationFrame((ts) => this.loop(ts));
      return;
    }
    this.lastDrawMs = nowMs;

    const host = this.activeHost;
    const canvas = host.canvas;
    const dt = this.lastFrameMs ? Math.min(0.05, (nowMs - this.lastFrameMs) / 1000) : 0.022;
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

    const dispW = canvas.clientWidth;
    const dispH = canvas.clientHeight;
    if (dispW >= 16 && dispH >= 16) {
      this.ensureBufferSize(dispW, dispH);
      if (canvas.width !== this.fbW || canvas.height !== this.fbH) {
        canvas.width = this.fbW;
        canvas.height = this.fbH;
      }

      this.sampleAudio(tSec, dt, nowMs);
      this.stepFeedback(this.fbW, this.fbH, tSec, dt, this.modes[this.modeIdx].id);
      this.drawFrame(this.fbW, this.fbH, tSec, dt);

      const outCtx = this.outCtx || (this.outCtx = canvas.getContext('2d', { alpha: false }));
      outCtx.drawImage(this.fbCanvas, 0, 0);
      this.drawCenterAppleLogo(outCtx, this.fbW, this.fbH);
    }

    this.rafId = requestAnimationFrame((ts) => this.loop(ts));
  }
}

window.itunesVisualizer = new ITunes4Visualizer();
