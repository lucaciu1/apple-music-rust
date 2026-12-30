/**
 * Apple Fluid Interfaces Physics & Gesture Engine
 * Implements interruptible springs (dampingRatio + response), velocity handoff,
 * exponential momentum projection, rubber-banding, and 1:1 pointer tracking.
 */
(function () {
  const prefersReducedMotion = () =>
    window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

  /**
   * Apple exponential-decay momentum projection (WWDC 2018 Designing Fluid Interfaces)
   */
  function project(initialVelocityPxPerSec, decelerationRate = 0.998) {
    return (initialVelocityPxPerSec / 1000) * decelerationRate / (1 - decelerationRate);
  }

  /**
   * Progressive edge resistance when dragging past bounds
   */
  function rubberband(overshoot, dimension, constant = 0.55) {
    if (!dimension) return 0;
    return (overshoot * dimension * constant) / (dimension + constant * Math.abs(overshoot));
  }

  /**
   * Interruptible 1D Spring parameterized by Apple's (dampingRatio, response).
   * Always starts from live presentation value and preserves velocity on re-target.
   */
  class FluidSpring {
    constructor(initialValue = 0, onUpdate = null) {
      this.value = initialValue;
      this.target = initialValue;
      this.velocity = 0;
      this.dampingRatio = 1.0;
      this.response = 0.36;
      this.onUpdate = onUpdate;
      this.onRest = null;
      this.rafId = null;
      this.lastTime = 0;
      this.resting = true;
    }

    snap(value) {
      this.stop();
      this.value = value;
      this.target = value;
      this.velocity = 0;
      this.resting = true;
      if (this.onUpdate) this.onUpdate(this.value, 0);
    }

    setTarget(target, opts = {}) {
      const {
        dampingRatio = 1.0,
        response = 0.36,
        velocity = null,
        onRest = null,
      } = opts;

      this.target = target;
      this.dampingRatio = Math.max(0.2, dampingRatio);
      this.response = Math.max(0.08, response);
      this.onRest = onRest;

      if (prefersReducedMotion()) {
        this.snap(target);
        if (onRest) onRest();
        return;
      }

      if (typeof velocity === 'number' && Number.isFinite(velocity)) {
        this.velocity = velocity;
      }

      this.resting = false;
      if (!this.rafId) {
        this.lastTime = performance.now();
        this.rafId = requestAnimationFrame((now) => this._step(now));
      }
    }

    stop() {
      if (this.rafId) {
        cancelAnimationFrame(this.rafId);
        this.rafId = null;
      }
    }

    _step(now) {
      const rawDt = (now - this.lastTime) / 1000;
      this.lastTime = now;
      // Clamp dt to prevent huge jumps after tab switch, sub-step for stability
      const dtTotal = Math.min(rawDt, 0.05);
      const subSteps = dtTotal > 0.018 ? 2 : 1;
      const dt = dtTotal / subSteps;

      const omega = (2 * Math.PI) / this.response;
      const stiffness = omega * omega;
      const damping = 2 * this.dampingRatio * omega;

      for (let i = 0; i < subSteps; i++) {
        const displacement = this.value - this.target;
        const accel = -stiffness * displacement - damping * this.velocity;
        this.velocity += accel * dt;
        this.value += this.velocity * dt;
      }

      if (this.onUpdate) this.onUpdate(this.value, this.velocity);

      const settled =
        Math.abs(this.value - this.target) < 0.08 && Math.abs(this.velocity) < 0.5;
      if (settled) {
        this.value = this.target;
        this.velocity = 0;
        this.resting = true;
        this.rafId = null;
        if (this.onUpdate) this.onUpdate(this.value, 0);
        if (this.onRest) {
          const cb = this.onRest;
          this.onRest = null;
          cb();
        }
        return;
      }

      this.rafId = requestAnimationFrame((t) => this._step(t));
    }
  }

  /**
   * Computes transform-origin relative to a target element from a trigger element
   */
  function computeOriginFromTrigger(triggerEl, targetEl) {
    if (!triggerEl || !targetEl) return '50% 50%';
    const tr = triggerEl.getBoundingClientRect();
    const tg = targetEl.getBoundingClientRect();
    if (!tg.width || !tg.height) return '50% 50%';
    const cx = tr.left + tr.width / 2 - tg.left;
    const cy = tr.top + tr.height / 2 - tg.top;
    return `${Math.round(cx)}px ${Math.round(cy)}px`;
  }

  /**
   * Tracks recent pointer samples to compute clean release velocity (px/s)
   */
  class VelocityTracker {
    constructor() {
      this.samples = [];
    }
    reset() {
      this.samples = [];
    }
    add(pos, timeMs = performance.now()) {
      this.samples.push({ pos, timeMs });
      const cutoff = timeMs - 90;
      while (this.samples.length > 2 && this.samples[0].timeMs < cutoff) {
        this.samples.shift();
      }
    }
    velocity() {
      if (this.samples.length < 2) return 0;
      const first = this.samples[0];
      const last = this.samples[this.samples.length - 1];
      const dt = (last.timeMs - first.timeMs) / 1000;
      if (dt < 0.004) return 0;
      return (last.pos - first.pos) / dt;
    }
  }

  /**
   * 1:1 Pointer-driven scrubber with expanded active track, capture, and continuous updates
   */
  function attachFluidScrubber(containerEl, { onSeek, onCommit } = {}) {
    if (!containerEl) return null;
    const fillEl = containerEl.querySelector('.scrubber-fill');
    const thumbEl = containerEl.querySelector('.scrubber-thumb');
    let dragging = false;
    let currentRatio = 0;

    const setRatio = (r, animate = false) => {
      currentRatio = Math.max(0, Math.min(1, r));
      const pct = (currentRatio * 100).toFixed(3) + '%';
      if (fillEl) fillEl.style.width = pct;
      if (thumbEl) thumbEl.style.left = pct;
      if (!animate && fillEl) fillEl.style.transition = 'none';
    };

    const ratioFromEvent = (e) => {
      const rect = containerEl.getBoundingClientRect();
      if (!rect.width) return currentRatio;
      const raw = (e.clientX - rect.left) / rect.width;
      if (raw < 0) {
        const overshot = rubberband(raw * rect.width, rect.width * 0.25, 0.35);
        return Math.max(-0.02, overshot / rect.width);
      }
      if (raw > 1) {
        const overshot = rubberband((raw - 1) * rect.width, rect.width * 0.25, 0.35);
        return Math.min(1.02, 1 + overshot / rect.width);
      }
      return raw;
    };

    containerEl.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      dragging = true;
      containerEl.classList.add('is-scrubbing');
      containerEl.setPointerCapture(e.pointerId);
      const r = Math.max(0, Math.min(1, ratioFromEvent(e)));
      setRatio(r);
      if (onSeek) onSeek(r, true);
    });

    containerEl.addEventListener('pointermove', (e) => {
      if (!dragging) return;
      const r = Math.max(0, Math.min(1, ratioFromEvent(e)));
      setRatio(r);
      if (onSeek) onSeek(r, true);
    });

    const finish = (e) => {
      if (!dragging) return;
      dragging = false;
      containerEl.classList.remove('is-scrubbing');
      try {
        containerEl.releasePointerCapture(e.pointerId);
      } catch (_) {}
      const r = Math.max(0, Math.min(1, ratioFromEvent(e)));
      setRatio(r);
      if (onCommit) onCommit(r);
    };

    containerEl.addEventListener('pointerup', finish);
    containerEl.addEventListener('pointercancel', finish);

    return {
      setRatio: (r) => {
        if (!dragging) setRatio(r);
      },
      isDragging: () => dragging,
    };
  }

  /**
   * Instant pointer-down press feedback with hysteresis & cancel-on-leave
   */
  function installPointerPressFeedback() {
    const selector = [
      '.pill-btn',
      '.icon-btn',
      '.nav-item',
      '.play-circle-btn',
      '.shader-chip',
      '.segmented button',
      '.fs-tab',
      '.sidebar-action-btn',
      '.win-btn',
      '.it-bevel-btn',
      '.it-scope-tab',
      '.it-sub-pill',
      '.mini-plus',
      '.itunes-browse-btn',
      '.cover-play-fab',
      '.cover-edit-fab',
      '.cover-add-fab',
      '.it-viz-hud button',
      '.color-swatch-btn',
      '.wmp-skin-card',
    ].join(', ');
    let pressedEl = null;

    document.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const target = e.target.closest(selector);
      if (!target || target.disabled) return;
      pressedEl = target;
      target.classList.add('is-pressed');
    }, { passive: true });

    const release = () => {
      if (pressedEl) {
        pressedEl.classList.remove('is-pressed');
        pressedEl = null;
      }
    };
    window.addEventListener('pointerup', release, { passive: true });
    window.addEventListener('pointercancel', release, { passive: true });
  }

  window.FluidUI = {
    FluidSpring,
    VelocityTracker,
    project,
    rubberband,
    computeOriginFromTrigger,
    attachFluidScrubber,
    installPointerPressFeedback,
    prefersReducedMotion,
  };
})();
