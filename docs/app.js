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

function setupNowPlayingBar() {
  const dock = document.getElementById('now-playing-dock');
  const playBtn = document.getElementById('np-play');
  const prevBtn = document.getElementById('np-prev');
  const nextBtn = document.getElementById('np-next');
  const muteBtn = document.getElementById('np-mute');
  const scrubber = document.getElementById('np-scrubber');
  const fillEl = document.getElementById('np-fill');
  const elapsedEl = document.getElementById('np-elapsed');
  const durationEl = document.getElementById('np-duration');
  const titleEl = document.getElementById('np-title');
  const artistEl = document.getElementById('np-artist');
  const artEl = document.getElementById('np-art');
  const eqBars = Array.from(document.querySelectorAll('#np-eq span'));
  if (!dock || !playBtn || !scrubber) return;

  // Original copyright-free Web Audio synth progressions matching each app mode
  const TRACKS = [
    {
      title: '2003 Brushed Aluminum',
      artist: 'iTunes 4 Homage • Warm Rhodes Pad',
      art: 'assets/itunes4-icon.png',
      duration: 32,
      bpm: 96,
      chords: [
        [261.63, 329.63, 392.0, 493.88],
        [220.0, 261.63, 329.63, 392.0],
        [174.61, 220.0, 261.63, 349.23],
        [196.0, 246.94, 293.66, 392.0],
      ],
    },
    {
      title: 'Anodized Midnight',
      artist: 'Dark Titanium Mode • Deep Sub & Bell',
      art: 'assets/modern-icon.png',
      duration: 32,
      bpm: 108,
      chords: [
        [196.0, 233.08, 293.66, 349.23],
        [155.56, 196.0, 233.08, 293.66],
        [130.81, 155.56, 196.0, 261.63],
        [146.83, 174.61, 220.0, 293.66],
      ],
    },
    {
      title: 'OG Optical G-Force',
      artist: 'Ctrl+T Visualizer • 60fps Pulse',
      art: 'assets/itunes4-visualizer.png',
      duration: 32,
      bpm: 120,
      chords: [
        [293.66, 349.23, 440.0, 523.25],
        [261.63, 329.63, 392.0, 493.88],
        [220.0, 261.63, 329.63, 440.0],
        [246.94, 293.66, 392.0, 493.88],
      ],
    },
  ];

  let trackIdx = 0;
  let playing = false;
  let muted = false;
  let positionSec = 0;
  let lastTick = 0;
  let nextStepTime = 0;
  let stepIndex = 0;
  let rafId = 0;

  let audioCtx = null;
  let masterGain = null;
  let analyser = null;
  let freqData = null;

  function ensureAudio() {
    if (audioCtx) return;
    const Ctx = window.AudioContext || window.webkitAudioContext;
    if (!Ctx) return;
    audioCtx = new Ctx();
    masterGain = audioCtx.createGain();
    masterGain.gain.value = muted ? 0 : 0.16;
    analyser = audioCtx.createAnalyser();
    analyser.fftSize = 32;
    freqData = new Uint8Array(analyser.frequencyBinCount);
    masterGain.connect(analyser);
    analyser.connect(audioCtx.destination);
  }

  function formatTime(sec) {
    const whole = Math.max(0, Math.floor(sec));
    const m = Math.floor(whole / 60);
    const s = String(whole % 60).padStart(2, '0');
    return `${m}:${s}`;
  }

  function triggerSynthStep(time) {
    if (!audioCtx || !masterGain) return;
    const track = TRACKS[trackIdx];
    const chord = track.chords[Math.floor(stepIndex / 4) % track.chords.length];
    const beatInBar = stepIndex % 4;
    const stepLen = 60 / track.bpm / 2;

    // Soft warm chord pad on downbeat
    if (beatInBar === 0) {
      chord.forEach((freq) => {
        const osc = audioCtx.createOscillator();
        const env = audioCtx.createGain();
        osc.type = 'triangle';
        osc.frequency.setValueAtTime(freq, time);
        env.gain.setValueAtTime(0.0001, time);
        env.gain.linearRampToValueAtTime(0.09, time + 0.08);
        env.gain.exponentialRampToValueAtTime(0.0001, time + stepLen * 3.8);
        osc.connect(env);
        env.connect(masterGain);
        osc.start(time);
        osc.stop(time + stepLen * 4);
      });
    }

    // Subtle melodic pluck accent
    const note = chord[stepIndex % chord.length] * 2;
    const pluck = audioCtx.createOscillator();
    const pEnv = audioCtx.createGain();
    pluck.type = 'sine';
    pluck.frequency.setValueAtTime(note, time);
    pEnv.gain.setValueAtTime(0.0001, time);
    pEnv.gain.linearRampToValueAtTime(0.065, time + 0.015);
    pEnv.gain.exponentialRampToValueAtTime(0.0001, time + stepLen * 1.4);
    pluck.connect(pEnv);
    pEnv.connect(masterGain);
    pluck.start(time);
    pluck.stop(time + stepLen * 1.5);

    stepIndex += 1;
  }

  function renderProgress() {
    const track = TRACKS[trackIdx];
    const pct = Math.min(100, Math.max(0, (positionSec / track.duration) * 100));
    fillEl.style.width = `${pct.toFixed(2)}%`;
    elapsedEl.textContent = formatTime(positionSec);
    durationEl.textContent = formatTime(track.duration);
    scrubber.setAttribute('aria-valuenow', String(Math.round(pct)));
  }

  function updateEqBars() {
    if (!playing || reducedMotion) {
      eqBars.forEach((bar) => {
        bar.style.height = '4px';
      });
      return;
    }
    if (analyser && freqData) {
      analyser.getByteFrequencyData(freqData);
      eqBars.forEach((bar, i) => {
        const val = freqData[i * 2 + 1] || 0;
        const h = 4 + (val / 255) * 12;
        bar.style.height = `${h.toFixed(1)}px`;
      });
    }
  }

  function tick(now) {
    if (!playing) {
      rafId = 0;
      return;
    }
    const dt = Math.min(0.1, (now - lastTick) / 1000 || 0.016);
    lastTick = now;
    positionSec += dt;

    const track = TRACKS[trackIdx];
    if (positionSec >= track.duration) {
      loadTrack((trackIdx + 1) % TRACKS.length, true);
      return;
    }

    if (audioCtx && audioCtx.state === 'running') {
      const stepLen = 60 / track.bpm / 2;
      while (nextStepTime < audioCtx.currentTime + 0.14) {
        triggerSynthStep(nextStepTime);
        nextStepTime += stepLen;
      }
    }

    renderProgress();
    updateEqBars();
    rafId = requestAnimationFrame(tick);
  }

  function loadTrack(idx, keepPlaying = playing) {
    trackIdx = (idx + TRACKS.length) % TRACKS.length;
    const track = TRACKS[trackIdx];
    titleEl.textContent = track.title;
    artistEl.textContent = track.artist;
    artEl.src = track.art;
    positionSec = 0;
    stepIndex = 0;
    renderProgress();
    if (keepPlaying && audioCtx) {
      nextStepTime = audioCtx.currentTime + 0.03;
    }
  }

  async function togglePlay() {
    ensureAudio();
    if (audioCtx && audioCtx.state === 'suspended') {
      await audioCtx.resume();
    }
    playing = !playing;
    dock.classList.toggle('is-playing', playing);
    playBtn.setAttribute('aria-label', playing ? 'Pause preview' : 'Play preview');
    if (playing) {
      lastTick = performance.now();
      if (audioCtx) nextStepTime = audioCtx.currentTime + 0.03;
      if (!rafId) rafId = requestAnimationFrame(tick);
    } else {
      updateEqBars();
    }
  }

  playBtn.addEventListener('click', togglePlay);
  prevBtn?.addEventListener('click', () => loadTrack(trackIdx - 1));
  nextBtn?.addEventListener('click', () => loadTrack(trackIdx + 1));

  muteBtn?.addEventListener('click', () => {
    muted = !muted;
    muteBtn.setAttribute('aria-pressed', String(muted));
    if (masterGain && audioCtx) {
      masterGain.gain.setTargetAtTime(muted ? 0 : 0.16, audioCtx.currentTime, 0.03);
    }
  });

  const seekAtClientX = (clientX) => {
    const rect = scrubber.getBoundingClientRect();
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
    positionSec = ratio * TRACKS[trackIdx].duration;
    renderProgress();
  };

  let scrubbing = false;
  scrubber.addEventListener('pointerdown', (e) => {
    scrubbing = true;
    scrubber.setPointerCapture(e.pointerId);
    seekAtClientX(e.clientX);
  });
  scrubber.addEventListener('pointermove', (e) => {
    if (scrubbing) seekAtClientX(e.clientX);
  });
  scrubber.addEventListener('pointerup', () => {
    scrubbing = false;
  });

  loadTrack(0, false);
}

setupScrollHeader();
setupScrollReveal();
setupShowcaseTabs();
setupComparisonSlider();
setupOsSwitcher();
setupCopyButtons();
setupNowPlayingBar();
