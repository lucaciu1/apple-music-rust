const SHOWCASE_COPY = {
  dark: {
    caption: 'Anodized Dark Mode — Brushed dark titanium chrome, olive LCD & Animated Covers Studio.',
    kbd: '1-Click Theme Switch',
  },
  light: {
    caption: 'Classic iTunes 4 — Authentic 2003 brushed aluminum, Aqua scrollbars & diamond scrubber.',
    kbd: '2003 Homage UI',
  },
  visualizer: {
    caption: 'Classic OG Visualizer — 60fps G-Force-inspired optical feedback with centered Apple silhouette.',
    kbd: 'Ctrl+T / Cmd+T',
  },
  lyrics: {
    caption: 'Genius + OpenVINO AI Lyrics — Automatic unreleased lyrics lookup & local CPU alignment.',
    kbd: 'Helvetica Neue Fullscreen',
  },
};

const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

function setupScrollHeader() {
  const navShell = document.getElementById('top-nav');
  if (!navShell) return;
  const update = () => {
    navShell.classList.toggle('is-scrolled', window.scrollY > 24);
  };
  update();
  window.addEventListener('scroll', update, { passive: true });
}

function setupScrollReveal() {
  const items = document.querySelectorAll('.reveal');
  if (reducedMotion || !('IntersectionObserver' in window)) {
    items.forEach((el) => el.classList.add('is-visible'));
    return;
  }
  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) {
          entry.target.classList.add('is-visible');
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.12, rootMargin: '0px 0px -40px 0px' }
  );
  items.forEach((el) => io.observe(el));
}

function setupShowcaseTabs() {
  const bar = document.querySelector('.segmented-bar');
  const thumb = document.querySelector('.segmented-thumb');
  const buttons = Array.from(document.querySelectorAll('.seg-btn'));
  const screens = Array.from(document.querySelectorAll('.screen-img'));
  const captionEl = document.getElementById('showcase-caption');
  const kbdEl = document.getElementById('showcase-kbd');
  if (!bar || !thumb || !buttons.length) return;

  // Critically damped spring state for interruptible pill indicator
  let currentX = 0;
  let currentW = 0;
  let velX = 0;
  let velW = 0;
  let targetX = 0;
  let targetW = 0;
  let rafId = 0;
  let lastTime = 0;

  function measureButton(btn) {
    return {
      x: btn.offsetLeft - 4.5,
      w: btn.offsetWidth,
    };
  }

  function stepSpring(now) {
    const dt = Math.min(0.032, (now - lastTime) / 1000 || 0.016);
    lastTime = now;

    // Critically damped spring (response ~0.26s)
    const omega = 24;
    const step = (pos, vel, target) => {
      const disp = pos - target;
      const accel = -omega * omega * disp - 2 * omega * vel;
      const nextVel = vel + accel * dt;
      const nextPos = pos + nextVel * dt;
      return [nextPos, nextVel];
    };

    [currentX, velX] = step(currentX, velX, targetX);
    [currentW, velW] = step(currentW, velW, targetW);

    thumb.style.transform = `translate3d(${currentX.toFixed(2)}px, 0, 0)`;
    thumb.style.width = `${currentW.toFixed(2)}px`;

    const settled =
      Math.abs(currentX - targetX) < 0.25 &&
      Math.abs(velX) < 0.5 &&
      Math.abs(currentW - targetW) < 0.25 &&
      Math.abs(velW) < 0.5;

    if (settled) {
      currentX = targetX;
      currentW = targetW;
      velX = 0;
      velW = 0;
      thumb.style.transform = `translate3d(${targetX}px, 0, 0)`;
      thumb.style.width = `${targetW}px`;
      rafId = 0;
      return;
    }
    rafId = requestAnimationFrame(stepSpring);
  }

  function moveThumb(btn, instant = false) {
    const { x, w } = measureButton(btn);
    targetX = x;
    targetW = w;
    if (instant || reducedMotion) {
      currentX = x;
      currentW = w;
      velX = 0;
      velW = 0;
      thumb.style.transform = `translate3d(${x}px, 0, 0)`;
      thumb.style.width = `${w}px`;
      return;
    }
    if (!rafId) {
      lastTime = performance.now();
      rafId = requestAnimationFrame(stepSpring);
    }
  }

  function activate(mode, instant = false) {
    const activeBtn = buttons.find((b) => b.dataset.mode === mode) || buttons[0];
    buttons.forEach((btn) => {
      const isMatch = btn === activeBtn;
      btn.classList.toggle('is-active', isMatch);
      btn.setAttribute('aria-selected', String(isMatch));
    });
    screens.forEach((img) => {
      img.classList.toggle('is-active', img.dataset.mode === activeBtn.dataset.mode);
    });
    const meta = SHOWCASE_COPY[activeBtn.dataset.mode];
    if (meta && captionEl && kbdEl) {
      captionEl.textContent = meta.caption;
      kbdEl.textContent = meta.kbd;
    }
    moveThumb(activeBtn, instant);
  }

  buttons.forEach((btn) => {
    btn.addEventListener('pointerdown', () => activate(btn.dataset.mode));
    btn.addEventListener('click', () => activate(btn.dataset.mode));
  });

  window.addEventListener('resize', () => {
    const activeBtn = buttons.find((b) => b.classList.contains('is-active')) || buttons[0];
    moveThumb(activeBtn, true);
  });

  activate('dark', true);
}

function setupComparisonSlider() {
  const stage = document.getElementById('compare-stage');
  const overlay = document.getElementById('compare-overlay');
  const handle = document.getElementById('compare-handle');
  if (!stage || !overlay || !handle) return;

  let pct = 50;
  let dragging = false;
  let grabOffsetPx = 0;

  function clampWithRubberband(rawPct) {
    if (rawPct < 4) {
      const over = 4 - rawPct;
      return 4 - (over * 4 * 0.35) / (4 + 0.35 * over);
    }
    if (rawPct > 96) {
      const over = rawPct - 96;
      return 96 + (over * 4 * 0.35) / (4 + 0.35 * over);
    }
    return rawPct;
  }

  function applyPercent(value) {
    pct = Math.min(98.5, Math.max(1.5, value));
    overlay.style.clipPath = `inset(0 ${(100 - pct).toFixed(2)}% 0 0)`;
    handle.style.left = `${pct.toFixed(2)}%`;
    handle.setAttribute('aria-valuenow', String(Math.round(Math.min(96, Math.max(4, pct)))));
  }

  function updateFromClientX(clientX, useOffset) {
    const rect = stage.getBoundingClientRect();
    const x = clientX - rect.left - (useOffset ? grabOffsetPx : 0);
    const rawPct = (x / rect.width) * 100;
    applyPercent(clampWithRubberband(rawPct));
  }

  stage.addEventListener('pointerdown', (e) => {
    dragging = true;
    stage.setPointerCapture(e.pointerId);
    const handleRect = handle.getBoundingClientRect();
    const handleCenter = handleRect.left + handleRect.width / 2;
    // Respect grab offset if the user grabbed directly on the handle
    grabOffsetPx = Math.abs(e.clientX - handleCenter) < 26 ? e.clientX - handleCenter : 0;
    updateFromClientX(e.clientX, true);
  });

  stage.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    updateFromClientX(e.clientX, true);
  });

  const endDrag = () => {
    if (!dragging) return;
    dragging = false;
    // Snap softly back within 4..96 bounds if rubber-banded
    if (pct < 4) applyPercent(4);
    if (pct > 96) applyPercent(96);
  };

  stage.addEventListener('pointerup', endDrag);
  stage.addEventListener('pointercancel', endDrag);

  handle.addEventListener('keydown', (e) => {
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      applyPercent(Math.max(4, pct - 5));
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      applyPercent(Math.min(96, pct + 5));
    }
  });

  applyPercent(50);
}

function setupOsSwitcher() {
  const tabs = Array.from(document.querySelectorAll('.os-tab'));
  const panels = Array.from(document.querySelectorAll('.os-panel'));
  if (!tabs.length) return;

  const isMac = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

  function selectOs(os) {
    tabs.forEach((tab) => {
      const active = tab.dataset.os === os;
      tab.classList.toggle('is-active', active);
      tab.setAttribute('aria-selected', String(active));
    });
    panels.forEach((panel) => {
      panel.classList.toggle('is-active', panel.dataset.os === os);
    });
  }

  tabs.forEach((tab) => {
    tab.addEventListener('click', () => selectOs(tab.dataset.os));
  });

  selectOs(isMac ? 'macos' : 'windows');
}

function setupCopyButtons() {
  document.querySelectorAll('.copy-btn').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const text = btn.dataset.copy;
      if (!text) return;
      try {
        await navigator.clipboard.writeText(text);
        const orig = btn.textContent;
        btn.textContent = 'Copied';
        setTimeout(() => {
          btn.textContent = orig;
        }, 1600);
      } catch {
        btn.textContent = 'Copy manually';
      }
    });
  });
}

setupScrollHeader();
setupScrollReveal();
setupShowcaseTabs();
setupComparisonSlider();
setupOsSwitcher();
setupCopyButtons();
