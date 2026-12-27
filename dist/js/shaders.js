/**
 * Audio-Reactive & Procedural Animated Cover Shader Engine
 * Renders 60fps effects on top of static album art (Canvas2D + Web Audio FFT).
 */
class CoverShaderEngine {
  constructor() {
    this.instances = new Map(); // canvas -> state
    this.visibleSet = new Set();
    this.rafId = null;
    this.lastIdleDrawMs = 0;
    this.audioCtx = null;
    this.analyser = null;
    this.freqData = null;
    this.energy = { bass: 0.18, mid: 0.15, high: 0.12, pulse: 0.15 };
    this.isPlaying = false;
    this.visObserver = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          for (const e of entries) {
            if (e.isIntersecting) this.visibleSet.add(e.target);
            else this.visibleSet.delete(e.target);
          }
        }, { rootMargin: '120px' })
      : null;
  }

  bindAudioElement(audioEl) {
    if (!audioEl || this.analyser) return;
    const initCtx = () => {
      if (this.audioCtx) {
        if (this.audioCtx.state === 'suspended') {
          this.audioCtx.resume().catch(() => {});
        }
        return;
      }
      try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        this.audioCtx = new AudioCtx();
        const src = this.audioCtx.createMediaElementSource(audioEl);
        this.analyser = this.audioCtx.createAnalyser();
        this.analyser.fftSize = 256;
        this.analyser.smoothingTimeConstant = 0.78;
        src.connect(this.analyser);
        this.analyser.connect(this.audioCtx.destination);
        this.freqData = new Uint8Array(this.analyser.frequencyBinCount);
      } catch (e) {
        console.warn('[ShaderEngine] WebAudio bind fallback:', e);
      }
    };

    audioEl.addEventListener('play', () => {
      this.isPlaying = true;
      initCtx();
    });
    audioEl.addEventListener('pause', () => {
      this.isPlaying = false;
    });
    audioEl.addEventListener('ended', () => {
      this.isPlaying = false;
    });
  }

  updateEnergy(timeSec) {
    let bass = 0;
    let mid = 0;
    let high = 0;

    if (this.analyser && this.freqData && this.isPlaying) {
      try {
        this.analyser.getByteFrequencyData(this.freqData);
        const n = this.freqData.length;
        for (let i = 0; i < n; i++) {
          const v = this.freqData[i] / 255;
          if (i < 8) bass += v;
          else if (i < 36) mid += v;
          else high += v;
        }
        bass /= 8;
        mid /= 28;
        high /= Math.max(1, n - 36);
      } catch (_) {}
    }

    // Smooth fallback envelope when playing CORS-restricted stream or idle preview
    if (bass + mid + high < 0.02) {
      const rate = this.isPlaying ? 3.2 : 1.1;
      const amp = this.isPlaying ? 0.55 : 0.2;
      bass = (0.5 + 0.5 * Math.sin(timeSec * rate)) * amp;
      mid = (0.5 + 0.5 * Math.cos(timeSec * rate * 0.7 + 1.1)) * amp * 0.85;
      high = (0.5 + 0.5 * Math.sin(timeSec * rate * 1.4 + 2.2)) * amp * 0.7;
    }

    this.energy.bass = this.energy.bass * 0.75 + bass * 0.25;
    this.energy.mid = this.energy.mid * 0.75 + mid * 0.25;
    this.energy.high = this.energy.high * 0.75 + high * 0.25;
    this.energy.pulse = this.energy.bass * 0.6 + this.energy.mid * 0.4;
  }

  attach(canvas, imgEl, preset = 'liquid_pulse', intensity = 1.0, glow1 = '#fa243c', glow2 = '#7c3aed') {
    if (!canvas) return;
    if (!preset || preset === 'none') {
      this.detach(canvas);
      return;
    }
    if (this.visObserver) this.visObserver.observe(canvas);
    this.visibleSet.add(canvas);
    this.instances.set(canvas, {
      imgEl,
      preset,
      intensity: Number(intensity) || 1.0,
      glow1: glow1 || '#fa243c',
      glow2: glow2 || '#7c3aed',
      phase: Math.random() * 10,
      cachedWidth: 0,
    });
    this.ensureLoop();
  }

  detach(canvas) {
    if (!canvas) return;
    if (this.visObserver) this.visObserver.unobserve(canvas);
    this.visibleSet.delete(canvas);
    this.instances.delete(canvas);
    const ctx = canvas.getContext('2d');
    if (ctx) ctx.clearRect(0, 0, canvas.width, canvas.height);
  }

  ensureLoop() {
    if (this.rafId !== null) return;
    const tick = (nowMs) => {
      if (this.instances.size === 0) {
        this.rafId = null;
        return;
      }
      // Run at ~20fps when paused/idle to save CPU; full 60fps while playing
      if (!this.isPlaying && (nowMs - this.lastIdleDrawMs) < 50) {
        this.rafId = requestAnimationFrame(tick);
        return;
      }
      this.lastIdleDrawMs = nowMs;

      const t = nowMs * 0.001;
      this.updateEnergy(t);

      for (const [canvas, st] of this.instances.entries()) {
        if (!canvas.isConnected) {
          if (this.visObserver) this.visObserver.unobserve(canvas);
          this.visibleSet.delete(canvas);
          this.instances.delete(canvas);
          continue;
        }
        if (this.visObserver && !this.visibleSet.has(canvas)) {
          continue;
        }
        this.renderOne(canvas, st, t);
      }

      this.rafId = requestAnimationFrame(tick);
    };
    this.rafId = requestAnimationFrame(tick);
  }

  renderOne(canvas, st, t) {
    const cssW = st.cachedWidth || canvas.clientWidth;
    if (cssW < 8) return;
    st.cachedWidth = cssW;
    const targetSize = Math.min(480, Math.round(cssW * Math.min(window.devicePixelRatio || 1, 1.5)));
    if (canvas.width !== targetSize || canvas.height !== targetSize) {
      canvas.width = targetSize;
      canvas.height = targetSize;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    const w = canvas.width;
    const h = canvas.height;
    const k = st.intensity;
    const bass = this.energy.bass * k;
    const mid = this.energy.mid * k;
    const high = this.energy.high * k;
    const time = t + st.phase;

    ctx.clearRect(0, 0, w, h);

    const imgReady = st.imgEl && st.imgEl.complete && st.imgEl.naturalWidth > 0;

    if (st.preset === 'liquid_pulse') {
      if (imgReady) {
        const zoom = 1.03 + bass * 0.08 + Math.sin(time * 1.6) * 0.015 * k;
        ctx.save();
        ctx.translate(w / 2, h / 2);
        ctx.scale(zoom, zoom);
        ctx.drawImage(st.imgEl, -w / 2, -h / 2, w, h);
        ctx.restore();
      }
      // Glossy fluid light sweep + radial beat ripple
      const gx = w * (0.5 + 0.35 * Math.cos(time * 0.9));
      const gy = h * (0.5 + 0.35 * Math.sin(time * 1.1));
      const grad = ctx.createRadialGradient(gx, gy, w * 0.04, gx, gy, w * 0.72);
      grad.addColorStop(0, hexAlpha(st.glow1, 0.28 + bass * 0.25));
      grad.addColorStop(0.55, hexAlpha(st.glow2, 0.12 + mid * 0.18));
      grad.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.globalCompositeOperation = 'screen';
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, w, h);

      // Subtle liquid specular wave
      ctx.beginPath();
      for (let x = 0; x <= w; x += 10) {
        const y = h * 0.55 + Math.sin(x * 0.025 + time * 2.4) * (12 + bass * 28);
        if (x === 0) ctx.moveTo(x, y);
        else ctx.lineTo(x, y);
      }
      ctx.lineTo(w, h);
      ctx.lineTo(0, h);
      ctx.closePath();
      const waveGrad = ctx.createLinearGradient(0, h * 0.45, 0, h);
      waveGrad.addColorStop(0, hexAlpha('#ffffff', 0.08 + high * 0.12));
      waveGrad.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = waveGrad;
      ctx.fill();
      ctx.globalCompositeOperation = 'source-over';
    } else if (st.preset === 'vinyl_spin') {
      if (imgReady) {
        ctx.save();
        ctx.globalAlpha = 0.22;
        ctx.drawImage(st.imgEl, 0, 0, w, h);
        ctx.restore();

        const cx = w / 2;
        const cy = h / 2;
        const r = w * (0.43 + bass * 0.03);
        const angle = (this.isPlaying ? time * 1.15 : time * 0.22) * k;

        ctx.save();
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.clip();
        ctx.translate(cx, cy);
        ctx.rotate(angle);
        ctx.drawImage(st.imgEl, -r, -r, r * 2, r * 2);

        // Vinyl groove sheen
        const sheen = ctx.createLinearGradient(-r, -r, r, r);
        sheen.addColorStop(0, 'rgba(255,255,255,0.16)');
        sheen.addColorStop(0.5, 'rgba(255,255,255,0)');
        sheen.addColorStop(1, 'rgba(255,255,255,0.14)');
        ctx.fillStyle = sheen;
        ctx.fillRect(-r, -r, r * 2, r * 2);
        ctx.restore();

        // Glowing rim + spindle hole
        ctx.beginPath();
        ctx.arc(cx, cy, r, 0, Math.PI * 2);
        ctx.strokeStyle = hexAlpha(st.glow1, 0.55 + bass * 0.35);
        ctx.lineWidth = Math.max(2, w * 0.014);
        ctx.stroke();

        ctx.beginPath();
        ctx.arc(cx, cy, w * 0.055, 0, Math.PI * 2);
        ctx.fillStyle = '#121216';
        ctx.fill();
        ctx.strokeStyle = 'rgba(255,255,255,0.35)';
        ctx.lineWidth = 1.5;
        ctx.stroke();
      }
    } else if (st.preset === 'aurora_mesh') {
      ctx.globalCompositeOperation = 'screen';
      for (let i = 0; i < 3; i++) {
        const px = w * (0.5 + 0.38 * Math.sin(time * (0.6 + i * 0.25) + i * 2.1));
        const py = h * (0.5 + 0.38 * Math.cos(time * (0.5 + i * 0.22) + i * 1.4));
        const rad = w * (0.45 + bass * 0.22);
        const col = i % 2 === 0 ? st.glow1 : st.glow2;
        const g = ctx.createRadialGradient(px, py, 4, px, py, rad);
        g.addColorStop(0, hexAlpha(col, 0.32 + mid * 0.22));
        g.addColorStop(1, 'rgba(0,0,0,0)');
        ctx.fillStyle = g;
        ctx.fillRect(0, 0, w, h);
      }
      ctx.globalCompositeOperation = 'source-over';
    } else if (st.preset === 'chromatic_bloom') {
      if (imgReady) {
        const shift = (2 + bass * 14) * (w / 320);
        const pulseScale = 1.02 + bass * 0.07;
        ctx.save();
        ctx.translate(w / 2, h / 2);
        ctx.scale(pulseScale, pulseScale);
        ctx.drawImage(st.imgEl, -w / 2, -h / 2, w, h);
        ctx.globalCompositeOperation = 'screen';
        ctx.globalAlpha = 0.28 + bass * 0.25;
        ctx.drawImage(st.imgEl, -w / 2 - shift, -h / 2, w, h);
        ctx.drawImage(st.imgEl, -w / 2 + shift, -h / 2 + shift * 0.4, w, h);
        ctx.restore();
        ctx.globalCompositeOperation = 'source-over';
      }
    } else if (st.preset === 'ken_burns') {
      if (imgReady) {
        const zoom = 1.08 + 0.06 * Math.sin(time * 0.55) * k + bass * 0.04;
        const dx = Math.sin(time * 0.45) * w * 0.03 * k;
        const dy = Math.cos(time * 0.38) * h * 0.03 * k;
        ctx.save();
        ctx.translate(w / 2 + dx, h / 2 + dy);
        ctx.scale(zoom, zoom);
        ctx.drawImage(st.imgEl, -w / 2, -h / 2, w, h);
        ctx.restore();
      }
      // Atmospheric floating dust motes
      ctx.fillStyle = hexAlpha('#ffffff', 0.35 + high * 0.3);
      for (let i = 0; i < 12; i++) {
        const x = ((Math.sin(time * 0.3 + i * 1.9) * 0.5 + 0.5) * w);
        const y = ((Math.cos(time * 0.25 + i * 2.7) * 0.5 + 0.5) * h);
        const r = (1.2 + (i % 3) * 0.8) * (w / 300);
        ctx.beginPath();
        ctx.arc(x, y, r, 0, Math.PI * 2);
        ctx.fill();
      }
    }
  }
}

function hexAlpha(hex, alpha) {
  const a = Math.max(0, Math.min(1, alpha));
  if (!hex || !hex.startsWith('#') || (hex.length !== 7 && hex.length !== 4)) {
    return `rgba(250, 36, 60, ${a})`;
  }
  let r, g, b;
  if (hex.length === 4) {
    r = parseInt(hex[1] + hex[1], 16);
    g = parseInt(hex[2] + hex[2], 16);
    b = parseInt(hex[3] + hex[3], 16);
  } else {
    r = parseInt(hex.slice(1, 3), 16);
    g = parseInt(hex.slice(3, 5), 16);
    b = parseInt(hex.slice(5, 7), 16);
  }
  return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}

window.coverShaderEngine = new CoverShaderEngine();
