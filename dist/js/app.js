const invoke = (cmd, args = {}) => window.__TAURI__.core.invoke(cmd, args);
const IS_MINI_WINDOW = !!window.__IS_MINIPLAYER_WINDOW || new URLSearchParams(window.location.search).get('mini') === '1';

const state = {
  store: {
    tracks: [],
    coverRules: {},
    playlists: [],
    favorites: [],
    pinnedAlbums: [],
    session: { musicUserToken: null, userName: 'lucaciu', storefront: 'us', hasMusickitAuth: false },
    spotifySession: { clientId: '', accessToken: null, refreshToken: null, expiresAt: 0, userName: '', product: '', country: '', hasSpotifyAuth: false },
    settings: {
      musicFolders: [],
      defaultShaderPreset: 'liquid_pulse',
      autoAppleMotion: true,
      ambientGlowIntensity: 0.85,
      audioReactiveCovers: true,
      theme: localStorage.getItem('am_theme') || 'itunes',
      darkMode: localStorage.getItem('am_dark_mode') === 'true',
    },
  },
  charts: [],
  applePlaylists: [],
  appleAlbums: [],
  appleRecent: [],
  appleFavorites: [],
  cloudSongs: [],
  unreleasedFilter: 'uploads', // 'uploads' | 'all' | 'albums'
  unreleasedQuery: '',
  recentsFilter: 'songs', // 'songs' | 'albums'
  applePlaylistTracks: new Map(),
  spotifyPlaylists: [],
  spotifyAlbums: [],
  spotifyRecent: [],
  spotifySavedTracks: [],
  spotifyPlaylistTracks: new Map(),
  spotifyPlayer: null,
  spotifyDeviceId: null,
  spotifyPosMs: 0,
  spotifyDurMs: 0,
  spotifyPollTimer: null,
  usingSpotifySdk: false,
  musicKit: null,
  usingMusicKit: false,
  appleWebReady: false,
  appleWebAuthorized: false,
  appleWebStartedSec: 0,
  appleWebEnding: false,
  appleWebNoticeShown: false,
  selectedTrack: null,
  miniPlayer: false,
  miniTab: null, // null | 'queue' | 'lyrics'
  miniQueueSub: 'next', // 'next' | 'history'
  miniAutoplay: true,
  playHistory: [],
  playGeneration: 0,
  searchResults: null,
  searchQuery: '',
  view: 'home', // home | covers | search | albums | songs | favorites | playlist | apple_playlist | album_detail | settings
  viewArg: null,
  history: [],
  queue: [],
  queueIndex: -1,
  currentTrack: null,
  isPlaying: false,
  shuffle: false,
  repeat: false,
  lyrics: [], // [{ time, text }]
  plainLyrics: '',
  lyricsSource: '',
  lyricsProvider: '',
  aiLyricsBusyTrackId: null,
  modalState: null,
};

const IS_MAC_PLATFORM = /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');

const audioDeckA = document.getElementById('audio-player');
const audioDeckB = document.getElementById('audio-player-b');
let audioEl = audioDeckA;
window.coverShaderEngine.bindAudioElement(audioDeckA);
window.coverShaderEngine.bindAudioElement(audioDeckB);
window.FluidUI.installPointerPressFeedback();

let automixTimer = null;
let automixMkTimer = null;
let automixStage = null; // { gen, trackId, promise, url, ready }

function setDeckMediaSource(deck, url) {
  if (!deck) return;
  // On macOS WKWebView, setting crossOrigin='anonymous' on tauri:// -> asset:// or 127.0.0.1
  // triggers WebKit/AVFoundation CORS rejection or WebAudio MediaElementSource muting.
  const isCorsSafe =
    !IS_MAC_PLATFORM &&
    (!url ||
      url.startsWith('http://127.0.0.1:') ||
      url.startsWith('http://localhost:') ||
      url.startsWith('asset:') ||
      url.startsWith('blob:'));
  if (isCorsSafe) {
    deck.crossOrigin = 'anonymous';
  } else {
    deck.removeAttribute('crossorigin');
  }
  deck.src = url;
}

async function resolveLocalAudioSrc(filePath) {
  if (!filePath) return '';
  if (IS_MAC_PLATFORM) {
    try {
      const res = await invoke('resolve_local_file_stream', { filePath });
      if (res?.proxyUrl) return res.proxyUrl;
    } catch (_) {}
  }
  return window.toFileSrc(filePath);
}

let currentVolume = 0.85;
let seekScrubber = null;
let fsSeekScrubber = null;
let volScrubber = null;
let fsVolScrubber = null;
let ampSeekScrubber = null;
let ampVolScrubber = null;

function updatePlaybackProgressUI(cur, dur) {
  const safeCur = Math.max(0, cur || 0);
  const safeDur = Math.max(0, dur || 0);
  const rem = Math.max(0, safeDur - safeCur);
  const curStr = fmtTime(safeCur);
  const remStr = safeDur > 0 ? `-${fmtTime(rem)}` : '-0:00';

  document.getElementById('time-current').textContent = curStr;
  document.getElementById('time-remaining').textContent = remStr;
  document.getElementById('fs-time-current').textContent = curStr;
  document.getElementById('fs-time-remaining').textContent = remStr;
  const ampCur = document.getElementById('amp-time-cur');
  const ampRem = document.getElementById('amp-time-rem');
  if (ampCur) ampCur.textContent = curStr;
  if (ampRem) ampRem.textContent = remStr;

  const ratio = safeDur > 0 ? safeCur / safeDur : 0;
  if (seekScrubber) seekScrubber.setRatio(ratio);
  if (fsSeekScrubber) fsSeekScrubber.setRatio(ratio);
  if (ampSeekScrubber) ampSeekScrubber.setRatio(ratio);
  if (!IS_MINI_WINDOW && state.miniPlayer) {
    state.lastKnownCur = safeCur;
    state.lastKnownDur = safeDur;
    broadcastMiniSync(false);
  }
}

// Physical Swipeable Now Playing Sheet (Interruptible + Momentum Projection)
const sheetEl = document.getElementById('fullscreen-overlay');
const sheetScrim = document.getElementById('fs-scrim');
const appShellEl = document.getElementById('app-shell');
let isSheetOpen = false;

const sheetSpring = new window.FluidUI.FluidSpring(window.innerHeight || 900, (y) => {
  const h = Math.max(window.innerHeight, 500);
  const progress = Math.max(0, Math.min(1, 1 - y / h));
  sheetEl.style.transform = `translate3d(0, ${y.toFixed(2)}px, 0)`;
  sheetEl.style.opacity = Math.min(1, 0.25 + progress * 0.75).toFixed(3);
  sheetScrim.style.opacity = (progress * 0.9).toFixed(3);

  // Subtle background push-back ("dim to focus")
  const shellScale = 1 - progress * 0.036;
  appShellEl.style.transform = `scale(${shellScale.toFixed(4)})`;
  appShellEl.style.opacity = (1 - progress * 0.25).toFixed(3);
});

let isWindowVisualizerOpen = false;
let currentFsTab = 'split'; // 'split' | 'showcase' | 'visualizer'

window.itunesVisualizer?.setPlayingCheck(() => state.isPlaying);

function syncVisualizerSizeButtons() {
  const cur = window.itunesVisualizer?.sizePreset || 'large';
  document.querySelectorAll('[data-viz-size]').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.vizSize === cur);
  });
}

function mountVisualizerFor(target) {
  if (!window.itunesVisualizer) return;
  const isFs = target === 'fs';
  const suffix = isFs ? 'fs-viz' : 'it-viz';
  window.itunesVisualizer.mount({
    id: target,
    canvas: document.getElementById(`${suffix}-canvas`),
    infoCardEl: document.getElementById(`${suffix}-info`),
    artEl: document.getElementById(`${suffix}-art`),
    titleEl: document.getElementById(`${suffix}-title`),
    artistEl: document.getElementById(`${suffix}-artist`),
    albumEl: document.getElementById(`${suffix}-album`),
    statusEl: document.getElementById(`${suffix}-status`),
  });
  const t = state.currentTrack;
  window.itunesVisualizer.notifyTrack(t, t ? window.motionCovers.getStaticArt(t) : '');
  syncVisualizerSizeButtons();
}

function setWindowVisualizer(open) {
  const stage = document.getElementById('it-visualizer-stage');
  const btn = document.getElementById('it-btn-expand');
  isWindowVisualizerOpen = !!open;
  if (stage) {
    stage.classList.toggle('hidden', !isWindowVisualizerOpen);
    stage.setAttribute('aria-hidden', isWindowVisualizerOpen ? 'false' : 'true');
  }
  btn?.classList.toggle('active', isWindowVisualizerOpen);
  if (isWindowVisualizerOpen) {
    mountVisualizerFor('window');
  } else {
    window.itunesVisualizer?.unmount('window');
  }
}

function setFullscreenTab(tab) {
  currentFsTab = tab;
  const overlay = document.getElementById('fullscreen-overlay');
  const vizPane = document.getElementById('fs-visualizer-pane');
  document.getElementById('fs-tab-split')?.classList.toggle('active', tab === 'split');
  document.getElementById('fs-tab-showcase')?.classList.toggle('active', tab === 'showcase');
  document.getElementById('fs-tab-visualizer')?.classList.toggle('active', tab === 'visualizer');

  overlay?.classList.toggle('showcase-mode', tab === 'showcase');
  overlay?.classList.toggle('visualizer-mode', tab === 'visualizer');
  if (vizPane) {
    vizPane.classList.toggle('hidden', tab !== 'visualizer');
    vizPane.setAttribute('aria-hidden', tab === 'visualizer' ? 'false' : 'true');
  }
  if (tab === 'visualizer' && isSheetOpen) {
    mountVisualizerFor('fs');
  } else {
    window.itunesVisualizer?.unmount('fs');
  }
}

function openFullscreenSheet(velocity = null, initialTab = null) {
  if (isWindowVisualizerOpen) setWindowVisualizer(false);
  isSheetOpen = true;
  sheetEl.classList.add('is-open');
  sheetEl.setAttribute('aria-hidden', 'false');
  invoke('set_fullscreen_mode', { enabled: true }).catch(() => {});
  if (fsVolScrubber) fsVolScrubber.setRatio(currentVolume);
  if (initialTab) setFullscreenTab(initialTab);
  else if (currentFsTab === 'visualizer') mountVisualizerFor('fs');
  updateNowPlayingUI();
  sheetSpring.setTarget(0, {
    dampingRatio: velocity ? 0.84 : 1.0,
    response: 0.36,
    velocity,
  });
}

function closeFullscreenSheet(velocity = null) {
  isSheetOpen = false;
  window.itunesVisualizer?.unmount('fs');
  sheetEl.setAttribute('aria-hidden', 'true');
  invoke('set_fullscreen_mode', { enabled: false }).catch(() => {});
  const h = Math.max(window.innerHeight, 500);
  sheetSpring.setTarget(h, {
    dampingRatio: 1.0,
    response: 0.34,
    velocity,
    onRest: () => {
      if (!isSheetOpen) sheetEl.classList.remove('is-open');
    },
  });
}

window.addEventListener('resize', () => {
  if (!isSheetOpen && !sheetSpring.animating) {
    const h = Math.max(window.innerHeight, 500);
    sheetSpring.snap(h);
  }
});

// 1:1 Pointer Gesture on Sheet Drag Zone (interruptible mid-flight)
(function setupSheetGesture() {
  const dragZone = document.getElementById('fs-drag-zone');
  if (!dragZone) return;
  const vt = new window.FluidUI.VelocityTracker();
  let dragging = false;
  let startClientY = 0;
  let startSheetY = 0;

  dragZone.addEventListener('pointerdown', (e) => {
    if (e.button !== 0 || e.target.closest('button')) return;
    e.preventDefault();
    dragging = true;
    sheetSpring.stop(); // Catch sheet mid-flight!
    dragZone.setPointerCapture(e.pointerId);
    startClientY = e.clientY;
    startSheetY = sheetSpring.value;
    vt.reset();
    vt.add(e.clientY);
  });

  dragZone.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    vt.add(e.clientY);
    const dy = e.clientY - startClientY;
    let nextY = startSheetY + dy;
    const h = Math.max(window.innerHeight, 500);
    if (nextY < 0) {
      nextY = window.FluidUI.rubberband(nextY, h * 0.35, 0.45);
    }
    sheetSpring.snap(nextY);
  });

  const finishDrag = (e) => {
    if (!dragging) return;
    dragging = false;
    try { dragZone.releasePointerCapture(e.pointerId); } catch (_) {}
    const h = Math.max(window.innerHeight, 500);
    const vy = vt.velocity();
    const projectedY = sheetSpring.value + window.FluidUI.project(vy, 0.996);
    if (projectedY > h * 0.28) {
      closeFullscreenSheet(vy);
    } else {
      openFullscreenSheet(vy);
    }
  };

  dragZone.addEventListener('pointerup', finishDrag);
  dragZone.addEventListener('pointercancel', finishDrag);
})();

// Anchored Materializing Modal Controller
function createModalController(backdropId, cardId) {
  const backdrop = document.getElementById(backdropId);
  const card = document.getElementById(cardId);
  let isOpen = false;
  const spring = new window.FluidUI.FluidSpring(0, (p) => {
    const scale = 0.86 + p * 0.14;
    const blurPx = (1 - p) * 10;
    backdrop.style.opacity = Math.max(0, Math.min(1, p)).toFixed(3);
    card.style.opacity = Math.max(0, Math.min(1, p * 1.15)).toFixed(3);
    card.style.transform = `scale(${scale.toFixed(4)})`;
    card.style.filter = blurPx > 0.2 ? `blur(${blurPx.toFixed(1)}px)` : 'none';
    if (!isSheetOpen) {
      const shellScale = 1 - p * 0.022;
      appShellEl.style.transform = `scale(${shellScale.toFixed(4)})`;
    }
  });

  return {
    open(triggerEl = null) {
      isOpen = true;
      backdrop.classList.add('is-open');
      backdrop.setAttribute('aria-hidden', 'false');
      card.style.transformOrigin = triggerEl
        ? window.FluidUI.computeOriginFromTrigger(triggerEl, card)
        : '50% 50%';
      spring.setTarget(1, { dampingRatio: 1.0, response: 0.34 });
    },
    close() {
      if (!isOpen) return;
      isOpen = false;
      backdrop.setAttribute('aria-hidden', 'true');
      spring.setTarget(0, {
        dampingRatio: 1.0,
        response: 0.28,
        onRest: () => {
          if (!isOpen) backdrop.classList.remove('is-open');
        },
      });
    },
    isOpen: () => isOpen,
  };
}

const coverModalCtrl = createModalController('cover-modal', 'cover-modal-card');
const loginModalCtrl = createModalController('login-modal', 'login-modal-card');
const infoModalCtrl = createModalController('info-modal', 'info-modal-card');
const shareModalCtrl = createModalController('share-modal', 'share-modal-card');
const confirmModalCtrl = createModalController('confirm-modal', 'confirm-modal-card');

let _confirmResolve = null;

function showConfirmModal({ title = 'Confirm', message = 'Are you sure?', confirmText = 'Delete', danger = true, triggerEl = null }) {
  return new Promise((resolve) => {
    if (_confirmResolve) _confirmResolve(false);
    _confirmResolve = resolve;
    const titleEl = document.getElementById('cm-title');
    const msgEl = document.getElementById('cm-message');
    const okBtn = document.getElementById('cm-confirm');
    if (titleEl) titleEl.textContent = title;
    if (msgEl) msgEl.textContent = message;
    if (okBtn) {
      okBtn.textContent = confirmText;
      okBtn.classList.toggle('danger', !!danger);
      okBtn.classList.toggle('primary', !danger);
    }
    confirmModalCtrl.open(triggerEl);
  });
}

function settleConfirmModal(result) {
  confirmModalCtrl.close();
  if (_confirmResolve) {
    const fn = _confirmResolve;
    _confirmResolve = null;
    fn(!!result);
  }
}

document.getElementById('cm-cancel')?.addEventListener('click', () => settleConfirmModal(false));
document.getElementById('cm-close')?.addEventListener('click', () => settleConfirmModal(false));
document.getElementById('cm-confirm')?.addEventListener('click', () => settleConfirmModal(true));
document.getElementById('confirm-modal')?.addEventListener('pointerdown', (e) => {
  if (e.target.id === 'confirm-modal') settleConfirmModal(false);
});

// ============================================================================
// Utilities & Toast
// ============================================================================
function toast(msg) {
  const wrap = document.getElementById('toast-container');
  const el = document.createElement('div');
  el.className = 'toast';
  el.textContent = msg;
  wrap.appendChild(el);
  setTimeout(() => {
    el.style.opacity = '0';
    el.style.transition = 'opacity 0.3s';
    setTimeout(() => el.remove(), 300);
  }, 3200);
}

function fmtTime(sec) {
  if (!Number.isFinite(sec) || sec < 0) return '0:00';
  const s = Math.floor(sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r < 10 ? '0' : ''}${r}`;
}

function escapeHtml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizeKey(a, b) {
  const clean = (s) =>
    String(s || '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, '')
      .split(/\s+/)
      .filter(Boolean)
      .join(' ');
  return `${clean(a)}::${clean(b)}`;
}

let _cachedTracksRef = null;
let _cachedAlbums = [];
let _cachedArtists = [];
const albumDetailCache = new Map();
const artistDetailCache = new Map();

function extractPrimaryArtist(artistStr) {
  const s = String(artistStr || 'Unknown Artist').trim();
  const part = s.split(/\s*(?:,|&|\bfeat\.?\b|\bft\.?\b|\bfeaturing\b|\/)\s*/i)[0];
  return (part || s).trim() || 'Unknown Artist';
}

function getAlbumGroupKey(t) {
  const cleanPart = (v) =>
    String(v || '')
      .trim()
      .toLowerCase()
      .replace(/[^\p{L}\p{N}\s]/gu, '')
      .split(/\s+/)
      .filter(Boolean)
      .join(' ');
  const albNorm = cleanPart(t.album || 'Unknown Album');
  if (!albNorm || albNorm === 'unknown album' || albNorm === 'local library') {
    return t.albumKey || normalizeKey(t.artist, t.album);
  }
  const rawArt = String(t.artworkUrl || t.artworkPath || '').trim();
  const artSig = rawArt.replace(/\/\d+x\d+[a-z]*\.[a-z]+(?:\?.*)?$/i, '').toLowerCase();
  if (artSig) {
    return `art:${artSig}::${albNorm}`;
  }
  const primaryNorm = cleanPart(extractPrimaryArtist(t.artist));
  return `pa:${primaryNorm}::${albNorm}`;
}

function computeAlbumAndArtistGroups(tracks) {
  const albumMap = new Map();
  const artistMap = new Map();

  for (const t of tracks || []) {
    const gKey = getAlbumGroupKey(t);
    const baseAlbumKey = t.albumKey || normalizeKey(t.artist, t.album);
    const leadArtist = extractPrimaryArtist(t.artist);
    if (!albumMap.has(gKey)) {
      albumMap.set(gKey, {
        albumKey: baseAlbumKey,
        groupKey: gKey,
        title: t.album || 'Unknown Album',
        artist: leadArtist,
        _leadArtists: new Set([leadArtist]),
        artworkPath: t.artworkPath,
        artworkUrl: t.artworkUrl,
        addedAt: Number(t.addedAt) || 0,
        tracks: [],
      });
    }
    const ag = albumMap.get(gKey);
    ag.tracks.push(t);
    ag.addedAt = Math.max(ag.addedAt || 0, Number(t.addedAt) || 0);
    ag._leadArtists.add(leadArtist);
    if (t.artist && t.artist.length < ag.artist.length) {
      ag.artist = leadArtist;
    }
    if (!ag.artworkPath && t.artworkPath) ag.artworkPath = t.artworkPath;
    if (!ag.artworkUrl && t.artworkUrl) ag.artworkUrl = t.artworkUrl;

    const artKey = leadArtist.trim().toLowerCase();
    if (!artistMap.has(artKey)) {
      artistMap.set(artKey, {
        name: leadArtist,
        artworkPath: t.artworkPath,
        artworkUrl: t.artworkUrl,
        tracks: [],
        albumKeys: new Set(),
      });
    }
    const artG = artistMap.get(artKey);
    artG.tracks.push(t);
    artG.albumKeys.add(gKey);
    if (!artG.artworkPath && t.artworkPath) artG.artworkPath = t.artworkPath;
    if (!artG.artworkUrl && t.artworkUrl) artG.artworkUrl = t.artworkUrl;
  }

  const albums = Array.from(albumMap.values()).map((ag) => {
    if (ag._leadArtists.size > 3) {
      ag.artist = 'Various Artists';
    } else if (ag._leadArtists.size > 1) {
      ag.artist = Array.from(ag._leadArtists).slice(0, 2).join(' & ');
    }
    delete ag._leadArtists;
    return ag;
  });
  const artists = Array.from(artistMap.values()).sort((a, b) => b.tracks.length - a.tracks.length);
  return { albums, artists };
}

function ensureLibraryGrouping() {
  const tracks = state.store.tracks || [];
  if (_cachedTracksRef === tracks) return;
  _cachedTracksRef = tracks;
  const grouped = computeAlbumAndArtistGroups(tracks);
  _cachedAlbums = grouped.albums;
  _cachedArtists = grouped.artists;
}

function groupAlbums(tracks) {
  if (tracks === state.store.tracks) {
    ensureLibraryGrouping();
    return _cachedAlbums;
  }
  return computeAlbumAndArtistGroups(tracks).albums;
}

function groupArtists(tracks) {
  if (tracks === state.store.tracks) {
    ensureLibraryGrouping();
    return _cachedArtists;
  }
  return computeAlbumAndArtistGroups(tracks).artists;
}

function updateAmbientColors(track) {
  const rule = window.motionCovers.resolveRule(track, state.store);
  let c1 = rule?.glowPrimary;
  let c2 = rule?.glowSecondary;
  if (!c1 || !c2) {
    const palettes = [
      ['#fa243c', '#7c3aed'],
      ['#3b82f6', '#06b6d4'],
      ['#f59e0b', '#ef4444'],
      ['#10b981', '#2563eb'],
      ['#ec4899', '#8b5cf6'],
    ];
    const seed = (track?.title || 'a').charCodeAt(0) % palettes.length;
    [c1, c2] = palettes[seed];
  }
  document.documentElement.style.setProperty('--glow-1', c1);
  document.documentElement.style.setProperty('--glow-2', c2);
}

// ============================================================================
// Navigation & Bootstrap
// ============================================================================
function navigate(view, arg = null, pushHistory = true) {
  if (pushHistory && state.view) {
    state.history.push({ view: state.view, arg: state.viewArg });
  }
  state.view = view;
  state.viewArg = arg;
  document.getElementById('btn-nav-back').disabled = state.history.length === 0;

  document.querySelectorAll('.nav-item').forEach((btn) => {
    const v = btn.dataset.view;
    btn.classList.toggle('active', v === view && (!arg || btn.dataset.arg === arg));
  });

  document.querySelectorAll('.it-scope-tab').forEach((btn) => {
    btn.classList.toggle('active', btn.dataset.view === view);
  });

  renderCurrentView();
}

function refreshSidebarBadges() {
  document.getElementById('badge-song-count').textContent = state.store.tracks.length;
  const coverCount = Object.keys(state.store.coverRules || {}).length;
  document.getElementById('badge-cover-count').textContent = coverCount;
  const localUploads = state.store.tracks.filter((t) => t.sourceType === 'local_upload');
  const cloudUploads = state.cloudSongs.filter((t) => t.sourceType === 'cloud_upload').length
    || state.store.tracks.filter((t) => t.sourceType === 'cloud_upload').length;
  const unreleasedCount = cloudUploads + localUploads.length;
  const unrBadge = document.getElementById('badge-unreleased-count');
  if (unrBadge) unrBadge.textContent = unreleasedCount;

  const statusEl = document.getElementById('itunes-status-text');
  if (statusEl) {
    statusEl.textContent = `${state.store.tracks.length} songs • ${coverCount} animated covers`;
  }

  const plWrap = document.getElementById('sidebar-playlists');
  plWrap.innerHTML = '';
  for (const pl of state.store.playlists || []) {
    const btn = document.createElement('button');
    btn.className = `nav-item${state.view === 'playlist' && state.viewArg === pl.id ? ' active' : ''}`;
    btn.dataset.view = 'playlist';
    btn.dataset.arg = pl.id;
    btn.innerHTML = `<svg class="mod-nav-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><circle cx="4" cy="6" r="1"/><circle cx="4" cy="12" r="1"/><circle cx="4" cy="18" r="1"/></svg><img class="it-src-icon" src="icons/itunes4/src-playlist.png" alt="" /><span>${escapeHtml(pl.title)}</span>`;
    btn.onclick = () => navigate('playlist', pl.id);
    plWrap.appendChild(btn);
  }

  const appleSec = document.getElementById('sidebar-apple-section');
  const appleWrap = document.getElementById('sidebar-apple-playlists');
  const applePlaylists = dedupeApplePlaylists(state.applePlaylists);
  if (applePlaylists.length > 0 && state.store.session?.hasMusickitAuth) {
    appleSec.classList.remove('hidden');
    appleWrap.innerHTML = '';
    for (const pl of applePlaylists) {
      const btn = document.createElement('button');
      btn.className = `nav-item${state.view === 'apple_playlist' && state.viewArg === pl.id ? ' active' : ''}`;
      btn.dataset.view = 'apple_playlist';
      btn.dataset.arg = pl.id;
      btn.innerHTML = `<svg class="mod-nav-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/></svg><img class="it-src-icon" src="icons/itunes4/src-playlist.png" alt="" /><span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(pl.title)}</span>`;
      btn.onclick = () => navigate('apple_playlist', pl.id);
      appleWrap.appendChild(btn);
    }
  } else {
    appleSec.classList.add('hidden');
    appleWrap.innerHTML = '';
  }

  const spSec = document.getElementById('sidebar-spotify-section');
  const spWrap = document.getElementById('sidebar-spotify-playlists');
  const spPlaylists = state.spotifyPlaylists || [];
  if (spSec && spWrap) {
    if (spPlaylists.length > 0 && state.store.spotifySession?.hasSpotifyAuth) {
      spSec.classList.remove('hidden');
      spWrap.innerHTML = '';
      for (const pl of spPlaylists) {
        const btn = document.createElement('button');
        btn.className = `nav-item${state.view === 'spotify_playlist' && state.viewArg === pl.id ? ' active' : ''}`;
        btn.dataset.view = 'spotify_playlist';
        btn.dataset.arg = pl.id;
        btn.innerHTML = `<svg class="mod-nav-svg" viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/></svg><img class="it-src-icon" src="icons/itunes4/src-playlist.png" alt="" /><span style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(pl.title)}</span>`;
        btn.onclick = () => navigate('spotify_playlist', pl.id);
        spWrap.appendChild(btn);
      }
    } else {
      spSec.classList.add('hidden');
      spWrap.innerHTML = '';
    }
  }
}

function updateAccountUI() {
  const sess = state.store.session || {};
  const sp = state.store.spotifySession || {};
  const isApple = !!(sess.hasMusickitAuth && sess.musicUserToken) && !state.appleAuthExpired;
  const isSpotify = !!(sp.hasSpotifyAuth && sp.accessToken);
  const dot = document.getElementById('account-dot');
  const label = document.getElementById('account-label');
  dot.classList.toggle('online', isApple || isSpotify);
  if (state.appleAuthExpired && !isSpotify) {
    label.textContent = 'Session Expired';
  } else if (isApple && isSpotify) {
    label.textContent = `${sess.userName || 'Apple'} + Spotify`;
  } else if (isApple) {
    label.textContent = `${sess.userName || 'Apple Music'} (${(sess.storefront || 'us').toUpperCase()})`;
  } else if (isSpotify) {
    label.textContent = `${sp.userName || 'Spotify'} (${(sp.country || 'US').toUpperCase()})`;
  } else {
    label.textContent = 'Sign In';
  }
}

async function initMusicKit() {
  const sess = state.store.session || {};
  if (!sess.hasMusickitAuth || !sess.musicUserToken) {
    state.musicKit = null;
    return;
  }
  const waitForMK = () =>
    new Promise((resolve) => {
      if (window.MusicKit) return resolve(window.MusicKit);
      let tries = 0;
      const t = setInterval(() => {
        tries++;
        if (window.MusicKit || tries > 30) {
          clearInterval(t);
          resolve(window.MusicKit || null);
        }
      }, 250);
    });

  try {
    const MK = await waitForMK();
    if (!MK) return;
    const devToken = await invoke('get_musickit_dev_token');
    let inst;
    try {
      inst = MK.getInstance();
    } catch (_) {
      await MK.configure({
        developerToken: devToken,
        app: { name: 'Apple Music Rust', build: '1.0.0' },
      });
      inst = MK.getInstance();
    }
    inst.musicUserToken = sess.musicUserToken;
    inst.storefrontId = sess.storefront || 'us';
    inst.volume = currentVolume;

    if (!inst.__rustBound) {
      inst.__rustBound = true;
      inst.addEventListener('playbackTimeDidChange', (e) => {
        if (!state.usingMusicKit) return;
        const cur = e.currentPlaybackTime || 0;
        const dur = inst.currentPlaybackDuration || state.currentTrack?.duration || 0;
        updatePlaybackProgressUI(cur, dur);
        syncLyricsHighlight(cur);
      });
      inst.addEventListener('playbackStateDidChange', () => {
        if (!state.usingMusicKit) return;
        const ps = inst.playbackState;
        // 2 = playing, 3 = paused, 10 = completed
        state.isPlaying = ps === 2 || ps === MK.PlaybackStates?.playing;
        window.coverShaderEngine.setPlaying(state.isPlaying);
        updatePlayButtons();
        if (ps === 10 || ps === MK.PlaybackStates?.completed) {
          if (state.repeat) {
            inst.seekToTime(0);
            inst.play().catch(() => {});
          } else {
            playNext();
          }
        }
      });
    }
    state.musicKit = inst;
  } catch (e) {
    console.warn('[MusicKit] Init skipped/fallback:', e);
  }
}

function dedupeApplePlaylists(list) {
  if (!Array.isArray(list)) return [];
  const byId = new Set();
  const bySig = new Map();
  const byCover = new Map();
  const out = [];
  for (const pl of list) {
    if (!pl) continue;
    const id = String(pl.id || '').trim();
    if (id && byId.has(id)) continue;

    const normTitle = String(pl.title || '').trim().toLowerCase();
    const count = Number(pl.trackCount ?? pl.track_count ?? 0);
    const cover = String(pl.cover || '').trim();
    const sig = normTitle ? `${normTitle}::${count}` : '';
    const coverSig = normTitle && cover ? `${normTitle}::${cover}` : '';

    if (sig && bySig.has(sig)) {
      const prevIdx = bySig.get(sig);
      if (!out[prevIdx].cover && cover) {
        out[prevIdx] = pl;
      }
      if (id) byId.add(id);
      continue;
    }
    if (coverSig && byCover.has(coverSig)) {
      const prevIdx = byCover.get(coverSig);
      const prevCount = Number(out[prevIdx].trackCount ?? out[prevIdx].track_count ?? 0);
      if (count > prevCount) {
        out[prevIdx] = pl;
      }
      if (id) byId.add(id);
      continue;
    }

    const idx = out.length;
    out.push(pl);
    if (id) byId.add(id);
    if (sig) bySig.set(sig, idx);
    if (coverSig) byCover.set(coverSig, idx);
  }
  return out;
}

async function loadAppleAccountData() {
  const sess = state.store.session || {};
  if (!sess.hasMusickitAuth || !sess.musicUserToken) {
    state.applePlaylists = [];
    state.appleAlbums = [];
    state.appleRecent = [];
    refreshSidebarBadges();
    return;
  }

  initMusicKit();

  try {
    const safeInvoke = (cmd) =>
      invoke(cmd).then((data) => ({ ok: true, data })).catch((err) => ({ ok: false, err: String(err) }));
    const [plsR, albsR, recR, favsR] = await Promise.all([
      safeInvoke('get_apple_playlists'),
      safeInvoke('get_apple_library_albums'),
      safeInvoke('get_apple_recent_played'),
      safeInvoke('get_apple_favorites_tracks'),
    ]);

    const authErr = [plsR, albsR, favsR].find(
      (r) => !r.ok && (r.err.includes('401') || r.err.includes('403') || r.err.toLowerCase().includes('rejected'))
    );
    if (authErr) {
      state.appleAuthExpired = true;
      updateAccountUI();
      toast('Apple Music session expired — click Sign In to reconnect your account');
    } else {
      state.appleAuthExpired = false;
      updateAccountUI();
    }

    state.applePlaylists = dedupeApplePlaylists(plsR.ok && Array.isArray(plsR.data) ? plsR.data : []);
    state.appleAlbums = albsR.ok && Array.isArray(albsR.data) ? albsR.data : [];
    state.appleRecent = recR.ok && Array.isArray(recR.data) ? recR.data : [];
    state.appleFavorites = favsR.ok && Array.isArray(favsR.data) ? favsR.data : [];
    refreshSidebarBadges();
    if (state.appleFavorites.length) prefetchTrackList(state.appleFavorites.slice(0, 4));
    if (state.view === 'home' || state.view === 'favorites') renderCurrentView();

    // Fetch full cloud library songs (including uploaded unreleased tracks) in background
    invoke('get_apple_library_songs')
      .then((songs) => {
        if (Array.isArray(songs) && songs.length) {
          state.cloudSongs = songs;
          // Refresh store tracks with merged cloud songs
          invoke('get_bootstrap_state').then((st) => {
            if (st?.tracks) state.store.tracks = st.tracks;
            refreshSidebarBadges();
            if (state.view === 'unreleased' || state.view === 'recents' || state.view === 'songs' || state.view === 'albums') {
              renderCurrentView();
            }
          }).catch(() => {});
        }
      })
      .catch(() => {});
  } catch (e) {
    console.warn('[Apple Account Load]', e);
  }
}

let spotifySdkLoading = false;
function initSpotifyWebPlaybackSdk() {
  const sp = state.store.spotifySession || {};
  if (!sp.hasSpotifyAuth || !sp.accessToken || sp.product !== 'premium') return;
  if (state.spotifyPlayer || spotifySdkLoading) return;
  spotifySdkLoading = true;

  const attachPlayer = () => {
    if (!window.Spotify?.Player || state.spotifyPlayer) return;
    const player = new window.Spotify.Player({
      name: 'RustTunes Desktop',
      getOAuthToken: async (cb) => {
        try {
          const fresh = await invoke('refresh_spotify_token');
          state.store.spotifySession = fresh;
          if (fresh?.accessToken) cb(fresh.accessToken);
        } catch (_) {
          const tok = state.store.spotifySession?.accessToken;
          if (tok) cb(tok);
        }
      },
      volume: currentVolume,
    });

    player.addListener('ready', ({ device_id }) => {
      state.spotifyDeviceId = device_id;
    });
    player.addListener('not_ready', () => {
      state.spotifyDeviceId = null;
    });
    player.addListener('player_state_changed', (ps) => {
      if (!ps || !state.usingSpotifySdk) return;
      state.spotifyPosMs = Number(ps.position || 0);
      state.spotifyDurMs = Number(ps.duration || 0);
      state.isPlaying = !ps.paused;
      window.coverShaderEngine?.setPlaying?.(state.isPlaying);
      updatePlayButtons();
      updatePlaybackProgressUI(state.spotifyPosMs / 1000, state.spotifyDurMs / 1000);
      syncLyricsHighlight(state.spotifyPosMs / 1000);
    });
    player.addListener('account_error', () => {
      toast('Spotify Premium is required for Web Playback SDK streaming');
    });
    player.connect().then((ok) => {
      if (ok) state.spotifyPlayer = player;
      spotifySdkLoading = false;
    }).catch(() => {
      spotifySdkLoading = false;
    });
  };

  if (window.Spotify?.Player) {
    attachPlayer();
    return;
  }
  window.onSpotifyWebPlaybackSDKReady = attachPlayer;
  const s = document.createElement('script');
  s.src = 'https://sdk.scdn.co/spotify-player.js';
  s.async = true;
  document.head.appendChild(s);
}

async function loadSpotifyAccountData() {
  const sp = state.store.spotifySession || {};
  if (!sp.hasSpotifyAuth || !sp.accessToken) {
    state.spotifyPlaylists = [];
    state.spotifyAlbums = [];
    state.spotifyRecent = [];
    state.spotifySavedTracks = [];
    state.spotifyPlaylistTracks = new Map();
    refreshSidebarBadges();
    return;
  }

  initSpotifyWebPlaybackSdk();
  const safeInvoke = (cmd, args = {}) =>
    invoke(cmd, args).then((data) => ({ ok: true, data })).catch((err) => ({ ok: false, err: String(err) }));
  const [plsR, albsR, recR, savedR] = await Promise.all([
    safeInvoke('get_spotify_playlists'),
    safeInvoke('get_spotify_saved_albums'),
    safeInvoke('get_spotify_recently_played'),
    safeInvoke('get_spotify_saved_tracks'),
  ]);
  state.spotifyPlaylists = plsR.ok && Array.isArray(plsR.data) ? plsR.data : [];
  state.spotifyAlbums = albsR.ok && Array.isArray(albsR.data) ? albsR.data : [];
  state.spotifyRecent = recR.ok && Array.isArray(recR.data) ? recR.data : [];
  state.spotifySavedTracks = savedR.ok && Array.isArray(savedR.data) ? savedR.data : [];
  refreshSidebarBadges();
  if (state.view === 'home' || state.view === 'favorites') renderCurrentView();
}

function setupSpotifyAuthListener() {
  const listen = window.__TAURI__?.event?.listen;
  if (!listen) return;
  listen('spotify-login-success', async (ev) => {
    if (!ev?.payload) return;
    state.store.spotifySession = ev.payload;
    updateAccountUI();
    await loadSpotifyAccountData();
    if (document.getElementById('login-modal')?.classList.contains('is-open')) {
      syncLoginModalSpotifyState();
    }
    if (state.view === 'settings') renderCurrentView();
    toast(`Spotify connected as ${ev.payload.userName || 'User'}`);
  });
  listen('spotify-login-error', (ev) => {
    toast(`Spotify login error: ${ev?.payload || 'canceled'}`);
  });
}

const registeredFontFaces = new Set();

function toFontCssFormat(fmt) {
  if (fmt === 'otf') return 'opentype';
  if (fmt === 'ttf') return 'truetype';
  if (fmt === 'woff2') return 'woff2';
  if (fmt === 'woff') return 'woff';
  return 'truetype';
}

function getCustomFontCssName(fontId) {
  return `AMCustom_${String(fontId || '').replace(/[^a-zA-Z0-9_-]/g, '')}`;
}

function resolveFontStack(spec, customFonts = []) {
  const val = String(spec || '').trim();
  if (!val) return '';
  if (val.startsWith('custom:')) {
    const id = val.slice(7);
    const entry = (customFonts || []).find((f) => f.id === id);
    if (!entry) return '';
    return `"${getCustomFontCssName(entry.id)}", "${entry.name.replace(/"/g, '')}"`;
  }
  const clean = val.replace(/["<>]/g, '').trim();
  return clean ? `"${clean}"` : '';
}

function syncCustomFontFaces(customFonts = []) {
  let styleEl = document.getElementById('custom-fonts-style');
  if (!styleEl) {
    styleEl = document.createElement('style');
    styleEl.id = 'custom-fonts-style';
    document.head.appendChild(styleEl);
  }
  const rules = [];
  for (const font of customFonts) {
    const srcUrl = window.toFileSrc ? window.toFileSrc(font.filePath) : font.filePath;
    if (!srcUrl) continue;
    const cssName = getCustomFontCssName(font.id);
    const fmt = toFontCssFormat(font.format);
    rules.push(
      `@font-face { font-family: "${cssName}"; src: url("${srcUrl.replace(/"/g, '\\"')}") format("${fmt}"); font-display: swap; }`
    );
    if (typeof FontFace !== 'undefined' && !registeredFontFaces.has(font.id)) {
      registeredFontFaces.add(font.id);
      try {
        const ff = new FontFace(cssName, `url("${srcUrl.replace(/"/g, '\\"')}")`);
        ff.load().then((loaded) => document.fonts.add(loaded)).catch(() => {});
      } catch (_) {}
    }
  }
  styleEl.textContent = rules.join('\n');
}

function applyCustomFontsState() {
  const s = state.store.settings || {};
  const fonts = Array.isArray(s.customFonts) ? s.customFonts : [];
  syncCustomFontFaces(fonts);

  const uiStack = resolveFontStack(s.activeUiFont, fonts);
  if (uiStack) {
    document.body.style.setProperty(
      '--font-sans',
      `${uiStack}, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`
    );
    document.body.style.setProperty(
      '--font-display',
      `${uiStack}, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif`
    );
  } else {
    document.body.style.removeProperty('--font-sans');
    document.body.style.removeProperty('--font-display');
  }

  const lyrStack = resolveFontStack(s.activeLyricsFont, fonts);
  if (lyrStack) {
    document.body.style.setProperty(
      '--font-classic-lyrics',
      `${lyrStack}, "Helvetica Neue", Helvetica, Arial, sans-serif`
    );
  } else {
    document.body.style.removeProperty('--font-classic-lyrics');
  }
}

const WMP_SKINS = [
  {
    id: 'atomic',
    name: 'Atomic',
    sub: 'Neon green atom • OLED black',
    thumb: 'icons/wmp/atomic/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #1b1d22 0%, #090a0d 100%)',
    sidebarBg: '#0c0d11',
    canvasBg: '#060709',
    lcdBg: '#050806',
    lcdText: '#a8ff44',
    lcdMuted: '#65b32e',
    border: '#25331d',
    accent: '#8cff3b',
    metalText: '#e6f5dc',
    textPrimary: '#eef7e8',
    textSecondary: '#9ab38c',
  },
  {
    id: 'bluesky',
    name: 'Bluesky',
    sub: 'Cobalt sapphire gloss',
    thumb: 'icons/wmp/bluesky/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #1c4ef0 0%, #0a248f 100%)',
    sidebarBg: '#0b1846',
    canvasBg: '#08102e',
    lcdBg: '#040a24',
    lcdText: '#dbe8ff',
    lcdMuted: '#89aef7',
    border: '#1d44b8',
    accent: '#3b82f6',
    metalText: '#f0f5ff',
    textPrimary: '#edf3ff',
    textSecondary: '#a1b8e8',
  },
  {
    id: 'classic',
    name: 'WMP Classic',
    sub: 'Win98 / 2000 3D gray',
    thumb: 'icons/wmp/classic/thumb.png',
    dark: false,
    chromeBg: 'linear-gradient(180deg, #d4d0c8 0%, #d4d0c8 100%)',
    sidebarBg: '#ffffff',
    canvasBg: '#ffffff',
    lcdBg: '#000000',
    lcdText: '#00ff66',
    lcdMuted: '#b6d9be',
    border: '#808080',
    accent: '#0a246a',
    metalText: '#000000',
    textPrimary: '#111111',
    textSecondary: '#4a4a4a',
  },
  {
    id: 'compact',
    name: 'Compact',
    sub: 'WMP9 brushed graphite',
    thumb: 'icons/wmp/compact/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #4b4d54 0%, #27292f 100%)',
    sidebarBg: '#191a1f',
    canvasBg: '#121317',
    lcdBg: '#0b0e0d',
    lcdText: '#6bff8f',
    lcdMuted: '#4fa868',
    border: '#3b3e46',
    accent: '#39d353',
    metalText: '#eef0f4',
    textPrimary: '#eef1f6',
    textSecondary: '#a4aab6',
  },
  {
    id: 'headspace',
    name: 'Headspace',
    sub: 'Cyber matrix neon lime',
    thumb: 'icons/wmp/headspace/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #1d2b14 0%, #0d1409 100%)',
    sidebarBg: '#0a1007',
    canvasBg: '#060a05',
    lcdBg: '#071204',
    lcdText: '#a9ff2b',
    lcdMuted: '#72b821',
    border: '#2f4c1a',
    accent: '#a9ff2b',
    metalText: '#e6ffd1',
    textPrimary: '#ecffdb',
    textSecondary: '#9ac27e',
  },
  {
    id: 'miniplayer',
    name: 'Miniplayer',
    sub: 'Ice periwinkle XP capsule',
    thumb: 'icons/wmp/miniplayer/thumb.png',
    dark: false,
    chromeBg: 'linear-gradient(180deg, #dce6fb 0%, #7d98cf 100%)',
    sidebarBg: '#eef3fc',
    canvasBg: '#f6f8fd',
    lcdBg: '#16223c',
    lcdText: '#e0ecff',
    lcdMuted: '#99b8f0',
    border: '#5a74ab',
    accent: '#3b66c4',
    metalText: '#142038',
    textPrimary: '#141c2e',
    textSecondary: '#47597c',
  },
  {
    id: 'optik',
    name: 'Optik',
    sub: 'Iris eye • slate blue',
    thumb: 'icons/wmp/optik/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #3c5076 0%, #1d273b 100%)',
    sidebarBg: '#141a26',
    canvasBg: '#0c1018',
    lcdBg: '#0b1322',
    lcdText: '#ccff66',
    lcdMuted: '#88b86a',
    border: '#324468',
    accent: '#6c92d9',
    metalText: '#eaf0fb',
    textPrimary: '#eaf0fb',
    textSecondary: '#9fb0cf',
  },
  {
    id: 'radio',
    name: 'Radio',
    sub: 'Retro crimson boombox',
    thumb: 'icons/wmp/radio/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #c92814 0%, #731208 100%)',
    sidebarBg: '#22110e',
    canvasBg: '#160b09',
    lcdBg: '#d2c26e',
    lcdText: '#1f1608',
    lcdMuted: '#5e4c21',
    border: '#4f160e',
    accent: '#1ec8e8',
    metalText: '#fff3e8',
    textPrimary: '#f7ece6',
    textSecondary: '#cca69a',
  },
  {
    id: 'roundlet',
    name: 'Roundlet',
    sub: 'Chrome pod • Aqua cyan',
    thumb: 'icons/wmp/roundlet/thumb.png',
    dark: false,
    chromeBg: 'linear-gradient(180deg, #f3f5f8 0%, #bfc5ce 100%)',
    sidebarBg: '#eef2f7',
    canvasBg: '#f9fbfd',
    lcdBg: '#1a2028',
    lcdText: '#76e4ff',
    lcdMuted: '#5da6c2',
    border: '#8f96a1',
    accent: '#198cff',
    metalText: '#1b2028',
    textPrimary: '#1a1e24',
    textSecondary: '#555d69',
  },
  {
    id: 'rusty',
    name: 'Rusty',
    sub: 'Oxidized iron • acid LCD',
    thumb: 'icons/wmp/rusty/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #4b3124 0%, #261812 100%)',
    sidebarBg: '#1d1410',
    canvasBg: '#130e0c',
    lcdBg: '#0c1c05',
    lcdText: '#ccff00',
    lcdMuted: '#88c219',
    border: '#4f3528',
    accent: '#ccff00',
    metalText: '#f5e7dc',
    textPrimary: '#f2e6dc',
    textSecondary: '#bfa291',
  },
  {
    id: 'toothy',
    name: 'Toothy',
    sub: 'Electric cyan • canary CRT',
    thumb: 'icons/wmp/toothy/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #0099cc 0%, #005b82 100%)',
    sidebarBg: '#0a1c26',
    canvasBg: '#07131a',
    lcdBg: '#fff44f',
    lcdText: '#081820',
    lcdMuted: '#285266',
    border: '#00a8e0',
    accent: '#00ccff',
    metalText: '#ffffff',
    textPrimary: '#e8faff',
    textSecondary: '#8cd4ea',
  },
  {
    id: 'wmp7',
    name: 'WMP 7 Steel',
    sub: 'WMP 7 Full • Steel & Cobalt',
    thumb: 'icons/wmp/wmp7/thumb.png',
    dark: true,
    chromeBg: 'linear-gradient(180deg, #323946 0%, #1c2029 100%)',
    sidebarBg: '#141820',
    canvasBg: '#0b0e14',
    lcdBg: '#060d18',
    lcdText: '#5cc8ff',
    lcdMuted: '#7da6cc',
    border: '#2e3c52',
    accent: '#1973e6',
    metalText: '#eef4fc',
    textPrimary: '#edf3fc',
    textSecondary: '#9fb1cc',
  },
];

function applyWmpSkinState() {
  const s = state.store.settings || {};
  const skinId = (s.wmpSkin || '').trim().toLowerCase();
  const skin = WMP_SKINS.find((w) => w.id === skinId) || null;
  const bs = document.body.style;
  const keys = [
    '--wmp-chrome-bg',
    '--wmp-sidebar-bg',
    '--wmp-canvas-bg',
    '--wmp-lcd-bg',
    '--wmp-lcd-text',
    '--wmp-lcd-muted',
    '--wmp-border',
    '--metal-text',
    '--text-primary',
    '--text-secondary',
  ];

  if (!skin) {
    document.body.classList.remove('has-wmp-skin');
    document.body.removeAttribute('data-wmp-skin');
    keys.forEach((k) => bs.removeProperty(k));
    return false;
  }

  document.body.classList.remove('has-color-theme');
  document.body.classList.add('has-wmp-skin');
  document.body.setAttribute('data-wmp-skin', skin.id);

  bs.setProperty('--wmp-chrome-bg', skin.chromeBg);
  bs.setProperty('--wmp-sidebar-bg', skin.sidebarBg);
  bs.setProperty('--wmp-canvas-bg', skin.canvasBg);
  bs.setProperty('--wmp-lcd-bg', skin.lcdBg);
  bs.setProperty('--wmp-lcd-text', skin.lcdText);
  bs.setProperty('--wmp-lcd-muted', skin.lcdMuted);
  bs.setProperty('--wmp-border', skin.border);
  bs.setProperty('--accent', skin.accent);
  bs.setProperty('--accent-hover', skin.accent);
  bs.setProperty('--metal-text', skin.metalText);
  bs.setProperty('--text-primary', skin.textPrimary);
  bs.setProperty('--text-secondary', skin.textSecondary);
  bs.setProperty('--glow-1', skin.accent);
  bs.setProperty('--glow-2', skin.border);
  return true;
}

const DISCORD_COLOR_THEMES = [
  { id: 'mint_apple', name: 'Mint Apple', c1: '#b8e6ca', c2: '#d5ebb5', angle: 135, accent: '#2f8f5b', dark: false },
  { id: 'citrus_sherbet', name: 'Citrus Sherbet', c1: '#ffda89', c2: '#f5b79c', angle: 135, accent: '#d96b27', dark: false },
  { id: 'retro_raincloud', name: 'Retro Raincloud', c1: '#bfc8e8', c2: '#9ec4d1', angle: 135, accent: '#4866b8', dark: false },
  { id: 'hanami', name: 'Hanami', c1: '#d9f4db', c2: '#f5e2cf', angle: 135, accent: '#c95c76', dark: false },
  { id: 'sunrise', name: 'Sunrise', c1: '#bfa4b8', c2: '#d1c295', angle: 135, accent: '#9d5d73', dark: false },
  { id: 'cotton_candy', name: 'Cotton Candy', c1: '#fbd0db', c2: '#d8e0fa', angle: 135, accent: '#c45893', dark: false },
  { id: 'lofi_vibes', name: 'LoFi Vibes', c1: '#d1ebfa', c2: '#e8f5da', angle: 135, accent: '#3d82b5', dark: false },
  { id: 'desert_khaki', name: 'Desert Khaki', c1: '#f7f3da', c2: '#dcd3be', angle: 135, accent: '#8c6f3e', dark: false },
  { id: 'sunset', name: 'Sunset', c1: '#3f2670', c2: '#ba6937', angle: 135, accent: '#ea864b', dark: true },
  { id: 'chroma_glow', name: 'Chroma Glow', c1: '#641c9e', c2: '#2080c9', angle: 135, accent: '#8a5cf6', dark: true },
  { id: 'forest', name: 'Forest', c1: '#162b21', c2: '#495236', angle: 135, accent: '#5fb878', dark: true },
  { id: 'crimson_pulse', name: 'Crimson Pulse', c1: '#6e090c', c2: '#08080b', angle: 135, accent: '#ef3b4a', dark: true },
  { id: 'midnight_blurple', name: 'Midnight Blurple', c1: '#3a298a', c2: '#0c091a', angle: 135, accent: '#7568f7', dark: true },
  { id: 'mars', name: 'Mars', c1: '#5c2c27', c2: '#2a1d24', angle: 135, accent: '#d9695b', dark: true },
  { id: 'dusk', name: 'Dusk', c1: '#4c4e66', c2: '#9490a3', angle: 135, accent: '#989ee6', dark: true },
  { id: 'under_the_sea', name: 'Under The Sea', c1: '#43665b', c2: '#233330', angle: 135, accent: '#54bfa0', dark: true },
  { id: 'retro_storm', name: 'Retro Storm', c1: '#484e94', c2: '#245b7d', angle: 135, accent: '#5da6e8', dark: true },
  { id: 'neon_nights', name: 'Neon Nights', c1: '#0e8080', c2: '#7a2780', angle: 135, accent: '#d957d9', dark: true },
  { id: 'strawberry_lemonade', name: 'Strawberry Lemonade', c1: '#9c1456', c2: '#ba7114', angle: 135, accent: '#f25788', dark: true },
  { id: 'aurora', name: 'Aurora', c1: '#0b7562', c2: '#172578', angle: 135, accent: '#2ed9b2', dark: true },
  { id: 'sepia', name: 'Sepia', c1: '#6b5336', c2: '#26211c', angle: 135, accent: '#cfa064', dark: true },
  { id: 'cobalt', name: 'Cobalt', c1: '#2036ba', c2: '#171a6e', angle: 135, accent: '#5e7eff', dark: true },
];

function parseHexRgb(hex) {
  const clean = String(hex || '').replace('#', '').trim();
  const full = clean.length === 3 ? clean.split('').map((c) => c + c).join('') : clean;
  if (!/^[0-9a-fA-F]{6}$/.test(full)) return [36, 40, 52];
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function rgbLuminance([r, g, b]) {
  return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
}

function rgbaOf([r, g, b], a) {
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

function mixRgb([r1, g1, b1], [r2, g2, b2], t) {
  return [
    Math.round(r1 + (r2 - r1) * t),
    Math.round(g1 + (g2 - g1) * t),
    Math.round(b1 + (b2 - b1) * t),
  ];
}

function applyColorThemeState() {
  const s = state.store.settings || {};
  const id = s.colorTheme || '';
  let spec = null;

  if (id === 'custom' && s.customColorTheme?.startColor && s.customColorTheme?.endColor) {
    const c1 = s.customColorTheme.startColor;
    const c2 = s.customColorTheme.endColor;
    const avgLum = (rgbLuminance(parseHexRgb(c1)) + rgbLuminance(parseHexRgb(c2))) / 2;
    spec = {
      id: 'custom',
      c1,
      c2,
      angle: Number(s.customColorTheme.angle) || 135,
      accent: avgLum > 0.58 ? c1 : '#8a5cf6',
      dark: avgLum <= 0.58,
    };
  } else if (id) {
    spec = DISCORD_COLOR_THEMES.find((t) => t.id === id) || null;
  }

  const bs = document.body.style;
  if (!spec) {
    document.body.classList.remove('has-color-theme');
    [
      '--color-theme-bg',
      '--color-theme-chrome',
      '--color-theme-sidebar',
      '--color-theme-canvas',
      '--color-theme-panel',
      '--accent',
      '--accent-hover',
      '--glow-1',
      '--glow-2',
    ].forEach((k) => bs.removeProperty(k));
    return;
  }

  document.body.classList.add('has-color-theme');
  const rgb1 = parseHexRgb(spec.c1);
  const rgb2 = parseHexRgb(spec.c2);
  const mid = mixRgb(rgb1, rgb2, 0.5);
  const isDark = !!s.darkMode;
  const ang = `${spec.angle || 135}deg`;

  bs.setProperty('--color-theme-bg', `linear-gradient(${ang}, ${spec.c1} 0%, ${spec.c2} 100%)`);
  if (isDark) {
    bs.setProperty(
      '--color-theme-chrome',
      `linear-gradient(${ang}, ${rgbaOf(mixRgb(rgb1, [16, 18, 24], 0.38), 0.92)}, ${rgbaOf(mixRgb(rgb2, [14, 16, 22], 0.42), 0.94)})`
    );
    bs.setProperty(
      '--color-theme-sidebar',
      `linear-gradient(180deg, ${rgbaOf(mixRgb(rgb1, [16, 18, 24], 0.45), 0.86)}, ${rgbaOf(mixRgb(rgb2, [14, 16, 22], 0.55), 0.9)})`
    );
    bs.setProperty(
      '--color-theme-canvas',
      `linear-gradient(${ang}, ${rgbaOf(mixRgb(rgb1, [14, 15, 20], 0.52), 0.95)}, ${rgbaOf(mixRgb(rgb2, [12, 13, 18], 0.58), 0.97)})`
    );
    bs.setProperty('--color-theme-panel', rgbaOf(mixRgb(mid, [18, 20, 26], 0.58), 0.72));
  } else {
    bs.setProperty(
      '--color-theme-chrome',
      `linear-gradient(${ang}, ${rgbaOf(mixRgb(rgb1, [245, 247, 250], 0.35), 0.9)}, ${rgbaOf(mixRgb(rgb2, [238, 242, 248], 0.35), 0.92)})`
    );
    bs.setProperty(
      '--color-theme-sidebar',
      `linear-gradient(180deg, ${rgbaOf(mixRgb(rgb1, [255, 255, 255], 0.48), 0.9)}, ${rgbaOf(mixRgb(rgb2, [255, 255, 255], 0.54), 0.92)})`
    );
    bs.setProperty(
      '--color-theme-canvas',
      `linear-gradient(${ang}, ${rgbaOf(mixRgb(rgb1, [255, 255, 255], 0.42), 0.94)}, ${rgbaOf(mixRgb(rgb2, [255, 255, 255], 0.46), 0.96)})`
    );
    bs.setProperty('--color-theme-panel', rgbaOf(mixRgb(mid, [255, 255, 255], 0.62), 0.76));
  }

  const acc = spec.accent || '#4c8ef0';
  const accRgb = parseHexRgb(acc);
  const accHoverRgb = mixRgb(accRgb, [255, 255, 255], 0.18);
  bs.setProperty('--accent', acc);
  bs.setProperty('--accent-hover', `rgb(${accHoverRgb[0]}, ${accHoverRgb[1]}, ${accHoverRgb[2]})`);
  bs.setProperty('--glow-1', spec.c1);
  bs.setProperty('--glow-2', spec.c2);
}

function applyThemeState() {
  const s = state.store.settings || {};
  const theme = s.theme === 'modern' ? 'modern' : 'itunes';
  const darkMode = !!s.darkMode;

  document.body.classList.toggle('theme-itunes', theme === 'itunes');
  document.body.classList.toggle('theme-modern', theme !== 'itunes');
  document.body.classList.toggle('dark-mode', darkMode);
  document.body.classList.toggle('light-mode', !darkMode);

  localStorage.setItem('am_theme', theme);
  localStorage.setItem('am_dark_mode', String(darkMode));
  applyColorThemeState();
  applyWmpSkinState();
  applyCustomFontsState();
  syncAutomixButtonsUI();
  if (!IS_MINI_WINDOW && state.miniPlayer) broadcastMiniSync(true);

  const iconEl = document.getElementById('dark-mode-icon');
  const labelEl = document.getElementById('dark-mode-label');
  const botBtn = document.getElementById('it-btn-dark-toggle');
  if (iconEl) {
    if (iconEl.tagName?.toLowerCase() === 'svg') {
      iconEl.innerHTML = darkMode
        ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M4.93 19.07l1.41-1.41M17.66 6.34l1.41-1.41"/>'
        : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>';
    } else {
      iconEl.textContent = darkMode ? 'Light' : 'Dark';
    }
  }
  if (labelEl) labelEl.textContent = darkMode ? 'Light' : 'Dark';
  if (botBtn) botBtn.textContent = darkMode ? 'Light Mode' : 'Dark Mode';

  const setDarkEl = document.getElementById('set-dark-mode');
  if (setDarkEl) setDarkEl.checked = darkMode;
}

async function setDarkMode(enabled) {
  state.store.settings.darkMode = !!enabled;
  applyThemeState();
  try {
    await invoke('update_settings', { settings: state.store.settings });
  } catch (e) {
    console.warn('Settings save failed:', e);
  }
}

async function setThemePreset(theme) {
  state.store.settings.theme = theme === 'modern' ? 'modern' : 'itunes';
  applyThemeState();
  try {
    await invoke('update_settings', { settings: state.store.settings });
  } catch (e) {
    console.warn('Settings save failed:', e);
  }
}

async function bootstrap() {
  if (IS_MINI_WINDOW) {
    state.miniPlayer = true;
    document.body.classList.add('mini-player-mode', 'is-mini-window');
    initMiniPlayerWindowClient();
    return;
  }

  applyThemeState();
  setupAppleWebBridgeListener();
  setupSpotifyAuthListener();
  setupMainMiniCommandListener();
  setupDragDropUploads();
  setupAiLyricsListener();
  try {
    state.store = await invoke('get_bootstrap_state');
  } catch (e) {
    console.error('Bootstrap failed:', e);
    toast('Failed to load saved library state');
  }

  applyThemeState();
  updateAccountUI();
  refreshSidebarBadges();
  renderCurrentView();

  // Warm up hidden Apple Music Web Audio Engine when signed in (for Replay-tracked playback)
  if (state.store.session?.hasMusickitAuth) {
    invoke('apple_web_init', { show: false }).catch(() => {});
  }

  // Auto-load authenticated Apple Music & Spotify account data if signed in
  loadAppleAccountData();
  loadSpotifyAccountData();

  // Auto-scan local folders if empty
  if (!state.store.tracks || state.store.tracks.length === 0) {
    try {
      const scanned = await invoke('scan_local_library', { folders: null });
      if (scanned && scanned.length > 0) {
        state.store.tracks = scanned;
        refreshSidebarBadges();
        renderCurrentView();
      }
    } catch (_) {}
  }

  // Load Apple Music charts in background for Home/Browse
  try {
    const charts = await invoke('get_charts_songs');
    if (Array.isArray(charts)) {
      state.charts = charts;
      if (state.view === 'home' || state.view === 'search') {
        renderCurrentView();
      }
    }
  } catch (_) {}
}

// ============================================================================
// Playback Engine & Synced Lyrics
// ============================================================================
async function playTrack(track, queueList = null, playOpts = {}) {
  if (!track) return;
  if (Array.isArray(queueList) && queueList.length > 0) {
    state.queue = queueList;
    const foundIdx = queueList.findIndex((t) => t.id === track.id);
    state.queueIndex = foundIdx >= 0 ? foundIdx : 0;
  } else if (!state.queue.some((t) => t.id === track.id)) {
    state.queue = [track];
    state.queueIndex = 0;
  } else {
    const foundIdx = state.queue.findIndex((t) => t.id === track.id);
    state.queueIndex = foundIdx >= 0 ? foundIdx : 0;
  }

  const gen = ++state.playGeneration;
  cancelAutomix();
  if (state.currentTrack && state.currentTrack.id !== track.id) {
    state.playHistory = [state.currentTrack, ...(state.playHistory || []).filter((h) => h && h.id !== state.currentTrack.id)].slice(0, 60);
  }
  state.currentTrack = track;
  updateAmbientColors(track);
  updateNowPlayingUI();
  updatePlaybackProgressUI(0, track.duration || 0);
  if (state.miniPlayer && state.miniTab === 'queue') renderMiniPlayerQueue();

  // Pause both decks and any previous Apple Web stream
  audioDeckA.pause();
  audioDeckB.pause();
  if (state.usingMusicKit) {
    invoke('apple_web_control', { action: 'stop' }).catch(() => {});
  }
  if (state.usingSpotifySdk) {
    if (state.spotifyPlayer) {
      state.spotifyPlayer.pause().catch(() => {});
    } else {
      invoke('spotify_player_control', {
        action: 'pause',
        deviceId: state.spotifyDeviceId || null,
      }).catch(() => {});
    }
  }
  state.usingMusicKit = false;
  state.usingSpotifySdk = false;
  if (state.spotifyPollTimer) {
    clearInterval(state.spotifyPollTimer);
    state.spotifyPollTimer = null;
  }
  state.appleWebStartedSec = 0;
  state.appleWebEnding = false;
  state.automixMkStarted = false;

  // 1. Local file playback
  if (track.audioPath) {
    let src = await resolveLocalAudioSrc(track.audioPath);
    if (gen !== state.playGeneration) return;
    setDeckMediaSource(audioEl, src);
    audioEl.volume = currentVolume;
    try {
      await audioEl.play();
      if (gen !== state.playGeneration) return;
      state.isPlaying = true;
      updatePlayButtons();
    } catch (e) {
      if (gen !== state.playGeneration || e?.name === 'AbortError') return;
      // Fallback: if asset:// failed (or proxy failed), try the alternate local source once
      let retried = false;
      try {
        const altSrc = src.startsWith('http://127.0.0.1:')
          ? window.toFileSrc(track.audioPath)
          : (await invoke('resolve_local_file_stream', { filePath: track.audioPath }))?.proxyUrl;
        if (altSrc && altSrc !== src) {
          setDeckMediaSource(audioEl, altSrc);
          audioEl.volume = currentVolume;
          await audioEl.play();
          if (gen !== state.playGeneration) return;
          state.isPlaying = true;
          updatePlayButtons();
          retried = true;
        }
      } catch (e2) {
        console.warn('Local playback retry error:', e2);
      }
      if (!retried) {
        console.warn('Local playback error:', e);
        toast(`Could not play local file (${e?.message || e})`);
        state.isPlaying = false;
        updatePlayButtons();
      }
    }
  } else {
    const tryPlayProxy = async (fetcher, isCloud) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        const resolved = await fetcher();
        if (gen !== state.playGeneration) return 'superseded';
        if (!resolved || !resolved.proxyUrl) return false;
        if (resolved.duration && resolved.duration > 5) {
          track.duration = resolved.duration;
        }
        setDeckMediaSource(audioEl, resolved.proxyUrl);
        audioEl.volume = currentVolume;
        try {
          await audioEl.play();
          if (gen !== state.playGeneration) return 'superseded';
          document.getElementById('np-artist').textContent = `${track.artist} — ${track.album}`;
          state.isPlaying = true;
          updatePlayButtons();
          prefetchNextInQueue();
          return true;
        } catch (playErr) {
          if (gen !== state.playGeneration || playErr?.name === 'AbortError') return 'superseded';
          console.warn('[Proxy play error, refreshing stream]', playErr);
          if (attempt === 0) {
            await invoke('invalidate_stream', {
              artist: track.artist || '',
              title: track.title || '',
              libraryId: isCloud ? track.id : null,
            }).catch(() => {});
          }
        }
      }
      return false;
    };

    const isCloudUpload = track.sourceType === 'cloud_upload' || (track.id && track.id.startsWith('am-i.'));
    const isSpotifyTrack = track.sourceType === 'spotify' || (track.id && String(track.id).startsWith('sp-'));
    let played = false;

    // 1b. Sanctioned Spotify Web Playback SDK / Connect (Spotify Premium) or 30s official preview
    if (isSpotifyTrack) {
      const sp = state.store.spotifySession || {};
      const spTrackId = track.remoteId || String(track.id || '').replace(/^sp-/, '');
      if (sp.hasSpotifyAuth && sp.product === 'premium' && spTrackId) {
        document.getElementById('np-artist').textContent = `${track.artist} — Connecting Spotify...`;
        try {
          await invoke('spotify_player_control', {
            action: 'play',
            trackId: spTrackId,
            deviceId: state.spotifyDeviceId || null,
          });
          if (gen !== state.playGeneration) return;
          state.usingSpotifySdk = true;
          state.spotifyPosMs = 0;
          state.spotifyDurMs = (track.duration || 0) * 1000;
          state.isPlaying = true;
          window.coverShaderEngine.setPlaying(true);
          updatePlayButtons();
          document.getElementById('np-artist').textContent = `${track.artist} — ${track.album} (Spotify)`;
          state.spotifyPollTimer = setInterval(() => {
            if (!state.usingSpotifySdk || !state.isPlaying) return;
            state.spotifyPosMs = Math.min(state.spotifyDurMs || 9999999, state.spotifyPosMs + 500);
            updatePlaybackProgressUI(state.spotifyPosMs / 1000, (state.spotifyDurMs || (track.duration * 1000)) / 1000);
            syncLyricsHighlight(state.spotifyPosMs / 1000);
          }, 500);
          played = true;
        } catch (spErr) {
          console.warn('[Spotify playback fallback]:', spErr);
          state.usingSpotifySdk = false;
        }
      }
      if (!played && gen === state.playGeneration) {
        if (track.previewUrl) {
          setDeckMediaSource(audioEl, track.previewUrl);
          audioEl.volume = currentVolume;
          try {
            await audioEl.play();
            if (gen !== state.playGeneration) return;
            state.isPlaying = true;
            updatePlayButtons();
            document.getElementById('np-artist').textContent = `${track.artist} — ${track.album} (Spotify Preview)`;
            played = true;
          } catch (_) {}
        }
        if (!played) {
          toast('Spotify full-track streaming requires Spotify Premium or an active Spotify device');
        }
      }
    }

    // 2. Uploaded iCloud track (unreleased / personal upload) direct from Apple iCloud webPlayback
    if (isCloudUpload && state.store.session?.hasMusickitAuth) {
      document.getElementById('np-artist').textContent = `${track.artist} — Loading iCloud upload...`;
      try {
        const status = await tryPlayProxy(
          () => invoke('resolve_cloud_upload_stream', { libraryId: track.id }),
          true
        );
        if (status === 'superseded') return;
        played = status === true;
      } catch (e) {
        console.warn('[iCloud Upload playback fallback]:', e);
      }
    }

    // 3. Official Apple Music Web Player Engine (streams directly from music.apple.com for Replay minutes)
    let webInitErr = '';
    const hasSessionAuth = !!(state.store.session?.hasMusickitAuth || state.appleWebAuthorized);
    if (!played && !isSpotifyTrack && hasSessionAuth && (track.remoteId || track.id)) {
      document.getElementById('np-artist').textContent = `${track.artist} — Connecting Apple Music...`;
      try {
        await invoke('apple_web_init', { show: false });
        // Wait up to 6s if MusicKit inside background music.apple.com is still finishing startup
        if (!state.appleWebReady) {
          const waitUntil = Date.now() + 6000;
          while (!state.appleWebReady && Date.now() < waitUntil && gen === state.playGeneration) {
            if (state.appleWebDiag?.err) break;
            await new Promise((r) => setTimeout(r, 150));
          }
        }
        if (gen !== state.playGeneration) return;

        if (state.appleWebReady) {
          state.usingMusicKit = true;
          state.isPlaying = true;
          window.coverShaderEngine.setPlaying(true);
          updatePlayButtons();
          const startVol = typeof playOpts.initialVolume === 'number' ? playOpts.initialVolume : currentVolume;
          await invoke('apple_web_play', {
            catalogId: track.remoteId || null,
            libraryId: track.id || null,
            title: track.title || null,
            artist: track.artist || null,
            volume: startVol,
          });
          if (gen !== state.playGeneration) return;
          if (typeof playOpts.rampInSec === 'number' && playOpts.rampInSec > 0.2) {
            rampMusicKitVolume(startVol, currentVolume, playOpts.rampInSec);
          }
          document.getElementById('np-artist').textContent = `${track.artist} — ${track.album} (Apple Music)`;
          played = true;
        }
      } catch (webErr) {
        console.warn('[Apple Web Play error]:', webErr);
        webInitErr = String(webErr || '');
        state.usingMusicKit = false;
      }
    }

    if (gen !== state.playGeneration) return;
    if (!played && !isSpotifyTrack) {
      await playCatalogPreviewFallback(track, gen, webInitErr);
    }
  }

  loadLyricsForTrack(track);

  // Also try auto-fetching Apple Motion artwork in background if track has no custom rule
  if (state.store.settings?.autoAppleMotion && !window.motionCovers.resolveRule(track, state.store)) {
    window.motionCovers.resolveOnlineMotion(track, false).then((m3u8) => {
      if (m3u8 && state.currentTrack?.id === track.id) {
        const video = document.querySelector('#mini-cover-slot video');
        if (video && video.style.display === 'none') {
          window.motionCovers.attachHls(video, m3u8);
        }
        const fsVideo = document.querySelector('#fs-cover-slot video');
        if (fsVideo && fsVideo.style.display === 'none') {
          window.motionCovers.attachHls(fsVideo, m3u8);
        }
      }
    });
  }
}

async function playCatalogPreviewFallback(track, gen, webInitErr = '') {
  if (!track || gen !== state.playGeneration) return false;
  document.getElementById('np-artist').textContent = `${track.artist} — ${track.album}`;
  let src = track.previewUrl || '';
  if (!src) {
    try {
      const res = await invoke('search_catalog', { query: `${track.artist} ${track.title}` });
      const match = res?.songs?.find((s) => s.previewUrl);
      if (match) {
        src = match.previewUrl;
        track.previewUrl = match.previewUrl;
      }
    } catch (_) {}
  }

  if (gen !== state.playGeneration) return false;
  if (src) {
    setDeckMediaSource(audioEl, src);
    audioEl.volume = currentVolume;
    try {
      await audioEl.play();
      if (gen !== state.playGeneration) return false;
      state.isPlaying = true;
      updatePlayButtons();
      const diagErr = webInitErr || state.appleWebDiag?.err;
      if (diagErr) {
        toast(`30s preview fallback (${diagErr})`);
      } else if (!state.appleWebAuthorized && !state.appleWebNoticeShown) {
        state.appleWebNoticeShown = true;
        toast('Playing Apple 30s preview — sign in inside Apple Music Web ("♫ Replay Web") for full Apple Music tracks');
      } else {
        toast('Playing official Apple Music 30s preview (Apple Music engine unavailable)');
      }
      return true;
    } catch (e) {
      console.warn('Playback error:', e);
      toast('Could not start audio stream');
      state.isPlaying = false;
      updatePlayButtons();
      return false;
    }
  } else {
    toast('Sign in to Apple Music Web ("♫ Replay Web") to stream full Apple Music tracks');
    state.isPlaying = false;
    updatePlayButtons();
    return false;
  }
}

function updateNowPlayingUI() {
  const t = state.currentTrack;
  document.body.classList.toggle('is-idle', !t);
  document.getElementById('np-title').textContent = t ? t.title : 'Nothing Playing';
  document.getElementById('np-artist').textContent = t ? `${t.artist} — ${t.album}` : 'Select a track or browse Apple Music';
  document.getElementById('fs-title').textContent = t ? t.title : 'Nothing Playing';
  document.getElementById('fs-subtitle').textContent = t ? `${t.artist} — ${t.album}` : '';

  const isFav = t && (state.store.favorites || []).includes(t.id);
  const favBtn = document.getElementById('btn-np-fav');
  if (favBtn) favBtn.classList.toggle('active', !!isFav);

  window.motionCovers?.renderCover(document.getElementById('mini-cover-slot'), t, state.store, {
    showBadge: false,
    enableShader: true,
  });

  const bgImg = document.getElementById('fs-backdrop-img');
  const art = t ? window.motionCovers.getStaticArt(t) : '';
  if (bgImg) {
    if (art) {
      if (bgImg.getAttribute('src') !== art) bgImg.src = art;
      bgImg.classList.add('has-art');
    } else {
      bgImg.removeAttribute('src');
      bgImg.classList.remove('has-art');
    }
  }
  window.itunesVisualizer?.notifyTrack(t, art);

  if (isSheetOpen) {
    window.motionCovers.renderCover(document.getElementById('fs-cover-slot'), t, state.store, {
      showBadge: true,
      enableShader: true,
    });
  }
  syncMiniPlayerMeta(t, art);
  if (!IS_MINI_WINDOW && state.miniPlayer) broadcastMiniSync(true);
}

function updatePlayButtons() {
  const playBtn = document.getElementById('btn-play-pause');
  const playIcon = document.getElementById('icon-play');
  const pauseIcon = document.getElementById('icon-pause');
  const fsPlay = document.getElementById('fs-play');
  const fsPlayIcon = document.getElementById('fs-icon-play');
  const fsPauseIcon = document.getElementById('fs-icon-pause');
  const ampPlay = document.getElementById('amp-btn-play');
  const ampPlayIcon = document.getElementById('amp-icon-play');
  const ampPauseIcon = document.getElementById('amp-icon-pause');
  playBtn?.classList.toggle('is-playing', !!state.isPlaying);
  fsPlay?.classList.toggle('is-playing', !!state.isPlaying);
  ampPlay?.classList.toggle('is-playing', !!state.isPlaying);
  if (state.isPlaying) {
    playIcon.style.display = 'none';
    pauseIcon.style.display = 'block';
    if (fsPlayIcon) fsPlayIcon.style.display = 'none';
    if (fsPauseIcon) fsPauseIcon.style.display = 'block';
    if (ampPlayIcon) ampPlayIcon.style.display = 'none';
    if (ampPauseIcon) ampPauseIcon.style.display = 'block';
  } else {
    playIcon.style.display = 'block';
    pauseIcon.style.display = 'none';
    if (fsPlayIcon) fsPlayIcon.style.display = 'block';
    if (fsPauseIcon) fsPauseIcon.style.display = 'none';
    if (ampPlayIcon) ampPlayIcon.style.display = 'block';
    if (ampPauseIcon) ampPauseIcon.style.display = 'none';
  }
  if (!IS_MINI_WINDOW && state.miniPlayer) broadcastMiniSync(true);
  syncDiscordPresence();
}

let _lastRpcSig = '';
let _lastRpcAt = 0;

function syncDiscordPresence(force = false) {
  const t = state.currentTrack;
  if (!t) {
    if (_lastRpcSig !== '') {
      _lastRpcSig = '';
      invoke('clear_discord_presence').catch(() => {});
    }
    return;
  }

  const isUnreleased = !!(
    t.audioPath ||
    t.sourceType === 'local' ||
    t.sourceType === 'local_upload' ||
    t.sourceType === 'cloud_upload' ||
    (t.id && String(t.id).startsWith('am-i.')) ||
    (t.remoteId && (String(t.remoteId).startsWith('i.') || String(t.remoteId).startsWith('l.')))
  );
  if (isUnreleased && state.store.settings?.discordShowUnreleased === false) {
    if (_lastRpcSig !== 'hidden-unreleased') {
      _lastRpcSig = 'hidden-unreleased';
      invoke('clear_discord_presence').catch(() => {});
    }
    return;
  }

  const displayMode = state.store.settings?.discordDisplayMode || 'app';
  const elapsed = state.usingMusicKit
    ? (state.appleWebLastTime || 0)
    : (audioEl.currentTime || 0);
  const dur = getActiveDuration() || t.duration || 0;
  const sig = `${t.id}|${state.isPlaying}|${Math.round(dur)}|${displayMode}|${isUnreleased}`;
  const now = Date.now();
  if (!force && sig === _lastRpcSig && now - _lastRpcAt < 1500) {
    return;
  }
  _lastRpcSig = sig;
  _lastRpcAt = now;

  invoke('update_discord_presence', {
    presence: {
      title: t.title || 'Unknown Track',
      artist: t.artist || (isUnreleased ? 'Unreleased' : 'Unknown Artist'),
      album: t.album || (isUnreleased ? 'Unreleased' : t.title || 'Apple Music'),
      artworkUrl: t.artworkUrl || null,
      remoteId: t.remoteId || null,
      elapsedSecs: Number(elapsed) || 0,
      durationSecs: Number(dur) || 0,
      isPlaying: !!state.isPlaying,
      storefront: state.store?.session?.storefront || null,
      displayMode,
      isUnreleased,
    },
  }).catch(() => {});
}

function togglePlayPause() {
  if (!state.currentTrack) {
    const first = state.store.tracks[0] || state.charts[0];
    if (first) playTrack(first, state.store.tracks.length ? state.store.tracks : state.charts);
    return;
  }
  if (state.usingMusicKit) {
    const nextPlay = !state.isPlaying;
    invoke('apple_web_control', { action: nextPlay ? 'play' : 'pause' }).catch(() => {});
    state.isPlaying = nextPlay;
    window.coverShaderEngine.setPlaying(state.isPlaying);
    updatePlayButtons();
    return;
  }
  if (state.usingSpotifySdk) {
    const nextPlay = !state.isPlaying;
    if (state.spotifyPlayer) {
      (nextPlay ? state.spotifyPlayer.resume() : state.spotifyPlayer.pause()).catch(() => {});
    } else {
      invoke('spotify_player_control', {
        action: nextPlay ? 'play' : 'pause',
        deviceId: state.spotifyDeviceId || null,
      }).catch(() => {});
    }
    state.isPlaying = nextPlay;
    window.coverShaderEngine.setPlaying(state.isPlaying);
    updatePlayButtons();
    return;
  }
  if (audioEl.paused) {
    audioEl.play().then(() => {
      state.isPlaying = true;
      updatePlayButtons();
    }).catch(() => {});
  } else {
    audioEl.pause();
    state.isPlaying = false;
    updatePlayButtons();
  }
}

function playNext() {
  if (!state.queue.length) return;
  if (state.shuffle) {
    const idx = Math.floor(Math.random() * state.queue.length);
    playTrack(state.queue[idx], state.queue);
  } else {
    const nextIdx = (state.queueIndex + 1) % state.queue.length;
    playTrack(state.queue[nextIdx], state.queue);
  }
}

function playPrev() {
  if (audioEl.currentTime > 3) {
    audioEl.currentTime = 0;
    return;
  }
  if (!state.queue.length) return;
  const prevIdx = (state.queueIndex - 1 + state.queue.length) % state.queue.length;
  playTrack(state.queue[prevIdx], state.queue);
}

function prefetchTrackList(tracks) {
  const items = (tracks || [])
    .filter((t) => t && !t.audioPath && (t.sourceType === 'cloud_upload' || (t.id && t.id.startsWith('am-i.'))))
    .slice(0, 6)
    .map((t) => ({
      id: String(t.id || ''),
      artist: String(t.artist || ''),
      title: String(t.title || ''),
      sourceType: String(t.sourceType || 'cloud_upload'),
    }));
  if (items.length) {
    invoke('prefetch_streams', { items }).catch(() => {});
  }
}

function prefetchNextInQueue() {
  if (!state.queue.length || state.queue.length < 2) return;
  const upcoming = [];
  const count = Math.min(3, state.queue.length - 1);
  for (let i = 1; i <= count; i++) {
    const idx = (state.queueIndex + i) % state.queue.length;
    if (state.queue[idx]) upcoming.push(state.queue[idx]);
  }
  prefetchTrackList(upcoming);
}

function syncAutomixButtonsUI() {
  const on = !!state.store?.settings?.automixEnabled;
  const sec = Number(state.store?.settings?.automixSeconds || 6);
  const title = on
    ? `AutoMix ON (${sec}s crossfade) — click to turn off`
    : 'AutoMix OFF — click to enable smooth DJ crossfade transitions';
  ['btn-automix', 'it-btn-automix', 'fs-btn-automix'].forEach((id) => {
    const el = document.getElementById(id);
    if (!el) return;
    el.classList.toggle('active', on);
    el.setAttribute('aria-pressed', on ? 'true' : 'false');
    el.title = title;
  });
  const chk = document.getElementById('set-automix-enabled');
  if (chk) chk.checked = on;
}

async function toggleAutomix(forceState = null) {
  const next = typeof forceState === 'boolean' ? forceState : !state.store.settings?.automixEnabled;
  state.store.settings.automixEnabled = next;
  if (!next) cancelAutomix();
  syncAutomixButtonsUI();
  try {
    await invoke('update_settings', { settings: state.store.settings });
  } catch (e) {
    console.warn('AutoMix setting save failed:', e);
  }
  const sec = Number(state.store.settings?.automixSeconds || 6);
  toast(next ? `∞ AutoMix ON (${sec}s crossfade)` : 'AutoMix OFF');
}

function getNextQueueTarget() {
  if (!state.queue || state.queue.length < 2) return null;
  if (state.shuffle) {
    let idx = Math.floor(Math.random() * state.queue.length);
    if (idx === state.queueIndex && state.queue.length > 1) {
      idx = (idx + 1) % state.queue.length;
    }
    return { track: state.queue[idx], index: idx };
  }
  const nextIdx = (state.queueIndex + 1) % state.queue.length;
  return { track: state.queue[nextIdx], index: nextIdx };
}

function cancelAutomix() {
  if (automixTimer) {
    clearInterval(automixTimer);
    automixTimer = null;
  }
  if (automixMkTimer) {
    clearInterval(automixMkTimer);
    automixMkTimer = null;
  }
  automixStage = null;
  state.automixRunning = false;
  const idleDeck = audioEl === audioDeckA ? audioDeckB : audioDeckA;
  try {
    idleDeck.pause();
    idleDeck.removeAttribute('src');
    idleDeck.load();
  } catch (_) {}
  try {
    audioEl.volume = currentVolume;
  } catch (_) {}
  if (state.usingMusicKit) {
    invoke('apple_web_control', { action: 'volume', value: currentVolume }).catch(() => {});
  }
}

function rampMusicKitVolume(fromVol, toVol, durationSec) {
  if (automixMkTimer) {
    clearInterval(automixMkTimer);
    automixMkTimer = null;
  }
  const startMs = performance.now();
  const totalMs = Math.max(400, durationSec * 1000);
  const gen = state.playGeneration;
  automixMkTimer = setInterval(() => {
    if (gen !== state.playGeneration) {
      clearInterval(automixMkTimer);
      automixMkTimer = null;
      return;
    }
    const p = Math.min(1, (performance.now() - startMs) / totalMs);
    const vol = Math.max(0.02, Math.min(1, fromVol + (toVol - fromVol) * p));
    invoke('apple_web_control', { action: 'volume', value: vol }).catch(() => {});
    if (p >= 1) {
      clearInterval(automixMkTimer);
      automixMkTimer = null;
    }
  }, 120);
}

async function resolveAudioUrlForAutomix(track) {
  if (!track) return null;
  if (track.audioPath) return await resolveLocalAudioSrc(track.audioPath);
  const isCloudUpload = track.sourceType === 'cloud_upload' || (track.id && track.id.startsWith('am-i.'));
  if (isCloudUpload && state.store.session?.hasMusickitAuth) {
    try {
      const res = await invoke('resolve_cloud_upload_stream', { libraryId: track.id });
      if (res?.proxyUrl) {
        if (res.duration && res.duration > 5) track.duration = res.duration;
        return res.proxyUrl;
      }
    } catch (_) {}
  }
  if (track.previewUrl && !state.appleWebAuthorized) return track.previewUrl;
  return null;
}

function prestageAutomixNext() {
  if (state.automixRunning || state.repeat) return;
  const nextTarget = getNextQueueTarget();
  if (!nextTarget || !nextTarget.track) return;
  const nextTrack = nextTarget.track;
  const gen = state.playGeneration;
  if (automixStage && automixStage.gen === gen && automixStage.trackId === nextTrack.id) {
    return;
  }
  const incomingDeck = audioEl === audioDeckA ? audioDeckB : audioDeckA;
  const stage = {
    gen,
    trackId: nextTrack.id,
    nextTarget,
    deck: incomingDeck,
    url: null,
    ready: false,
    promise: null,
  };
  automixStage = stage;
  stage.promise = resolveAudioUrlForAutomix(nextTrack)
    .then((url) => {
      if (!url || stage.gen !== state.playGeneration || automixStage !== stage) return null;
      stage.url = url;
      // Pre-buffer audio on the idle deck before the crossfade window begins
      setDeckMediaSource(incomingDeck, url);
      incomingDeck.volume = 0;
      incomingDeck.preload = 'auto';
      try { incomingDeck.load(); } catch (_) {}
      stage.ready = true;
      return url;
    })
    .catch(() => null);
}

async function triggerAutomixTransition(fadeSec = 6) {
  if (state.automixRunning) return;
  const nextTarget = getNextQueueTarget();
  if (!nextTarget || !nextTarget.track) return;

  state.automixRunning = true;
  const gen = state.playGeneration;
  const outgoingDeck = audioEl;
  const wasMusicKit = !!state.usingMusicKit;
  const incomingDeck = outgoingDeck === audioDeckA ? audioDeckB : audioDeckA;
  const nextTrack = nextTarget.track;

  let nextUrl = null;
  if (automixStage && automixStage.gen === gen && automixStage.trackId === nextTrack.id) {
    nextUrl = automixStage.url || (automixStage.promise ? await automixStage.promise : null);
  } else {
    nextUrl = await resolveAudioUrlForAutomix(nextTrack);
  }

  if (!state.automixRunning || gen !== state.playGeneration || !state.store.settings?.automixEnabled) {
    state.automixRunning = false;
    return;
  }

  // Fallback smooth volume cross-transition when incoming track is a catalog MusicKit Web stream
  if (!nextUrl) {
    const startVol = wasMusicKit ? currentVolume : (outgoingDeck.volume || currentVolume);
    const duckDuration = Math.min(2.6, Math.max(1.2, fadeSec * 0.45));
    const startMs = performance.now();
    const fadeInDur = Math.min(2.8, Math.max(1.4, fadeSec * 0.5));

    if (wasMusicKit) {
      rampMusicKitVolume(startVol, Math.max(0.05, currentVolume * 0.08), duckDuration);
      setTimeout(() => {
        if (!state.automixRunning || gen !== state.playGeneration) return;
        state.automixRunning = false;
        playTrack(nextTrack, state.queue, {
          initialVolume: Math.max(0.06, currentVolume * 0.1),
          rampInSec: fadeInDur,
        });
      }, Math.round(duckDuration * 900));
    } else {
      automixTimer = setInterval(() => {
        if (!state.automixRunning || gen !== state.playGeneration) {
          clearInterval(automixTimer);
          automixTimer = null;
          return;
        }
        const p = Math.min(1, (performance.now() - startMs) / (duckDuration * 1000));
        outgoingDeck.volume = Math.max(0.04, startVol * Math.cos(p * Math.PI * 0.46));
        if (p >= 1) {
          clearInterval(automixTimer);
          automixTimer = null;
          state.automixRunning = false;
          playTrack(nextTrack, state.queue, {
            initialVolume: Math.max(0.06, currentVolume * 0.1),
            rampInSec: fadeInDur,
          });
        }
      }, 60);
    }
    return;
  }

  // True overlapping dual-deck crossfade! (Also works when outgoing is MusicKit and incoming is local/cloud <audio>!)
  if (incomingDeck.src !== nextUrl) {
    setDeckMediaSource(incomingDeck, nextUrl);
  }
  incomingDeck.volume = 0;
  try {
    await incomingDeck.play();
  } catch (e) {
    console.warn('[AutoMix incoming deck error]', e);
    state.automixRunning = false;
    if (!wasMusicKit && outgoingDeck.ended) playNext();
    return;
  }

  if (!state.automixRunning || gen !== state.playGeneration) {
    try { incomingDeck.pause(); } catch (_) {}
    state.automixRunning = false;
    return;
  }

  const startMs = performance.now();
  const remNow = wasMusicKit
    ? Math.max(2.0, (state.appleWebDuration || fadeSec) - (state.appleWebLastTime || 0))
    : Math.max(1.8, (outgoingDeck.duration || fadeSec) - (outgoingDeck.currentTime || 0));
  const fadeMs = Math.max(1600, Math.min(fadeSec, remNow) * 1000);
  let swappedUI = false;

  const npArtist = document.getElementById('np-artist');
  if (npArtist) npArtist.textContent = `∞ Mixing → ${nextTrack.title}`;

  const promoteIncoming = () => {
    if (swappedUI) return;
    swappedUI = true;
    audioEl = incomingDeck;
    state.usingMusicKit = false;
    state.appleWebEnding = false;
    state.currentTrack = nextTrack;
    state.queueIndex = nextTarget.index;
    state.isPlaying = true;
    automixStage = null;
    updateAmbientColors(nextTrack);
    updateNowPlayingUI();
    updatePlayButtons();
    loadLyricsForTrack(nextTrack);
    syncDiscordPresence(true);
    prefetchNextInQueue();
  };

  automixTimer = setInterval(() => {
    if (!state.automixRunning || gen !== state.playGeneration) {
      clearInterval(automixTimer);
      automixTimer = null;
      return;
    }
    const elapsed = performance.now() - startMs;
    const p = Math.max(0, Math.min(1, elapsed / fadeMs));
    // Equal-power DJ crossfade curve
    const outGain = Math.cos(p * Math.PI * 0.5);
    const inGain = Math.sin(p * Math.PI * 0.5);

    if (wasMusicKit) {
      if (Math.round(elapsed / 60) % 2 === 0) {
        invoke('apple_web_control', { action: 'volume', value: Math.max(0, outGain * currentVolume) }).catch(() => {});
      }
    } else if (!outgoingDeck.ended && !outgoingDeck.paused) {
      outgoingDeck.volume = Math.max(0, Math.min(1, outGain * currentVolume));
    }
    incomingDeck.volume = Math.max(0, Math.min(1, inGain * currentVolume));

    if (!swappedUI && (p >= 0.48 || (!wasMusicKit && outgoingDeck.ended))) {
      promoteIncoming();
    }

    if (p >= 1) {
      clearInterval(automixTimer);
      automixTimer = null;
      if (!swappedUI) promoteIncoming();
      state.automixRunning = false;
      if (wasMusicKit) {
        invoke('apple_web_control', { action: 'stop' }).catch(() => {});
        invoke('apple_web_control', { action: 'volume', value: currentVolume }).catch(() => {});
      } else {
        try {
          outgoingDeck.pause();
          outgoingDeck.removeAttribute('src');
          outgoingDeck.load();
        } catch (_) {}
      }
      incomingDeck.volume = currentVolume;
    }
  }, 55);
}

[audioDeckA, audioDeckB].forEach((deck) => {
  deck.addEventListener('timeupdate', () => {
    if (deck !== audioEl || state.usingMusicKit) return;
    const cur = deck.currentTime || 0;
    const dur = deck.duration || state.currentTrack?.duration || 0;
    updatePlaybackProgressUI(cur, dur);
    syncLyricsHighlight(cur);

    const cfgFade = Math.max(3, Math.min(12, Number(state.store.settings?.automixSeconds || 6)));
    const effectiveFade = dur > 10 ? Math.min(cfgFade, Math.max(2.5, dur * 0.35)) : cfgFade;
    if (
      state.store.settings?.automixEnabled &&
      !state.repeat &&
      !state.automixRunning &&
      state.queue.length > 1 &&
      dur > 10
    ) {
      const rem = dur - cur;
      if (rem <= effectiveFade + 12 && rem > effectiveFade) {
        prestageAutomixNext();
      } else if (cur > 2 && rem <= effectiveFade && rem > 0.25) {
        triggerAutomixTransition(effectiveFade);
      }
    }
  });

  deck.addEventListener('loadedmetadata', () => {
    if (deck === audioEl && !state.usingMusicKit) syncDiscordPresence(true);
  });

  deck.addEventListener('playing', () => {
    if (deck === audioEl && !state.usingMusicKit) syncDiscordPresence(true);
  });

  deck.addEventListener('pause', () => {
    if (deck === audioEl && !state.usingMusicKit) syncDiscordPresence(true);
  });

  deck.addEventListener('seeked', () => {
    if (deck === audioEl && !state.usingMusicKit) syncDiscordPresence(true);
  });

  deck.addEventListener('ended', () => {
    if (state.usingMusicKit) return;
    if (deck !== audioEl) return;
    if (state.automixRunning) return;
    if (state.repeat) {
      deck.currentTime = 0;
      deck.play().catch(() => {});
    } else {
      playNext();
    }
  });
});

// ============================================================================
// Synced Lyrics (LRCLIB via Rust)
// ============================================================================
function parseLrc(lrcText) {
  if (!lrcText) return [];
  const out = [];
  const re = /\[(\d+):(\d+(?:\.\d+)?)\](.*)/;
  for (const line of lrcText.split(/\r?\n/)) {
    const m = line.match(re);
    if (m) {
      const time = parseInt(m[1], 10) * 60 + parseFloat(m[2]);
      const text = m[3].trim();
      if (text) out.push({ time, text });
    }
  }
  return out;
}

function openPasteLyricsBox(track) {
  const box = document.getElementById('fs-paste-box');
  const ta = document.getElementById('fs-paste-textarea');
  if (!box || !ta || !track) return;
  ta.value = state.plainLyrics || '';
  box.classList.remove('hidden');
  ta.focus();
}

function closePasteLyricsBox() {
  const box = document.getElementById('fs-paste-box');
  if (box) box.classList.add('hidden');
}

function updateLyricsToolbar({ source = '', provider = '', canGenerate = false, hasPlain = false, isAi = false, track = null }) {
  const bar = document.getElementById('fs-lyrics-toolbar');
  const badge = document.getElementById('fs-lyrics-badge');
  const provEl = document.getElementById('fs-lyrics-provider');
  const pasteBtn = document.getElementById('fs-paste-lyrics-btn');
  const genBtn = document.getElementById('fs-ai-lyrics-btn');
  const regenBtn = document.getElementById('fs-ai-regen-btn');
  const clearBtn = document.getElementById('fs-ai-clear-btn');
  if (!bar) return;

  const showBar = !!track;
  bar.classList.toggle('hidden', !showBar);
  if (!showBar) return;

  const isManual = source === 'pasted_plain';
  badge.className = 'ai-lyrics-badge';
  if (source === 'ai_synced') {
    badge.textContent = 'AI Synced';
    badge.classList.add('badge-synced');
    badge.classList.remove('hidden');
  } else if (source === 'ai_generated') {
    badge.textContent = 'AI Generated';
    badge.classList.add('badge-generated');
    badge.classList.remove('hidden');
  } else if (source === 'instrumental') {
    badge.textContent = 'Instrumental';
    badge.classList.add('badge-inst');
    badge.classList.remove('hidden');
  } else if (source === 'genius') {
    badge.textContent = 'Genius';
    badge.classList.add('badge-inst');
    badge.classList.remove('hidden');
  } else if (isManual) {
    badge.textContent = 'Pasted Lyrics';
    badge.classList.add('badge-inst');
    badge.classList.remove('hidden');
  } else {
    badge.classList.add('hidden');
  }

  provEl.textContent = (isAi || source === 'instrumental' || source === 'genius' || isManual) ? (provider || '') : '';

  if (pasteBtn) {
    pasteBtn.onclick = () => {
      const box = document.getElementById('fs-paste-box');
      if (box && !box.classList.contains('hidden')) closePasteLyricsBox();
      else openPasteLyricsBox(track);
    };
  }

  const syncBtn = document.getElementById('fs-paste-sync-btn');
  const saveBtn = document.getElementById('fs-paste-save-btn');
  const cancelBtn = document.getElementById('fs-paste-cancel-btn');
  if (syncBtn) {
    syncBtn.onclick = async () => {
      const txt = (document.getElementById('fs-paste-textarea')?.value || '').trim();
      if (!txt) return toast('Paste lyrics text first');
      closePasteLyricsBox();
      state.plainLyrics = txt;
      triggerAiLyricsGeneration(track, txt, true);
    };
  }
  if (saveBtn) {
    saveBtn.onclick = async () => {
      const txt = (document.getElementById('fs-paste-textarea')?.value || '').trim();
      if (!txt) return toast('Paste lyrics text first');
      closePasteLyricsBox();
      try {
        const res = await invoke('save_plain_lyrics_cache', { track, plainLyrics: txt });
        applyLyricsResultToUI(track, res, false);
        toast('Saved plain lyrics');
      } catch (e) {
        toast(`Failed to save lyrics: ${e}`);
      }
    };
  }
  if (cancelBtn) cancelBtn.onclick = closePasteLyricsBox;

  genBtn.classList.toggle('hidden', !canGenerate || state.aiLyricsBusyTrackId === track.id);
  genBtn.textContent = hasPlain ? 'Sync Lyrics' : 'Generate Synced Lyrics';
  genBtn.onclick = () => triggerAiLyricsGeneration(track, state.plainLyrics || '', false);

  regenBtn.classList.toggle('hidden', !isAi && source !== 'instrumental');
  regenBtn.onclick = () => {
    const seededPlain = (state.lyricsSource === 'ai_generated' || state.lyricsSource === 'instrumental')
      ? ''
      : (state.plainLyrics || '');
    triggerAiLyricsGeneration(track, seededPlain, true);
  };

  clearBtn.classList.toggle('hidden', !isAi && source !== 'instrumental' && !isManual);
  clearBtn.onclick = async () => {
    try {
      await invoke('clear_ai_lyrics_cache', { track });
      toast('Cleared cached lyrics');
      loadLyricsForTrack(track);
    } catch (e) {
      toast(`Failed to clear cache: ${e}`);
    }
  };
}

function renderAiLyricsLoading(message, progress = 0.25) {
  const container = document.getElementById('fs-lyrics-container');
  const pct = Math.max(8, Math.min(100, Math.round((progress || 0.2) * 100)));
  const existingLines = container.querySelector('.lyric-line');
  if (existingLines) {
    let banner = document.getElementById('ai-inline-status-banner');
    if (!banner) {
      banner = document.createElement('div');
      banner.id = 'ai-inline-status-banner';
      banner.className = 'ai-lyrics-loader';
      banner.style.cssText = 'padding:8px 12px;margin-bottom:12px;';
      container.prepend(banner);
    }
    banner.innerHTML = `
      <div class="ai-spinner-row">
        <span class="ai-spinner"></span>
        <span>${escapeHtml(message || 'Syncing lyrics with AI...')}</span>
      </div>
      <div class="ai-progress-track">
        <div class="ai-progress-fill" style="width:${pct}%"></div>
      </div>
    `;
    return;
  }
  container.innerHTML = `
    <div class="ai-lyrics-loader">
      <div class="ai-spinner-row">
        <span class="ai-spinner"></span>
        <span>${escapeHtml(message || 'Processing AI lyrics...')}</span>
      </div>
      <div class="ai-progress-track">
        <div class="ai-progress-fill" style="width:${pct}%"></div>
      </div>
    </div>
  `;
}

function setupAiLyricsListener() {
  if (!window.__TAURI__?.event?.listen) return;
  window.__TAURI__.event.listen('am-ai-lyrics-status', (ev) => {
    const p = ev?.payload;
    if (!p || !state.currentTrack || p.trackId !== state.currentTrack.id) return;
    if (state.aiLyricsBusyTrackId !== p.trackId) return;

    if (p.partialLrc && p.partialLrc.trim()) {
      const parsed = parseLrc(p.partialLrc);
      if (parsed.length > 0) {
        state.lyrics = parsed;
        renderLyricsLines();
        const container = document.getElementById('fs-lyrics-container');
        if (container) {
          const banner = document.createElement('div');
          banner.className = 'lyrics-empty';
          banner.style.cssText = 'font-size:0.74rem;opacity:0.7;margin-bottom:8px;';
          banner.textContent = p.message || 'Streaming remaining lyrics...';
          container.prepend(banner);
        }
        const curSec = state.usingMusicKit ? (state.appleWebLastTime || 0) : (audioEl.currentTime || 0);
        syncLyricsHighlight(curSec);
        return;
      }
    }
    if (!state.lyrics || state.lyrics.length === 0) {
      renderAiLyricsLoading(p.message, p.progress);
    }
  });
}

async function triggerAiLyricsGeneration(track, plainLyrics = '', force = false) {
  if (!track) return;
  if (state.aiLyricsBusyTrackId === track.id) return;
  state.aiLyricsBusyTrackId = track.id;
  updateLyricsToolbar({
    source: state.lyricsSource,
    provider: state.lyricsProvider,
    canGenerate: false,
    hasPlain: !!plainLyrics,
    isAi: false,
    track,
  });
  renderAiLyricsLoading(plainLyrics ? 'Preparing forced alignment...' : 'Preparing AI transcription...', 0.08);

  try {
    const res = await invoke('generate_ai_lyrics', {
      track,
      plainLyrics: plainLyrics || null,
      force,
    });
    if (state.aiLyricsBusyTrackId === track.id) state.aiLyricsBusyTrackId = null;
    if (state.currentTrack?.id !== track.id) return;
    applyLyricsResultToUI(track, res);
  } catch (e) {
    if (state.aiLyricsBusyTrackId === track.id) state.aiLyricsBusyTrackId = null;
    if (state.currentTrack?.id !== track.id) return;
    const container = document.getElementById('fs-lyrics-container');
    container.innerHTML = `<div class="lyrics-empty">AI lyrics failed: ${escapeHtml(String(e))}</div>`;
    updateLyricsToolbar({
      source: '',
      canGenerate: true,
      hasPlain: !!plainLyrics,
      isAi: false,
      track,
    });
  }
}

function applyLyricsResultToUI(track, res, allowAuto = true) {
  const container = document.getElementById('fs-lyrics-container');
  state.lyricsSource = res?.source || '';
  state.lyricsProvider = res?.provider || '';
  const isAi = res?.source === 'ai_synced' || res?.source === 'ai_generated';

  if (res?.source === 'instrumental') {
    state.lyrics = [];
    state.plainLyrics = '';
    container.innerHTML = `<div class="lyrics-empty">${escapeHtml(res.plainLyrics || 'Instrumental / No vocals detected')}</div>`;
    updateLyricsToolbar({ source: 'instrumental', provider: res.provider, isAi: false, track });
    renderMiniPlayerLyrics();
    if (!IS_MINI_WINDOW && state.miniPlayer) broadcastMiniSync(true);
    return;
  }

  if (res?.syncedLyrics) {
    state.lyrics = parseLrc(res.syncedLyrics);
    state.plainLyrics = res.plainLyrics || '';
    renderLyricsLines();
    renderMiniPlayerLyrics();
    if (!IS_MINI_WINDOW && state.miniPlayer) broadcastMiniSync(true);
    updateLyricsToolbar({
      source: res.source || 'lrclib',
      provider: res.provider,
      canGenerate: false,
      isAi,
      track,
    });
    return;
  }

  if (res?.plainLyrics) {
    state.lyrics = [];
    state.plainLyrics = res.plainLyrics;
    container.innerHTML = res.plainLyrics
      .split(/\r?\n/)
      .filter(Boolean)
      .map((l) => `<div class="lyric-line is-plain">${escapeHtml(l)}</div>`)
      .join('');
    renderMiniPlayerLyrics();
    if (!IS_MINI_WINDOW && state.miniPlayer) broadcastMiniSync(true);
    updateLyricsToolbar({
      source: res.source || 'lrclib',
      provider: res.provider,
      canGenerate: true,
      hasPlain: true,
      isAi: false,
      track,
    });
    if (allowAuto && state.store.settings?.aiLyricsAuto) {
      triggerAiLyricsGeneration(track, res.plainLyrics, false);
    }
    return;
  }

  state.lyrics = [];
  state.plainLyrics = '';
  renderMiniPlayerLyrics();
  container.innerHTML = `
    <div class="ai-lyrics-empty-cta">
      <div class="lyrics-empty">No synced lyrics found for this track.</div>
      <div style="display:flex;gap:8px;flex-wrap:wrap;">
        <button id="inline-ai-gen-btn" class="pill-btn primary">Generate Synced Lyrics</button>
        <button id="inline-paste-lyrics-btn" class="pill-btn subtle">📋 Paste Plain Lyrics</button>
      </div>
    </div>
  `;
  const inlineBtn = document.getElementById('inline-ai-gen-btn');
  if (inlineBtn) inlineBtn.onclick = () => triggerAiLyricsGeneration(track, '', false);
  const inlinePaste = document.getElementById('inline-paste-lyrics-btn');
  if (inlinePaste) inlinePaste.onclick = () => openPasteLyricsBox(track);
  updateLyricsToolbar({
    source: '',
    canGenerate: true,
    hasPlain: false,
    isAi: false,
    track,
  });
  if (allowAuto && state.store.settings?.aiLyricsAuto) {
    triggerAiLyricsGeneration(track, '', false);
  }
}

async function loadLyricsForTrack(track) {
  const container = document.getElementById('fs-lyrics-container');
  container.innerHTML = '<div class="lyrics-empty">Loading synced lyrics...</div>';
  closePasteLyricsBox();
  state.lyrics = [];
  state.plainLyrics = '';
  state.lyricsSource = '';
  state.lyricsProvider = '';
  updateLyricsToolbar({ track });

  try {
    const res = await invoke('get_lyrics', {
      artist: track.artist,
      title: track.title,
      duration: track.duration || null,
      trackId: track.id || null,
      audioPath: track.audioPath || null,
      sourceType: track.sourceType || null,
      trackKey: track.trackKey || null,
    });
    if (state.currentTrack?.id !== track.id) return;
    applyLyricsResultToUI(track, res);
  } catch (_) {
    if (state.currentTrack?.id !== track.id) return;
    applyLyricsResultToUI(track, null);
  }
}

function renderLyricsLines() {
  const container = document.getElementById('fs-lyrics-container');
  container.innerHTML = '';
  state.lyrics.forEach((line, idx) => {
    const el = document.createElement('div');
    el.className = 'lyric-line';
    el.dataset.idx = idx;
    el.textContent = line.text;
    el.onclick = () => {
      if (state.usingMusicKit) {
        invoke('apple_web_control', { action: 'seek', value: line.time }).catch(() => {});
      } else if (audioEl.duration) {
        audioEl.currentTime = line.time;
      }
    };
    container.appendChild(el);
  });
}

function syncLyricsHighlight(currentSec) {
  if (!state.lyrics.length) return;
  let activeIdx = -1;
  for (let i = 0; i < state.lyrics.length; i++) {
    if (state.lyrics[i].time <= currentSec + 0.25) activeIdx = i;
    else break;
  }
  const nodes = document.querySelectorAll('#fs-lyrics-container .lyric-line:not(.is-plain)');
  nodes.forEach((n, i) => {
    const isAct = i === activeIdx;
    if (isAct && !n.classList.contains('active')) {
      n.classList.add('active');
      n.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
    } else if (!isAct) {
      n.classList.remove('active');
    }
  });
  if (IS_MINI_WINDOW && state.miniTab === 'lyrics') {
    const ampNodes = document.querySelectorAll('#amp-lyrics-scroll .amp-lyric-line:not(.is-plain)');
    ampNodes.forEach((n, i) => {
      const isAct = i === activeIdx;
      if (isAct && !n.classList.contains('active')) {
        n.classList.add('active');
        n.scrollIntoView({ behavior: 'smooth', block: 'center', inline: 'nearest' });
      } else if (!isAct) {
        n.classList.remove('active');
      }
    });
  }
}

// ============================================================================
// Views Rendering
// ============================================================================
function renderCurrentView() {
  const root = document.getElementById('main-content');
  window.motionCovers?.cleanupContainer?.(root);
  root.scrollTop = 0;

  switch (state.view) {
    case 'home':
      renderHomeView(root);
      break;
    case 'covers':
      renderAnimatedCoversStudio(root);
      break;
    case 'search':
      renderSearchAndChartsView(root);
      break;
    case 'albums':
      renderAlbumsView(root);
      break;
    case 'artists':
      renderArtistsView(root);
      break;
    case 'album_detail':
      renderAlbumDetailView(root, state.viewArg);
      break;
    case 'artist_detail':
      renderArtistDetailView(root, state.viewArg);
      break;
    case 'recents':
      renderRecentsView(root);
      break;
    case 'songs':
      renderSongsView(root, 'Songs', state.store.tracks);
      break;
    case 'favorites':
      renderFavoritesView(root);
      break;
    case 'unreleased':
      renderCloudUnreleasedView(root);
      break;
    case 'playlist': {
      const pl = (state.store.playlists || []).find((p) => p.id === state.viewArg);
      if (!pl) return renderHomeView(root);
      const idSet = new Set(pl.trackIds);
      const tracks = [...state.store.tracks, ...state.charts].filter((t) => idSet.has(t.id));
      renderSongsView(root, pl.title, tracks, `Playlist • ${tracks.length} songs`);
      break;
    }
    case 'apple_playlist':
      renderApplePlaylistView(root, state.viewArg);
      break;
    case 'spotify_playlist':
      renderSpotifyPlaylistView(root, state.viewArg);
      break;
    case 'settings':
      renderSettingsView(root);
      break;
    default:
      renderHomeView(root);
  }
}

function openAlbumDetail(albumInfo) {
  navigate('album_detail', albumInfo);
}

function openArtistDetail(artistInfo) {
  if (!artistInfo) return;
  const payload = typeof artistInfo === 'string'
    ? { id: null, name: artistInfo, cover: '' }
    : artistInfo;
  if (!payload.name && !payload.id) return;
  navigate('artist_detail', payload);
}

function isAlbumInLibrary(album) {
  if (!album) return false;
  const gKey = album.groupKey || getAlbumGroupKey({ album: album.title || album.album, artist: album.artist });
  const aKey = album.albumKey || normalizeKey(album.artist || '', album.title || album.album || '');
  const titleLow = String(album.title || album.album || '').trim().toLowerCase();
  const albums = groupAlbums(state.store.tracks || []);
  return albums.some((a) =>
    (gKey && a.groupKey === gKey) ||
    (aKey && a.albumKey === aKey) ||
    (titleLow && (a.title || '').trim().toLowerCase() === titleLow &&
      (!album.artist || (a.artist || '').toLowerCase().includes(extractPrimaryArtist(album.artist).toLowerCase())))
  );
}

async function addAlbumToLibraryAction(album, btnEl = null) {
  if (!album) return false;
  const title = album.title || album.album || 'Album';
  const artist = album.artist || 'Unknown Artist';
  const cover = album.artworkUrl || album.cover || null;
  const prevText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = 'Adding...';
  }
  try {
    const res = await invoke('add_album_to_library', {
      albumId: album.id || album.albumId || null,
      title,
      artist,
      cover,
      tracks: Array.isArray(album.tracks) && album.tracks.length ? album.tracks : null,
    });
    if (Array.isArray(res?.tracks)) {
      state.store.tracks = res.tracks;
    }
    const nowSec = Math.floor(Date.now() / 1000);
    const addedKey = album.albumKey || normalizeKey(artist, title);
    const freshTracks = (state.store.tracks || [])
      .filter((t) => (t.albumKey || normalizeKey(t.artist, t.album)) === addedKey)
      .map((t) => ({ ...t, addedAt: t.addedAt || nowSec }));
    if (freshTracks.length) {
      const freshIds = new Set(freshTracks.map((t) => t.id));
      state.cloudSongs = [...freshTracks, ...(state.cloudSongs || []).filter((t) => !freshIds.has(t.id))];
    }
    refreshSidebarBadges();
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.classList.add('added');
      if (btnEl.classList.contains('cover-add-fab')) {
        btnEl.textContent = '✓';
      } else {
        btnEl.classList.remove('primary');
        btnEl.classList.add('subtle');
        btnEl.textContent = '✓ In Library';
      }
    }
    if (['albums', 'songs', 'recents', 'home'].includes(state.view)) {
      renderCurrentView();
    }
    toast(
      res?.cloudSynced
        ? `Added "${title}" (${res.addedCount || ''} tracks) to Apple Music Library`
        : `Added "${title}" (${res?.addedCount || ''} tracks) to Library`
    );
    return true;
  } catch (e) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prevText || '+ Add to Library';
    }
    toast(`Could not add album: ${e}`);
    return false;
  }
}

async function removeAlbumFromLibraryAction(album, btnEl = null) {
  if (!album) return false;
  const title = album.title || album.album || 'Album';
  const artist = album.artist || 'Unknown Artist';
  const count = Array.isArray(album.tracks) && album.tracks.length ? album.tracks.length : null;
  const confirmed = await showConfirmModal({
    title: 'Remove Album from Library?',
    message: `Do you want to delete "${title}" by ${artist}${count ? ` (${count} tracks)` : ''} from your library?`,
    confirmText: 'Delete Album',
    danger: true,
    triggerEl: btnEl,
  });
  if (!confirmed) return false;

  const prevText = btnEl ? btnEl.textContent : '';
  if (btnEl) {
    btnEl.disabled = true;
    btnEl.textContent = 'Removing...';
  }
  try {
    const aKey = album.albumKey || normalizeKey(artist, title);
    const gKey = album.groupKey || getAlbumGroupKey({ album: title, artist });
    const res = await invoke('remove_album_from_library', {
      albumKey: aKey,
      groupKey: gKey,
      title,
      artist,
    });
    if (Array.isArray(res?.tracks)) state.store.tracks = res.tracks;
    if (Array.isArray(res?.pinnedAlbums)) state.store.pinnedAlbums = res.pinnedAlbums;
    if (Array.isArray(res?.favorites)) state.store.favorites = res.favorites;

    const normTitle = String(title).trim().toLowerCase();
    const normPrimary = extractPrimaryArtist(artist).toLowerCase();
    const isMatch = (t) => {
      if (!t) return false;
      const tKey = t.albumKey || normalizeKey(t.artist, t.album);
      if (tKey === aKey || getAlbumGroupKey(t) === gKey) return true;
      return String(t.album || '').trim().toLowerCase() === normTitle &&
        (!normPrimary || extractPrimaryArtist(t.artist || '').toLowerCase() === normPrimary);
    };
    state.cloudSongs = (state.cloudSongs || []).filter((t) => !isMatch(t));
    state.appleAlbums = (state.appleAlbums || []).filter((a) =>
      String(a?.title || '').trim().toLowerCase() !== normTitle ||
      (normPrimary && !String(a?.artist || '').toLowerCase().includes(normPrimary))
    );

    refreshSidebarBadges();
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.classList.remove('added');
      if (btnEl.classList.contains('cover-add-fab')) {
        btnEl.textContent = '+';
      } else {
        btnEl.classList.remove('subtle');
        btnEl.classList.add('accent-outline');
        btnEl.textContent = '+ Add to Library';
      }
    }
    if (['albums', 'songs', 'recents', 'home', 'favorites', 'unreleased'].includes(state.view)) {
      renderCurrentView();
    } else if (state.view === 'album_detail') {
      renderAlbumDetailView(document.getElementById('main-content'), album);
    }
    toast(`Deleted "${title}" (${res?.removedCount || 0} tracks) from Library`);
    return true;
  } catch (e) {
    if (btnEl) {
      btnEl.disabled = false;
      btnEl.textContent = prevText || '✓ In Library';
    }
    toast(`Could not remove album: ${e}`);
    return false;
  }
}

function createAlbumCard(album, tall = false) {
  const card = document.createElement('div');
  card.className = 'media-card';

  const coverWrap = document.createElement('div');
  const repTrack = album.tracks?.[0] || album;
  const inLib = !album.isSongCard && isAlbumInLibrary(album);
  window.motionCovers.renderCover(coverWrap, repTrack, state.store, {
    tall,
    showBadge: true,
    interactive: true,
    enableShader: false,
    isInLibrary: inLib,
    onAddAlbum: !album.isSongCard
      ? (btn) => (isAlbumInLibrary(album)
          ? removeAlbumFromLibraryAction(album, btn)
          : addAlbumToLibraryAction(album, btn))
      : null,
    onPlay: async () => {
      if (album.tracks?.length) {
        playTrack(album.tracks[0], album.tracks);
      } else if (album.id || (album.title && album.artist)) {
        try {
          const detail = await fetchAlbumDetailCached({
            id: album.id || null,
            title: album.title,
            artist: album.artist,
          });
          if (detail?.tracks?.length) {
            playTrack(detail.tracks[0], detail.tracks);
            return;
          }
        } catch (_) {}
        playTrack(repTrack, [repTrack]);
      } else {
        playTrack(repTrack, [repTrack]);
      }
    },
    onCustomize: () => openCoverModal(repTrack, 'album'),
  });

  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = album.title;

  const sub = document.createElement('div');
  sub.className = 'card-sub artist-link';
  sub.textContent = album.artist;
  sub.title = `View artist page: ${album.artist}`;
  sub.onclick = (e) => {
    e.stopPropagation();
    openArtistDetail({ id: album.artistId || null, name: album.artist, cover: '' });
  };

  card.appendChild(coverWrap);
  card.appendChild(title);
  card.appendChild(sub);

  card.onclick = () => {
    if (album.isSongCard && album.tracks?.length) {
      playTrack(album.tracks[0], album.tracks);
    } else if (album.id || album.tracks?.length || album.albumKey) {
      openAlbumDetail({
        id: album.id || null,
        albumKey: album.albumKey,
        title: album.title,
        artist: album.artist,
        artistId: album.artistId || null,
        cover: album.artworkUrl || album.cover || album.artworkPath || '',
        tracks: album.tracks || [],
      });
    } else {
      playTrack(repTrack, [repTrack]);
    }
  };
  card.oncontextmenu = (e) => {
    e.preventDefault();
    const ctxTrack = album.tracks?.[0] || {
      id: album.id || album.albumKey || `${album.artist}-${album.title}`,
      title: album.title,
      artist: album.artist,
      album: album.title,
      albumKey: album.albumKey || normalizeKey(album.artist, album.title),
      artworkUrl: album.artworkUrl || album.cover || null,
      artworkPath: album.artworkPath || null,
      remoteId: album.id || null,
      duration: 0,
      sourceType: 'catalog',
    };
    state.selectedTrack = ctxTrack;
    openSongContextMenu(e.clientX, e.clientY, ctxTrack, album.tracks || [], album);
  };

  return card;
}

function createArtistCard(artist) {
  const card = document.createElement('div');
  card.className = 'media-card';

  const coverWrap = document.createElement('div');
  const frame = document.createElement('div');
  frame.className = 'cover-frame round';
  const staticArt = artist.artworkPath ? window.toFileSrc(artist.artworkPath) : (artist.cover || artist.artworkUrl || '');
  if (staticArt) {
    const img = document.createElement('img');
    img.className = 'cover-layer-img';
    img.loading = 'lazy';
    img.decoding = 'async';
    img.alt = artist.name;
    img.src = staticArt;
    frame.appendChild(img);
  }
  coverWrap.appendChild(frame);

  const title = document.createElement('div');
  title.className = 'card-title';
  title.textContent = artist.name;

  const sub = document.createElement('div');
  sub.className = 'card-sub';
  sub.textContent = artist.genre || (artist.tracks ? `${artist.tracks.length} tracks` : 'Artist');

  card.appendChild(coverWrap);
  card.appendChild(title);
  card.appendChild(sub);
  card.onclick = () => openArtistDetail({ id: artist.id || null, name: artist.name, cover: staticArt });
  return card;
}

function renderCardGridBatched(container, items, cardBuilder) {
  const grid = document.createElement('div');
  grid.className = 'card-grid';
  container.appendChild(grid);

  if (!items || !items.length) return grid;

  let rendered = 0;
  const INITIAL_BATCH = 48;
  const SCROLL_BATCH = 60;
  let sentinel = null;
  let observer = null;

  const appendBatch = (limit) => {
    const frag = document.createDocumentFragment();
    const end = Math.min(items.length, rendered + limit);
    for (let i = rendered; i < end; i++) {
      frag.appendChild(cardBuilder(items[i]));
    }
    rendered = end;
    if (sentinel && sentinel.parentNode === grid) grid.insertBefore(frag, sentinel);
    else grid.appendChild(frag);
    if (rendered >= items.length && sentinel) {
      if (observer) observer.disconnect();
      sentinel.remove();
      sentinel = null;
    }
  };

  appendBatch(INITIAL_BATCH);

  if (rendered < items.length) {
    sentinel = document.createElement('div');
    sentinel.style.height = '1px';
    grid.appendChild(sentinel);
    const scrollRoot = document.getElementById('main-content');
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) appendBatch(SCROLL_BATCH);
      },
      { root: scrollRoot, rootMargin: '400px' }
    );
    observer.observe(sentinel);
  }
  return grid;
}

function renderTrackList(container, tracks) {
  const list = document.createElement('div');
  list.className = 'track-list';

  if (!tracks.length) {
    list.innerHTML = '<p style="color:var(--text-secondary);padding:16px 0;">No tracks found here yet. Add a local music folder or sync your Apple Music Library from Settings or the status bar.</p>';
    container.appendChild(list);
    return;
  }

  // Event delegation for fast tracklist rendering with zero per-row closures
  list.addEventListener('click', (e) => {
    const row = e.target.closest('.track-row');
    if (!row) return;
    const idx = Number(row.dataset.idx);
    const track = tracks[idx];
    if (!track) return;

    if (e.target.closest('.track-artist')) {
      e.stopPropagation();
      openArtistDetail({ id: null, name: track.artist, cover: '' });
      return;
    }
    if (e.target.closest('.track-album')) {
      e.stopPropagation();
      openAlbumDetail({
        id: null,
        albumKey: track.albumKey || normalizeKey(track.artist, track.album),
        title: track.album,
        artist: track.artist,
        cover: window.motionCovers.getStaticArt(track),
        tracks: [],
      });
      return;
    }
    playTrack(track, tracks);
  });

  list.addEventListener('contextmenu', (e) => {
    const row = e.target.closest('.track-row');
    if (!row) return;
    e.preventDefault();
    const idx = Number(row.dataset.idx);
    const track = tracks[idx];
    if (!track) return;
    state.selectedTrack = track;
    openSongContextMenu(e.clientX, e.clientY, track, tracks);
  });

  let renderedCount = 0;
  const INITIAL_BATCH = 60;
  const SCROLL_BATCH = 100;
  let sentinel = null;
  let observer = null;

  const appendBatch = (limit) => {
    const frag = document.createDocumentFragment();
    const end = Math.min(tracks.length, renderedCount + limit);
    for (let idx = renderedCount; idx < end; idx++) {
      const track = tracks[idx];
      const row = document.createElement('div');
      const isPlaying = state.currentTrack?.id === track.id;
      row.className = `track-row${isPlaying ? ' playing' : ''}`;
      row.dataset.idx = String(idx);

      const artSrc = window.motionCovers.getStaticArt(track);

      row.innerHTML = `
        <div class="track-num">${isPlaying ? '<span class="mod-playing-glyph">♫</span><img class="it-playing-icon" src="icons/itunes4/badge-playing-blue.png" alt="▶" />' : idx + 1}</div>
        <div class="track-thumb">${artSrc ? `<img class="track-thumb-img" loading="lazy" decoding="async" src="${escapeHtml(artSrc)}" alt="" />` : ''}</div>
        <div class="track-main">
          <div class="track-title">${escapeHtml(track.title)}${track.explicit ? '<img class="it-explicit-pill" src="icons/itunes4/explicit-pill.png" alt="Explicit" />' : ''}</div>
          <div class="track-artist artist-link" title="View Artist">${escapeHtml(track.artist)}</div>
        </div>
        <div class="track-album album-link" title="View Album">${escapeHtml(track.album)}</div>
        <div class="track-dur">${fmtTime(track.duration)}</div>
      `;
      frag.appendChild(row);
    }
    renderedCount = end;
    if (sentinel && sentinel.parentNode === list) {
      list.insertBefore(frag, sentinel);
    } else {
      list.appendChild(frag);
    }
    if (renderedCount >= tracks.length && sentinel) {
      if (observer) observer.disconnect();
      sentinel.remove();
      sentinel = null;
    }
  };

  appendBatch(INITIAL_BATCH);

  if (renderedCount < tracks.length) {
    sentinel = document.createElement('div');
    sentinel.style.height = '1px';
    list.appendChild(sentinel);
    const scrollRoot = document.getElementById('main-content');
    observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          appendBatch(SCROLL_BATCH);
        }
      },
      { root: scrollRoot, rootMargin: '400px' }
    );
    observer.observe(sentinel);
  }

  container.appendChild(list);
}

function renderHomeView(root) {
  root.innerHTML = '';

  const albums = groupAlbums(state.store.tracks);
  const hasSpotifyData = (state.spotifyRecent || []).length || (state.spotifySavedTracks || []).length;
  if (!albums.length && !state.appleFavorites.length && !state.appleRecent.length && !hasSpotifyData && !(state.store.pinnedAlbums || []).length) {
    const empty = document.createElement('div');
    empty.className = 'settings-panel';
    empty.innerHTML = `
      <h2 style="margin-bottom:6px;">Your Music Library is Empty</h2>
      <p style="color:var(--text-secondary);font-size:0.86rem;line-height:1.5;">
        Sign in to Apple Music, drop MP3/M4A/FLAC files directly onto this window, or scan a local music folder.
      </p>
      <div style="display:flex;gap:10px;margin-top:10px;flex-wrap:wrap;">
        <button id="home-empty-login" class="pill-btn primary">Sign In to Apple Music</button>
        <button id="home-empty-folder" class="pill-btn subtle">Add Music Folder</button>
      </div>
    `;
    root.appendChild(empty);
    empty.querySelector('#home-empty-login').onclick = (e) => openLoginModal(e.currentTarget);
    empty.querySelector('#home-empty-folder').onclick = pickAndAddMusicFolder;
    return;
  }

  // Pinned Albums (from Right-Click -> Pin Album)
  const pinnedKeys = state.store.pinnedAlbums || [];
  if (pinnedKeys.length) {
    const pinnedList = pinnedKeys
      .map((pk) => albums.find((a) => a.albumKey === pk))
      .filter(Boolean);
    if (pinnedList.length) {
      const secPin = document.createElement('div');
      secPin.className = 'section-header';
      secPin.innerHTML = `<h2 class="section-title">Pinned Albums</h2>`;
      root.appendChild(secPin);
      const gridPin = document.createElement('div');
      gridPin.className = 'card-grid';
      pinnedList.forEach((al) => gridPin.appendChild(createAlbumCard(al)));
      root.appendChild(gridPin);
    }
  }

  // Apple Music Favourite Songs (when signed in)
  if (state.appleFavorites.length) {
    const secFav = document.createElement('div');
    secFav.className = 'section-header';
    secFav.innerHTML = `<h2 class="section-title">Your Favourite Songs</h2><button class="pill-btn tiny subtle" id="btn-see-favs">Open Playlist (${state.appleFavorites.length})</button>`;
    root.appendChild(secFav);
    secFav.querySelector('#btn-see-favs').onclick = () => navigate('favorites');

    const gridFav = document.createElement('div');
    gridFav.className = 'card-grid';
    state.appleFavorites.slice(0, 10).forEach((t) => {
      gridFav.appendChild(createAlbumCard({
        albumKey: t.albumKey,
        title: t.title,
        artist: t.artist,
        artworkUrl: t.artworkUrl,
        tracks: [t],
        isSongCard: true,
      }));
    });
    root.appendChild(gridFav);
  }

  // Apple Music Recently Played (when signed in)
  if (state.appleRecent.length) {
    const secRec = document.createElement('div');
    secRec.className = 'section-header';
    secRec.innerHTML = `<h2 class="section-title">Recently Played on Apple Music</h2>`;
    root.appendChild(secRec);

    const gridRec = document.createElement('div');
    gridRec.className = 'card-grid';
    state.appleRecent.slice(0, 10).forEach((al) => {
      gridRec.appendChild(createAlbumCard({
        id: al.id || null,
        albumKey: normalizeKey(al.artist, al.title),
        title: al.title,
        artist: al.artist,
        artworkUrl: al.cover,
        tracks: [],
      }));
    });
    root.appendChild(gridRec);
  }

  // Albums Grid
  if (albums.length) {
    const sec = document.createElement('div');
    sec.className = 'section-header';
    sec.innerHTML = `<h2 class="section-title">Your Library Albums</h2><button class="pill-btn tiny subtle" id="btn-see-albums">See All (${albums.length})</button>`;
    root.appendChild(sec);
    sec.querySelector('#btn-see-albums').onclick = () => navigate('albums');

    const grid = document.createElement('div');
    grid.className = 'card-grid';
    albums.slice(0, 12).forEach((al) => grid.appendChild(createAlbumCard(al)));
    root.appendChild(grid);
  }

  // Apple Music Charts / Top Songs
  if (state.charts.length) {
    const sec2 = document.createElement('div');
    sec2.className = 'section-header';
    sec2.innerHTML = `<h2 class="section-title">Apple Music Top Songs</h2>`;
    root.appendChild(sec2);

    const grid2 = document.createElement('div');
    grid2.className = 'card-grid';
    state.charts.slice(0, 12).forEach((t) => {
      grid2.appendChild(createAlbumCard({
        albumKey: t.albumKey,
        title: t.title,
        artist: t.artist,
        artworkUrl: t.artworkUrl,
        tracks: [t],
        isSongCard: true,
      }));
    });
    root.appendChild(grid2);
  }

  // Spotify Recently Played (when connected)
  if ((state.spotifyRecent || []).length) {
    const secSp = document.createElement('div');
    secSp.className = 'section-header';
    secSp.innerHTML = `<h2 class="section-title">Recently Played on Spotify</h2>`;
    root.appendChild(secSp);

    const gridSp = document.createElement('div');
    gridSp.className = 'card-grid';
    state.spotifyRecent.slice(0, 10).forEach((t) => {
      gridSp.appendChild(createAlbumCard({
        albumKey: t.albumKey,
        title: t.title,
        artist: t.artist,
        artworkUrl: t.artworkUrl,
        tracks: [t],
        isSongCard: true,
      }));
    });
    root.appendChild(gridSp);
  }
}

function renderAnimatedCoversStudio(root) {
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Animated Covers Studio</h1>
        <p class="page-subtitle">Manage custom MP4/GIF/APNG covers, HLS motion artwork, and real-time audio-reactive shaders</p>
      </div>
      <div style="display:flex;gap:10px;">
        <button id="studio-pick-track" class="pill-btn primary">Add Cover</button>
      </div>
    </div>
  `;

  root.querySelector('#studio-pick-track').onclick = (e) => {
    const target = state.currentTrack || state.store.tracks[0] || state.charts[0];
    if (!target) return toast('Add a song or search the catalog first');
    openCoverModal(target, 'album', null, e.currentTarget);
  };

  const rules = Object.values(state.store.coverRules || {});
  const sec = document.createElement('div');
  sec.className = 'section-header';
  sec.innerHTML = `<h2 class="section-title">Active Custom Animated Covers (${rules.length})</h2>`;
  root.appendChild(sec);

  if (!rules.length) {
    const empty = document.createElement('div');
    empty.className = 'settings-panel';
    empty.innerHTML = `
      <p style="color:var(--text-secondary);line-height:1.5;">
        You haven't assigned custom animated covers yet. Hover any album or click <strong>Cover</strong> on any song to attach an <strong>MP4/WebM/GIF/APNG</strong>, Apple Motion stream, or audio-reactive shader.
      </p>
    `;
    root.appendChild(empty);
  } else {
    const grid = document.createElement('div');
    grid.className = 'card-grid';
    rules.forEach((rule) => {
      const card = document.createElement('div');
      card.className = 'media-card';
      const coverWrap = document.createElement('div');
      const matchedTrack = state.store.tracks.find((t) => `track:${t.trackKey}` === rule.key || `album:${t.albumKey}` === rule.key);
      const fakeItem = matchedTrack || { title: rule.label, artist: rule.scope.toUpperCase(), album: rule.label };

      window.motionCovers.renderCover(coverWrap, fakeItem, state.store, {
        forcedRule: rule,
        interactive: true,
        onPlay: () => { if (matchedTrack) playTrack(matchedTrack, state.store.tracks); },
        onCustomize: () => openCoverModal(fakeItem, rule.scope, rule),
      });

      const title = document.createElement('div');
      title.className = 'card-title';
      title.textContent = rule.label;

      const sub = document.createElement('div');
      sub.className = 'card-sub';
      sub.textContent = `${rule.scope.toUpperCase()} • ${rule.mode.toUpperCase()}`;

      card.appendChild(coverWrap);
      card.appendChild(title);
      card.appendChild(sub);
      card.onclick = (e) => openCoverModal(fakeItem, rule.scope, rule, e.currentTarget);
      grid.appendChild(card);
    });
    root.appendChild(grid);
  }

  // Live Shader Gallery
  const sec2 = document.createElement('div');
  sec2.className = 'section-header';
  sec2.innerHTML = `<h2 class="section-title">Built-in Audio-Reactive Shader Presets</h2>`;
  root.appendChild(sec2);

  const presets = [
    { id: 'liquid_pulse', name: 'Liquid Pulse', desc: 'Fluid specular wave + bass zoom' },
    { id: 'vinyl_spin', name: 'Vinyl Spin', desc: 'Rotating vinyl disc + glowing rim' },
    { id: 'aurora_mesh', name: 'Aurora Mesh', desc: 'Flowing dual-color aurora light' },
    { id: 'chromatic_bloom', name: 'Chromatic Bloom', desc: 'RGB prism split on beat peaks' },
    { id: 'ken_burns', name: 'Ken Burns 3D', desc: 'Parallax drift + dust particles' },
  ];

  const pGrid = document.createElement('div');
  pGrid.className = 'card-grid';
  const sampleItem = state.currentTrack || state.store.tracks[0] || state.charts[0] || {
    title: 'Preview',
    artworkUrl: 'https://is1-ssl.mzstatic.com/image/thumb/Music125/v4/2b/b8/0d/2bb80d0b-709d-d1f3-4d2b-0719a11e6145/20UMGIM11048.rgb.jpg/600x600bb.jpg',
  };

  presets.forEach((p) => {
    const card = document.createElement('div');
    card.className = 'media-card';
    const cw = document.createElement('div');
    window.motionCovers.renderCover(cw, sampleItem, state.store, {
      forcedRule: {
        mode: 'shader',
        shaderPreset: p.id,
        shaderIntensity: 1.2,
        glowPrimary: '#fa243c',
        glowSecondary: '#7c3aed',
      },
      showBadge: true,
    });
    const t = document.createElement('div');
    t.className = 'card-title';
    t.textContent = p.name;
    const s = document.createElement('div');
    s.className = 'card-sub';
    s.textContent = p.desc;
    card.appendChild(cw);
    card.appendChild(t);
    card.appendChild(s);
    card.onclick = async () => {
      state.store.settings.defaultShaderPreset = p.id;
      await invoke('update_settings', { settings: state.store.settings });
      toast(`Default shader set to ${p.name}`);
      updateNowPlayingUI();
    };
    pGrid.appendChild(card);
  });
  root.appendChild(pGrid);
}

async function fetchAlbumDetailCached({ id = null, albumKey = null, title = '', artist = '' }) {
  const key = id ? `id:${id}` : (albumKey || normalizeKey(artist, title));
  if (albumDetailCache.has(key)) return albumDetailCache.get(key);
  const res = id && String(id).startsWith('sp-alb-')
    ? await invoke('get_spotify_album_detail', { albumId: id })
    : await invoke('get_album_detail', {
        albumId: id || null,
        albumTitle: title || null,
        artistName: artist || null,
      });
  if (res && res.tracks?.length) {
    albumDetailCache.set(key, res);
  }
  return res;
}

async function fetchArtistDetailCached({ id = null, name = '' }) {
  const key = id ? `id:${id}` : `name:${(name || '').trim().toLowerCase()}`;
  if (artistDetailCache.has(key)) return artistDetailCache.get(key);
  const res = await invoke('get_artist_detail', {
    artistId: id || null,
    artistName: name || null,
  });
  if (res) {
    artistDetailCache.set(key, res);
  }
  return res;
}

function renderCollapsibleTrackSection(parent, title, tracks, initialLimit = 6) {
  if (!tracks || !tracks.length) return;
  let expanded = false;
  const header = document.createElement('div');
  header.className = 'section-header';
  const titleEl = document.createElement('h2');
  titleEl.className = 'section-title';
  titleEl.textContent = title;
  header.appendChild(titleEl);

  let toggleBtn = null;
  if (tracks.length > initialLimit) {
    toggleBtn = document.createElement('button');
    toggleBtn.type = 'button';
    toggleBtn.className = 'pill-btn tiny subtle';
    toggleBtn.textContent = `Show All (${tracks.length})`;
    header.appendChild(toggleBtn);
  }
  parent.appendChild(header);

  const listSlot = document.createElement('div');
  parent.appendChild(listSlot);

  const draw = () => {
    listSlot.innerHTML = '';
    const slice = expanded ? tracks : tracks.slice(0, initialLimit);
    renderTrackList(listSlot, slice);
    if (toggleBtn) {
      toggleBtn.textContent = expanded ? 'Show Less' : `Show All (${tracks.length})`;
    }
  };

  if (toggleBtn) {
    toggleBtn.onclick = () => {
      expanded = !expanded;
      draw();
    };
  }
  draw();
}

function renderSearchAndChartsView(root) {
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">${state.searchQuery ? `Results for "${escapeHtml(state.searchQuery)}"` : 'iTunes Store &amp; Top Charts'}</h1>
        <p class="page-subtitle">Search songs, albums, artists, or browse Apple Music charts</p>
      </div>
    </div>
  `;

  if (state.searchResults) {
    const q = state.searchQuery.toLowerCase();
    const localMatches = state.store.tracks.filter(
      (t) => t.title.toLowerCase().includes(q) || t.artist.toLowerCase().includes(q) || t.album.toLowerCase().includes(q)
    );

    if (state.searchResults.artists?.length) {
      const h = document.createElement('div');
      h.className = 'section-header';
      h.innerHTML = `<h2 class="section-title">Artists</h2>`;
      root.appendChild(h);
      const grid = document.createElement('div');
      grid.className = 'card-grid';
      state.searchResults.artists.forEach((art) => grid.appendChild(createArtistCard(art)));
      root.appendChild(grid);
    }

    if (state.searchResults.albums?.length) {
      const h = document.createElement('div');
      h.className = 'section-header';
      h.innerHTML = `<h2 class="section-title">Albums</h2>`;
      root.appendChild(h);
      const grid = document.createElement('div');
      grid.className = 'card-grid';
      state.searchResults.albums.forEach((a) => {
        grid.appendChild(createAlbumCard({
          id: a.id,
          albumKey: normalizeKey(a.artist, a.title),
          title: a.title,
          artist: a.artist,
          artworkUrl: a.cover,
          tracks: [],
        }));
      });
      root.appendChild(grid);
    }

    if (state.searchResults.songs?.length) {
      renderCollapsibleTrackSection(root, 'Songs', state.searchResults.songs, 6);
    }

    if (localMatches.length) {
      renderCollapsibleTrackSection(root, 'From Your Library', localMatches, 6);
    }
  } else {
    const h = document.createElement('div');
    h.className = 'section-header';
    h.innerHTML = `<h2 class="section-title">Top Chart Songs</h2>`;
    root.appendChild(h);
    renderTrackList(root, state.charts);
  }
}

function renderAlbumsView(root) {
  const albums = groupAlbums(state.store.tracks);
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Albums</h1>
        <p class="page-subtitle">${albums.length} albums in your library</p>
      </div>
    </div>
  `;
  renderCardGridBatched(root, albums, (al) => createAlbumCard(al));
}

function renderArtistsView(root) {
  const artists = groupArtists(state.store.tracks);
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Artists</h1>
        <p class="page-subtitle">${artists.length} artists in your library</p>
      </div>
    </div>
  `;
  renderCardGridBatched(root, artists, (art) => createArtistCard(art));
}

async function renderAlbumDetailView(root, albumArg) {
  const isStringArg = typeof albumArg === 'string';
  const reqObj = isStringArg ? { albumKey: albumArg } : (albumArg || {});
  const albums = groupAlbums(state.store.tracks);
  const localAlbum = albums.find((a) =>
    (reqObj.groupKey && a.groupKey === reqObj.groupKey) ||
    (reqObj.albumKey && a.albumKey === reqObj.albumKey) ||
    (reqObj.title && reqObj.artist && normalizeKey(a.artist, a.title) === normalizeKey(reqObj.artist, reqObj.title)) ||
    (reqObj.title && a.title.toLowerCase() === reqObj.title.toLowerCase() && Array.isArray(reqObj.tracks) && reqObj.tracks.length && a.tracks.some((x) => x.id === reqObj.tracks[0]?.id))
  );

  let album = localAlbum
    ? { ...localAlbum }
    : {
        id: reqObj.id || null,
        albumKey: reqObj.albumKey || normalizeKey(reqObj.artist, reqObj.title),
        title: reqObj.title || 'Album',
        artist: reqObj.artist || 'Unknown Artist',
        artistId: reqObj.artistId || null,
        artworkUrl: reqObj.cover || '',
        releaseDate: '',
        tracks: Array.isArray(reqObj.tracks) ? reqObj.tracks : [],
      };

  const renderAlbumContent = (data, isLoading = false) => {
    const repTrack = data.tracks?.[0] || {
      albumKey: data.albumKey,
      trackKey: data.albumKey,
      title: data.title,
      artist: data.artist,
      album: data.title,
      artworkPath: data.artworkPath,
      artworkUrl: data.artworkUrl || data.cover,
    };
    const metaSub = isLoading
      ? 'Loading full tracklist...'
      : `${data.tracks.length} tracks${data.releaseDate ? ` • ${data.releaseDate}` : ''}`;

    const inLib = isAlbumInLibrary(data);
    root.innerHTML = '';
    const hero = document.createElement('div');
    hero.className = 'detail-hero';
    hero.innerHTML = `
      <div id="detail-cover-box" class="detail-cover-box"></div>
      <div class="detail-meta">
        <h1>${escapeHtml(data.title)}</h1>
        <p><span id="detail-artist-link" class="artist-link" style="font-weight:600;">${escapeHtml(data.artist)}</span> • ${escapeHtml(metaSub)}</p>
        <div class="detail-actions">
          <button id="detail-play-all" class="pill-btn primary" ${!data.tracks.length ? 'disabled' : ''}>▶ Play Album</button>
          <button id="detail-add-library" class="pill-btn ${inLib ? 'subtle' : 'accent-outline'}">${inLib ? '✓ In Library' : '+ Add to Library'}</button>
          <button id="detail-animate-album" class="pill-btn subtle">Customize Cover</button>
          <button id="detail-share-album" class="pill-btn subtle">↗ Share</button>
        </div>
      </div>
    `;
    root.appendChild(hero);

    window.motionCovers.renderCover(hero.querySelector('#detail-cover-box'), repTrack, state.store, {
      showBadge: true,
      enableShader: true,
    });
    hero.querySelector('#detail-artist-link').onclick = () => {
      openArtistDetail({ id: data.artistId || null, name: data.artist, cover: '' });
    };
    hero.querySelector('#detail-play-all').onclick = () => {
      if (data.tracks.length) playTrack(data.tracks[0], data.tracks);
    };
    hero.querySelector('#detail-add-library').onclick = (e) => {
      if (isAlbumInLibrary(data)) {
        removeAlbumFromLibraryAction(data, e.currentTarget);
      } else {
        addAlbumToLibraryAction(data, e.currentTarget);
      }
    };
    hero.querySelector('#detail-animate-album').onclick = (e) => {
      openCoverModal(repTrack, 'album', null, e.currentTarget);
    };
    hero.querySelector('#detail-share-album').onclick = (e) => {
      openShareModal({
        kind: 'album',
        remoteId: data.id || repTrack.remoteId || null,
        title: data.title,
        artist: data.artist,
        album: data.title,
        artworkUrl: window.motionCovers.getStaticArt(repTrack) || data.artworkUrl || data.cover || '',
      }, e.currentTarget);
    };

    if (isLoading) {
      const p = document.createElement('p');
      p.style.cssText = 'color:var(--text-secondary);padding:12px 0;';
      p.textContent = 'Fetching album tracklist from Apple Music...';
      root.appendChild(p);
    } else {
      renderTrackList(root, data.tracks);
    }
  };

  // If this came from catalog search or lacks a full album tracklist, fetch live tracks
  const needsCatalogFetch = !localAlbum && (!album.tracks || album.tracks.length <= 1);
  if (!needsCatalogFetch) {
    renderAlbumContent(album, false);
    return;
  }

  renderAlbumContent(album, true);
  const currentReq = state.viewArg;
  try {
    const fetched = await fetchAlbumDetailCached({
      id: album.id,
      albumKey: album.albumKey,
      title: album.title,
      artist: album.artist,
    });
    if (state.view !== 'album_detail' || state.viewArg !== currentReq) return;
    if (fetched) {
      album = {
        ...album,
        id: fetched.id || album.id,
        title: fetched.title || album.title,
        artist: fetched.artist || album.artist,
        artistId: fetched.artistId || album.artistId,
        artworkUrl: fetched.cover || album.artworkUrl,
        releaseDate: fetched.releaseDate || '',
        tracks: fetched.tracks?.length ? fetched.tracks : album.tracks,
      };
    }
  } catch (e) {
    console.warn('Album fetch failed:', e);
  }
  if (state.view === 'album_detail' && state.viewArg === currentReq) {
    renderAlbumContent(album, false);
  }
}

async function renderArtistDetailView(root, artistArg) {
  const req = typeof artistArg === 'string' ? { id: null, name: artistArg, cover: '' } : (artistArg || {});
  const artistName = req.name || 'Artist';
  const nameLower = artistName.trim().toLowerCase();

  // Gather any local/synced library songs & albums matching this artist
  const localSongs = (state.store.tracks || []).filter((t) => (t.artist || '').trim().toLowerCase().includes(nameLower));
  const localAlbums = groupAlbums(localSongs);

  const renderArtistPage = (data, isLoading = false) => {
    root.innerHTML = '';
    const hero = document.createElement('div');
    hero.className = 'detail-hero';
    hero.innerHTML = `
      <div id="artist-cover-box" class="detail-cover-box"></div>
      <div class="detail-meta">
        <h1>${escapeHtml(data.name)}</h1>
        <p>${escapeHtml(data.genre || 'Artist')}${isLoading ? ' • Loading catalog...' : ` • ${data.topSongs.length} songs • ${data.albums.length} albums`}</p>
        <div class="detail-actions">
          <button id="artist-play-top" class="pill-btn primary" ${!data.topSongs.length ? 'disabled' : ''}>▶ Play Top Songs</button>
          <button id="artist-shuffle-top" class="pill-btn subtle" ${!data.topSongs.length ? 'disabled' : ''}>Shuffle</button>
          <button id="artist-share" class="pill-btn subtle">↗ Share</button>
        </div>
      </div>
    `;
    root.appendChild(hero);

    const coverBox = hero.querySelector('#artist-cover-box');
    const coverUrl = data.cover || data.albums?.[0]?.cover || data.albums?.[0]?.artworkUrl || localSongs[0]?.artworkUrl || '';
    coverBox.innerHTML = `<div class="cover-frame round">${coverUrl ? `<img class="cover-layer-img" src="${escapeHtml(coverUrl)}" alt="${escapeHtml(data.name)}" />` : ''}</div>`;

    hero.querySelector('#artist-play-top').onclick = () => {
      if (data.topSongs.length) playTrack(data.topSongs[0], data.topSongs);
    };
    hero.querySelector('#artist-shuffle-top').onclick = () => {
      if (!data.topSongs.length) return;
      const shuffled = [...data.topSongs].sort(() => Math.random() - 0.5);
      playTrack(shuffled[0], shuffled);
    };
    hero.querySelector('#artist-share').onclick = (e) => {
      openShareModal({
        kind: 'artist',
        remoteId: data.id || null,
        title: data.name,
        artist: data.name,
        artworkUrl: coverUrl || '',
      }, e.currentTarget);
    };

    if (data.topSongs.length) {
      renderCollapsibleTrackSection(root, 'Top Songs', data.topSongs, 6);
    }

    if (data.albums.length) {
      const hAlb = document.createElement('div');
      hAlb.className = 'section-header';
      hAlb.innerHTML = `<h2 class="section-title">Albums &amp; Releases</h2>`;
      root.appendChild(hAlb);
      renderCardGridBatched(root, data.albums, (al) => createAlbumCard({
        id: al.id || null,
        albumKey: al.albumKey || normalizeKey(al.artist || data.name, al.title),
        title: al.title,
        artist: al.artist || data.name,
        artistId: data.id || null,
        artworkUrl: al.cover || al.artworkUrl || '',
        artworkPath: al.artworkPath || null,
        tracks: al.tracks || [],
      }));
    }
  };

  renderArtistPage({
    id: req.id || null,
    name: artistName,
    genre: 'Artist',
    cover: req.cover || '',
    topSongs: localSongs,
    albums: localAlbums,
  }, true);

  const currentReq = state.viewArg;
  try {
    const fetched = await fetchArtistDetailCached({ id: req.id, name: artistName });
    if (state.view !== 'artist_detail' || state.viewArg !== currentReq) return;
    if (fetched) {
      const catalogSongs = Array.isArray(fetched.topSongs) ? fetched.topSongs : [];
      const songSeen = new Set(catalogSongs.map((s) => normalizeKey(s.artist, s.title)));
      const mergedSongs = [...catalogSongs];
      for (const s of localSongs) {
        const k = normalizeKey(s.artist, s.title);
        if (!songSeen.has(k)) {
          songSeen.add(k);
          mergedSongs.push(s);
        }
      }
      const albSeen = new Set(localAlbums.map((a) => a.albumKey));
      const mergedAlbums = [...localAlbums];
      for (const al of fetched.albums || []) {
        const k = normalizeKey(al.artist || fetched.name, al.title);
        if (!albSeen.has(k)) {
          albSeen.add(k);
          mergedAlbums.push(al);
        }
      }
      renderArtistPage({
        id: fetched.id || req.id,
        name: fetched.name || artistName,
        genre: fetched.genre || 'Artist',
        cover: fetched.cover || req.cover || '',
        topSongs: mergedSongs,
        albums: mergedAlbums,
      }, false);
      return;
    }
  } catch (e) {
    console.warn('Artist fetch failed:', e);
  }
  if (state.view === 'artist_detail' && state.viewArg === currentReq) {
    renderArtistPage({
      id: req.id || null,
      name: artistName,
      genre: 'Artist',
      cover: req.cover || '',
      topSongs: localSongs,
      albums: localAlbums,
    }, false);
  }
}

function renderSongsView(root, title, tracks, subtitle = null) {
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">${escapeHtml(title)}</h1>
        <p class="page-subtitle">${escapeHtml(subtitle || `${tracks.length} tracks`)}</p>
      </div>
      ${tracks.length ? `<button id="songs-play-all" class="pill-btn primary">▶ Play All</button>` : ''}
    </div>
  `;
  if (tracks.length) {
    root.querySelector('#songs-play-all').onclick = () => playTrack(tracks[0], tracks);
  }
  renderTrackList(root, tracks);
}

async function toggleFavoriteTrack(track) {
  if (!track || !track.id) return;
  const favs = await invoke('toggle_favorite', { trackId: track.id, track });
  state.store.favorites = favs;
  state.store.favoriteTracks = state.store.favoriteTracks || {};
  const isNowFav = favs.includes(track.id);
  if (isNowFav) {
    state.store.favoriteTracks[track.id] = track;
  } else {
    delete state.store.favoriteTracks[track.id];
    state.appleFavorites = (state.appleFavorites || []).filter(
      (t) => t.id !== track.id && (!track.trackKey || t.trackKey !== track.trackKey)
    );
  }
  updateNowPlayingUI();
  if (state.view === 'favorites') {
    renderCurrentView();
  }
  return isNowFav;
}

function getRecentlyAddedBucket(unixSec) {
  const ts = Number(unixSec) || 0;
  if (ts <= 0) return 'Earlier';
  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime() / 1000;
  const startOfYesterday = startOfToday - 86400;
  const daysSinceMonday = (now.getDay() + 6) % 7;
  const startOfThisWeek = startOfToday - daysSinceMonday * 86400;
  const startOfLastWeek = startOfThisWeek - 7 * 86400;
  const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1).getTime() / 1000;

  if (ts >= startOfToday) return 'Today';
  if (ts >= startOfYesterday) return 'Yesterday';
  if (ts >= startOfThisWeek) return 'This Week';
  if (ts >= startOfLastWeek) return 'Last Week';
  if (ts >= startOfLastMonth) return 'Last Month';
  return 'Earlier';
}

async function renderRecentsView(root) {
  const needsAppleDates =
    state.store.session?.hasMusickitAuth &&
    (state.cloudSongs.length === 0 || !state.cloudSongs.some((t) => Number(t.addedAt) > 0));

  if (needsAppleDates) {
    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Recently Added</h1>
          <p class="page-subtitle">Loading your newest library additions &amp; dates...</p>
        </div>
      </div>
    `;
    try {
      const songs = await invoke('get_apple_library_songs');
      state.cloudSongs = Array.isArray(songs) ? songs : [];
      const boot = await invoke('get_bootstrap_state');
      if (boot?.tracks) state.store.tracks = boot.tracks;
      refreshSidebarBadges();
    } catch (_) {}
    if (state.view !== 'recents') return;
  }

  const localUploads = state.store.tracks.filter(
    (t) => t.sourceType === 'local_upload' || t.sourceType === 'local'
  );
  const cloudRecent = state.cloudSongs.length
    ? state.cloudSongs
    : state.store.tracks.filter((t) => t.sourceType !== 'local' && t.sourceType !== 'local_upload');

  const storeById = new Map((state.store.tracks || []).map((t) => [t.id, t]));
  const seenIds = new Set();
  const seenKeys = new Set();
  const combined = [];
  for (const rawT of [...localUploads, ...cloudRecent]) {
    const storeMatch = storeById.get(rawT.id);
    const t = (!rawT.addedAt && storeMatch?.addedAt) ? { ...rawT, addedAt: storeMatch.addedAt } : rawT;
    const tk = t.trackKey || normalizeKey(t.artist || '', t.title || '');
    if (seenIds.has(t.id) || (tk && seenKeys.has(tk))) continue;
    seenIds.add(t.id);
    if (tk) seenKeys.add(tk);
    combined.push(t);
  }

  combined.sort((a, b) => (Number(b.addedAt) || 0) - (Number(a.addedAt) || 0));
  const recentList = combined.slice(0, 300);

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Recently Added</h1>
        <p class="page-subtitle">Newest songs &amp; albums added to your library • ${recentList.length} items</p>
      </div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        ${recentList.length ? `<button id="rec-play-all" class="pill-btn primary">▶ Play All</button>` : ''}
        <button id="rec-refresh" class="pill-btn subtle">↻ Refresh</button>
      </div>
    </div>
    <div style="display:flex;gap:12px;align-items:center;margin-bottom:14px;">
      <div class="segmented" id="rec-filter-seg" style="width:240px;max-width:100%;">
        <button type="button" data-filter="songs" class="${state.recentsFilter === 'songs' ? 'active' : ''}">Songs</button>
        <button type="button" data-filter="albums" class="${state.recentsFilter === 'albums' ? 'active' : ''}">Albums</button>
      </div>
    </div>
    <div id="rec-results"></div>
  `;

  const body = root.querySelector('#rec-results');
  const BUCKET_ORDER = ['Today', 'Yesterday', 'This Week', 'Last Week', 'Last Month', 'Earlier'];

  if (!recentList.length) {
    body.innerHTML = '<p style="color:var(--text-secondary);padding:12px 0;">No library items yet. Add albums or drop audio files to see them organized by Today, Yesterday, This Week, Last Week, and Last Month.</p>';
  } else if (state.recentsFilter === 'albums') {
    const albums = groupAlbums(recentList).sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0));
    const grouped = new Map(BUCKET_ORDER.map((k) => [k, []]));
    for (const al of albums) {
      grouped.get(getRecentlyAddedBucket(al.addedAt)).push(al);
    }
    for (const label of BUCKET_ORDER) {
      const items = grouped.get(label);
      if (!items || !items.length) continue;
      const sec = document.createElement('div');
      sec.className = 'section-header';
      sec.innerHTML = `<h2 class="section-title">${label}</h2><span style="font-size:0.74rem;opacity:0.8;">${items.length} ${items.length === 1 ? 'album' : 'albums'}</span>`;
      body.appendChild(sec);
      const grid = document.createElement('div');
      grid.className = 'card-grid';
      items.forEach((al) => grid.appendChild(createAlbumCard(al)));
      body.appendChild(grid);
    }
  } else {
    const grouped = new Map(BUCKET_ORDER.map((k) => [k, []]));
    for (const t of recentList) {
      grouped.get(getRecentlyAddedBucket(t.addedAt)).push(t);
    }
    for (const label of BUCKET_ORDER) {
      const items = grouped.get(label);
      if (!items || !items.length) continue;
      const sec = document.createElement('div');
      sec.className = 'section-header';
      sec.innerHTML = `<h2 class="section-title">${label}</h2><span style="font-size:0.74rem;opacity:0.8;">${items.length} ${items.length === 1 ? 'song' : 'songs'}</span>`;
      body.appendChild(sec);
      const listWrap = document.createElement('div');
      renderTrackList(listWrap, items);
      body.appendChild(listWrap);
    }
  }

  if (root.querySelector('#rec-play-all')) {
    root.querySelector('#rec-play-all').onclick = () => {
      if (recentList.length) playTrack(recentList[0], recentList);
    };
  }
  root.querySelector('#rec-refresh').onclick = async () => {
    toast('Refreshing Recently Added...');
    try {
      if (state.store.session?.hasMusickitAuth) {
        state.cloudSongs = await invoke('get_apple_library_songs');
      }
      const boot = await invoke('get_bootstrap_state');
      if (boot?.tracks) state.store.tracks = boot.tracks;
      refreshSidebarBadges();
      renderCurrentView();
    } catch (e) {
      toast(`Refresh failed: ${e}`);
    }
  };
  root.querySelectorAll('#rec-filter-seg button').forEach((b) => {
    b.onclick = () => {
      state.recentsFilter = b.dataset.filter;
      renderCurrentView();
    };
  });
}

async function renderFavoritesView(root) {
  // If signed in and Apple Music Favorites playlist isn't loaded yet, fetch it now
  if (state.store.session?.hasMusickitAuth && !state.appleAuthExpired && state.appleFavorites.length === 0) {
    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Favourite Songs</h1>
          <p class="page-subtitle">Loading your Apple Music Favorites playlist...</p>
        </div>
      </div>
    `;
    try {
      const favs = await invoke('get_apple_favorites_tracks');
      state.appleFavorites = Array.isArray(favs) ? favs : [];
    } catch (_) {}
    if (state.view !== 'favorites') return;
  }

  const byId = new Map();
  for (const pool of [
    state.appleFavorites,
    state.store.tracks,
    state.charts,
    state.cloudSongs,
    state.appleRecent,
  ]) {
    for (const t of pool || []) {
      if (t?.id && !byId.has(t.id)) byId.set(t.id, t);
    }
  }
  for (const [id, t] of Object.entries(state.store.favoriteTracks || {})) {
    if (t && !byId.has(id)) byId.set(id, t);
  }

  // Preserve state.store.favorites order ([0] = most recently liked) at the top
  const orderedLocalFavs = [];
  for (const id of state.store.favorites || []) {
    const t = byId.get(id);
    if (t) orderedLocalFavs.push(t);
  }

  const seenIds = new Set();
  const seenKeys = new Set();
  const combined = [];
  for (const t of [...orderedLocalFavs, ...state.appleFavorites, ...(state.spotifySavedTracks || [])]) {
    const tk = t.trackKey || normalizeKey(t.artist || '', t.title || '');
    if (seenIds.has(t.id) || (tk && seenKeys.has(tk))) continue;
    seenIds.add(t.id);
    if (tk) seenKeys.add(tk);
    combined.push(t);
  }

  const sub = state.appleFavorites.length
    ? `Apple Music Favourite Songs & Starred Tracks • ${combined.length} songs`
    : state.appleAuthExpired
      ? `Apple Music session expired (${combined.length} local starred tracks)`
      : `${combined.length} favorite tracks`;
  renderSongsView(root, 'Favourite Songs', combined, sub);

  if (state.appleAuthExpired || !state.store.session?.hasMusickitAuth) {
    const banner = document.createElement('div');
    banner.className = 'folder-chip';
    banner.style.cssText = 'margin: 0 0 14px; display:flex; align-items:center; justify-content:space-between; gap:12px;';
    banner.innerHTML = `
      <span>${state.appleAuthExpired ? 'Apple Music session expired — sign in again to load your full Favourite Songs playlist &amp; Apple Music playlists.' : 'Sign in to Apple Music to sync your Favourite Songs playlist.'}</span>
      <button id="fav-relogin-btn" class="pill-btn primary tiny">Sign In with Apple Music</button>
    `;
    const header = root.querySelector('.page-header');
    if (header && header.nextSibling) root.insertBefore(banner, header.nextSibling);
    else root.prepend(banner);
    banner.querySelector('#fav-relogin-btn').onclick = (e) => openLoginModal(e.currentTarget);
  }
}

async function renderCloudUnreleasedView(root) {
  const localUploads = state.store.tracks.filter((t) => t.sourceType === 'local_upload');
  const cloudPool = state.cloudSongs.length
    ? state.cloudSongs
    : state.store.tracks.filter((t) => t.sourceType === 'cloud_upload' || t.sourceType === 'musickit');

  if (state.store.session?.hasMusickitAuth && cloudPool.length === 0) {
    root.innerHTML = `
      <div class="page-header">
        <div>
          <h1 class="page-title">Cloud &amp; Unreleased</h1>
          <p class="page-subtitle">Syncing your iCloud Music Library uploads...</p>
        </div>
      </div>
    `;
    try {
      const songs = await invoke('get_apple_library_songs');
      state.cloudSongs = Array.isArray(songs) ? songs : [];
      state.store.tracks = (await invoke('get_bootstrap_state')).tracks || state.store.tracks;
      refreshSidebarBadges();
    } catch (e) {
      toast(`Cloud sync error: ${e}`);
    }
    if (state.view !== 'unreleased') return;
  }

  const latestLocalUploads = state.store.tracks.filter((t) => t.sourceType === 'local_upload');
  const cloudRefreshed = state.cloudSongs.length
    ? state.cloudSongs
    : state.store.tracks.filter((t) => t.sourceType === 'cloud_upload' || t.sourceType === 'musickit');
  const seenIds = new Set(latestLocalUploads.map((t) => t.id));
  const seenKeys = new Set(latestLocalUploads.map((t) => t.trackKey).filter(Boolean));
  const dedupeCloud = (t) => !seenIds.has(t.id) && (!t.trackKey || !seenKeys.has(t.trackKey));
  const allCloud = [...latestLocalUploads, ...cloudRefreshed.filter(dedupeCloud)];
  const uploadsOnly = [
    ...latestLocalUploads,
    ...cloudRefreshed.filter((t) => t.sourceType === 'cloud_upload' && dedupeCloud(t)),
  ];
  const q = (state.unreleasedQuery || '').trim().toLowerCase();
  const baseList = state.unreleasedFilter === 'all' ? allCloud : uploadsOnly;
  const filtered = q
    ? baseList.filter(
        (t) =>
          t.title.toLowerCase().includes(q) ||
          t.artist.toLowerCase().includes(q) ||
          t.album.toLowerCase().includes(q)
      )
    : baseList;

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Cloud &amp; Unreleased</h1>
        <p class="page-subtitle">${uploadsOnly.length} unreleased tracks (${latestLocalUploads.length} local drops) • ${allCloud.length} total songs — drag &amp; drop audio files to auto-sync to Apple Music Cloud</p>
      </div>
      <div style="display:flex;gap:10px;align-items:center;flex-wrap:wrap;">
        ${filtered.length ? `<button id="unr-play-all" class="pill-btn primary">▶ Play All</button>` : ''}
        <button id="unr-upload-btn" class="pill-btn primary">+ Upload Unreleased</button>
        ${latestLocalUploads.length ? `<button id="unr-sync-cloud" class="pill-btn accent-outline" title="Queue local unreleased uploads in Apple Music Auto-Add for iCloud sync">☁ Sync to iCloud</button>` : ''}
        <button id="unr-refresh" class="pill-btn subtle">↻ Refresh Cloud</button>
      </div>
    </div>
    <div style="display:flex;gap:12px;align-items:center;flex-wrap:wrap;margin-bottom:18px;">
      <div class="segmented" id="unr-filter-seg" style="width:360px;max-width:100%;">
        <button type="button" data-filter="uploads" class="${state.unreleasedFilter === 'uploads' ? 'active' : ''}">Unreleased (${uploadsOnly.length})</button>
        <button type="button" data-filter="albums" class="${state.unreleasedFilter === 'albums' ? 'active' : ''}">Albums</button>
        <button type="button" data-filter="all" class="${state.unreleasedFilter === 'all' ? 'active' : ''}">All Cloud (${allCloud.length})</button>
      </div>
      <input id="unr-search" class="settings-input" style="max-width:300px;" type="text" placeholder="Filter Carti, Ken Carson, Young Thug..." value="${escapeHtml(state.unreleasedQuery)}" />
    </div>
    <div id="unr-results"></div>
  `;

  const resultsContainer = root.querySelector('#unr-results');
  const renderUnrBody = () => {
    resultsContainer.innerHTML = '';
    const qStr = (state.unreleasedQuery || '').trim().toLowerCase();
    const list = qStr
      ? baseList.filter(
          (t) =>
            t.title.toLowerCase().includes(qStr) ||
            t.artist.toLowerCase().includes(qStr) ||
            t.album.toLowerCase().includes(qStr)
        )
      : baseList;

    if (root.querySelector('#unr-play-all')) {
      root.querySelector('#unr-play-all').onclick = () => {
        if (list.length) playTrack(list[0], list);
      };
    }

    if (state.unreleasedFilter === 'albums') {
      const albums = groupAlbums(list);
      const grid = document.createElement('div');
      grid.className = 'card-grid';
      albums.forEach((al) => grid.appendChild(createAlbumCard(al)));
      resultsContainer.appendChild(grid);
    } else {
      renderTrackList(resultsContainer, list);
    }
  };

  root.querySelector('#unr-upload-btn').onclick = async () => {
    try {
      const picked = await window.__TAURI__.dialog.open({
        multiple: true,
        title: 'Upload Unreleased Audio Files',
        filters: [{ name: 'Audio Files', extensions: ['mp3', 'm4a', 'flac', 'wav', 'ogg', 'aac', 'opus', 'aiff', 'aif', 'wma'] }],
      });
      if (!picked) return;
      const paths = Array.isArray(picked) ? picked : [picked];
      await handleDroppedPaths(paths);
    } catch (e) {
      toast(`Upload failed: ${e}`);
    }
  };
  if (root.querySelector('#unr-sync-cloud')) {
    root.querySelector('#unr-sync-cloud').onclick = async () => {
      toast('Syncing local unreleased uploads to Apple Music Cloud...');
      try {
        const rep = await invoke('sync_local_uploads_to_apple_cloud');
        toast(
          rep?.syncedToAppleCloud
            ? `Queued ${rep.syncedToAppleCloud} track(s) in Apple Music Auto-Add for iCloud sync`
            : 'No local unreleased uploads found to sync'
        );
      } catch (e) {
        toast(`Cloud sync error: ${e}`);
      }
    };
  }
  root.querySelector('#unr-refresh').onclick = async () => {
    toast('Refreshing iCloud Music Library...');
    try {
      state.cloudSongs = await invoke('get_apple_library_songs');
      state.store.tracks = (await invoke('get_bootstrap_state')).tracks || state.store.tracks;
      refreshSidebarBadges();
      renderCurrentView();
      toast(`Synced ${state.cloudSongs.length} cloud songs`);
    } catch (e) {
      toast(`Refresh error: ${e}`);
    }
  };
  root.querySelectorAll('#unr-filter-seg button').forEach((b) => {
    b.onclick = () => {
      state.unreleasedFilter = b.dataset.filter;
      renderCurrentView();
    };
  });
  const sBox = root.querySelector('#unr-search');
  sBox.addEventListener('input', (e) => {
    state.unreleasedQuery = e.target.value;
    renderUnrBody();
  });

  renderUnrBody();
}

async function renderApplePlaylistView(root, playlistId) {
  const pl = state.applePlaylists.find((p) => p.id === playlistId);
  const title = pl ? pl.title : 'Apple Music Playlist';

  const showOrEmpty = (tracks) => {
    if (!tracks.length) {
      root.innerHTML = `
        <div class="page-header">
          <div>
            <h1 class="page-title">${escapeHtml(title)}</h1>
            <p class="page-subtitle">This playlist has no cloud-synced tracks exposed via the Apple Music playlist endpoint.</p>
          </div>
        </div>
        <div class="settings-panel">
          <p style="color:var(--text-secondary);line-height:1.5;">
            Apple Music sometimes hides personal uploaded leaks from the playlist API, while keeping all of your uploaded songs in your <strong>Cloud &amp; Unreleased</strong> library.
          </p>
          <div>
            <button id="btn-go-unreleased" class="pill-btn primary">Open Cloud &amp; Unreleased Library</button>
          </div>
        </div>
      `;
      root.querySelector('#btn-go-unreleased').onclick = () => navigate('unreleased');
      return;
    }
    renderSongsView(root, title, tracks, `Apple Music Playlist • ${tracks.length} tracks`);
  };

  if (state.applePlaylistTracks.has(playlistId)) {
    showOrEmpty(state.applePlaylistTracks.get(playlistId));
    return;
  }

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">${escapeHtml(title)}</h1>
        <p class="page-subtitle">Loading tracks from Apple Music...</p>
      </div>
    </div>
  `;

  try {
    const tracks = await invoke('get_apple_playlist_tracks', { playlistId });
    state.applePlaylistTracks.set(playlistId, tracks);
    if (state.view === 'apple_playlist' && state.viewArg === playlistId) {
      showOrEmpty(tracks);
    }
  } catch (e) {
    toast(`Could not load playlist: ${e}`);
  }
}

async function renderSpotifyPlaylistView(root, playlistId) {
  const meta = (state.spotifyPlaylists || []).find((p) => p.id === playlistId);
  const title = meta?.title || 'Spotify Playlist';

  if (state.spotifyPlaylistTracks.has(playlistId)) {
    const tracks = state.spotifyPlaylistTracks.get(playlistId);
    renderSongsView(root, title, tracks, `Spotify Playlist • ${tracks.length} tracks`);
    return;
  }

  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">${escapeHtml(title)}</h1>
        <p class="page-subtitle">Loading tracks from Spotify...</p>
      </div>
    </div>
  `;

  try {
    const tracks = await invoke('get_spotify_playlist_tracks', { playlistId });
    state.spotifyPlaylistTracks.set(playlistId, tracks);
    if (state.view === 'spotify_playlist' && state.viewArg === playlistId) {
      renderSongsView(root, title, tracks, `Spotify Playlist • ${tracks.length} tracks`);
    }
  } catch (e) {
    toast(`Could not load Spotify playlist: ${e}`);
  }
}

function renderSettingsView(root) {
  const s = state.store.settings;
  const sess = state.store.session;
  const sp = state.store.spotifySession || {};
  const currentTheme = s.theme === 'modern' ? 'modern' : 'itunes';
  root.innerHTML = `
    <div class="page-header">
      <div>
        <h1 class="page-title">Settings &amp; Connected Accounts</h1>
        <p class="page-subtitle">Configure appearance, local audio folders, animated covers, Apple Music, and Spotify</p>
      </div>
    </div>
    <div class="settings-panel">
      <div class="color-themes-header">
        <div>
          <h3>Appearance &amp; Theme</h3>
          <p style="font-size:13px;color:var(--text-secondary);margin-top:2px;">Choose a window theme — Classic iTunes, Studio Graphite, or 12 classic player themes</p>
        </div>
      </div>
      <div class="form-group">
        <label>Themes</label>
        <div id="set-themes-grid" class="themes-grid"></div>
      </div>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;">
        <input id="set-dark-mode" type="checkbox" ${s.darkMode ? 'checked' : ''} />
        Enable Dark Mode
      </label>
    </div>
    <br/>
    <div class="settings-panel">
      <div class="color-themes-header">
        <div>
          <h3>Color Themes</h3>
          <p style="font-size:13px;color:var(--text-secondary);margin-top:2px;">Choose an accent and surface palette, or configure a custom theme</p>
        </div>
        <button id="set-reset-color-theme" type="button" class="pill-btn subtle tiny">Default (No Tint)</button>
      </div>
      <div id="set-color-themes-grid" class="color-themes-grid"></div>
      <div id="set-custom-gradient-bar" class="custom-gradient-bar ${s.colorTheme === 'custom' ? '' : 'hidden'}">
        <label>Start <input id="set-grad-c1" type="color" value="${escapeHtml(s.customColorTheme?.startColor || '#3a298a')}" /></label>
        <label>End <input id="set-grad-c2" type="color" value="${escapeHtml(s.customColorTheme?.endColor || '#ba6937')}" /></label>
        <label>Angle <input id="set-grad-angle" type="range" min="0" max="360" step="15" value="${Number(s.customColorTheme?.angle ?? 135)}" style="width:90px;" /></label>
        <button id="set-apply-custom-grad" type="button" class="pill-btn tiny primary">Apply Custom</button>
      </div>
    </div>
    <br/>
    <div class="settings-panel">
      <div style="display:flex;align-items:center;justify-content:space-between;gap:10px;flex-wrap:wrap;">
        <div>
          <h3>Custom Fonts</h3>
          <p style="font-size:13px;color:var(--text-secondary);margin-top:2px;">Import .ttf, .otf, .woff2, or .woff font files, or pick any installed system font</p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button id="set-import-font" class="pill-btn primary">+ Import Font File...</button>
          <button id="set-reset-fonts" class="pill-btn subtle">Reset Fonts</button>
        </div>
      </div>
      <div class="form-group two-col">
        <div>
          <label>App &amp; Interface Font</label>
          <select id="set-ui-font-select" class="settings-input"></select>
        </div>
        <div>
          <label>Lyrics Font</label>
          <select id="set-lyrics-font-select" class="settings-input"></select>
        </div>
      </div>
      <div class="inline-input-row">
        <input id="set-system-font-input" class="settings-input" type="text" placeholder="Or type any installed OS font name (e.g. SF Pro Display, Inter, Montserrat)" value="${s.activeUiFont && !String(s.activeUiFont).startsWith('custom:') ? escapeHtml(s.activeUiFont) : ''}" />
        <button id="set-apply-system-ui" type="button" class="pill-btn subtle">Apply to UI</button>
        <button id="set-apply-system-lyrics" type="button" class="pill-btn subtle">Apply to Lyrics</button>
      </div>
      <div id="settings-custom-fonts" class="custom-font-list"></div>
    </div>
    <br/>
    <div class="settings-panel">
      <h3>Local Music Folders</h3>
      <div id="settings-folders" style="display:flex;flex-direction:column;gap:8px;"></div>
      <div style="display:flex;gap:10px;flex-wrap:wrap;">
        <button id="set-add-folder" class="pill-btn subtle">+ Add Folder</button>
        <button id="set-rescan" class="pill-btn primary">Rescan Folders Now</button>
        <button id="set-sync-apple" class="pill-btn accent-outline">Sync Apple Music Library (artwork.sqlite)</button>
      </div>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;margin-top:8px;">
        <input id="set-sync-apple-cloud" type="checkbox" ${s.syncUploadsToAppleCloud !== false ? 'checked' : ''} />
        Auto-sync dropped/uploaded unreleased tracks to Apple Music Auto-Add folder (iCloud Music Library)
      </label>
    </div>
    <br/>
    <div class="settings-panel">
      <h3>Apple Music Web &amp; MusicKit User Token</h3>
      <p style="font-size:13px;color:var(--text-secondary);line-height:1.5;">
        Click <strong>Open Apple Music Web</strong> to sign in and play full Apple Music tracks inside a native window. You can also click <em>Copy Music User Token</em> in that window and paste it below to unlock your personal Apple Music playlists &amp; catalog token.
      </p>
      <div class="inline-input-row">
        <input id="set-token-input" class="settings-input" type="password" placeholder="Paste music-user-token..." value="${escapeHtml(sess.musicUserToken || '')}" />
        <input id="set-storefront" class="settings-input" style="max-width:90px" placeholder="us" value="${escapeHtml(sess.storefront || 'us')}" />
        <button id="set-save-auth" class="pill-btn primary">Save Auth</button>
      </div>
      <div>
        <button id="set-open-web" class="pill-btn subtle">Open Apple Music Web Window</button>
      </div>
    </div>
    <br/>
    <div class="settings-panel">
      <h3>Spotify Account (Official OAuth PKCE &amp; Web API)</h3>
      <p style="font-size:13px;color:var(--text-secondary);line-height:1.5;">
        Connect your Spotify account to browse playlists, Liked Songs, recently played tracks, and search Spotify.
        Playback uses the official Spotify Web Playback SDK (Spotify Premium) or official 30s previews.
        Add Redirect URI <code style="user-select:all;">http://127.0.0.1:43821/callback</code> in your Spotify Developer Dashboard app.
      </p>
      <div class="folder-chip">
        <span>${sp.hasSpotifyAuth ? `Connected as ${escapeHtml(sp.userName || 'Spotify User')} • ${escapeHtml((sp.country || 'US').toUpperCase())} • ${escapeHtml((sp.product || 'free').toUpperCase())}` : 'Not connected to Spotify'}</span>
      </div>
      <div class="inline-input-row">
        <input id="set-sp-client-id" class="settings-input" type="text" placeholder="Spotify App Client ID" value="${escapeHtml(sp.clientId || '')}" />
        <button id="set-sp-oauth-btn" type="button" class="pill-btn primary">Sign in with Spotify</button>
      </div>
      <div class="inline-input-row">
        <input id="set-sp-token-input" class="settings-input" type="password" placeholder="Or paste Spotify OAuth access token" value="${escapeHtml(sp.accessToken || '')}" />
        <button id="set-sp-token-btn" type="button" class="pill-btn subtle">Save Token</button>
        ${sp.hasSpotifyAuth ? '<button id="set-sp-logout-btn" type="button" class="pill-btn danger">Sign Out</button>' : ''}
      </div>
    </div>
    <br/>
    <div class="settings-panel">
      <h3>Animated Cover &amp; Playback Defaults</h3>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px;">
        <input id="set-auto-motion" type="checkbox" ${s.autoAppleMotion ? 'checked' : ''} />
        Auto-fetch official Apple Music HLS motion artwork when available
      </label>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px;">
        <input id="set-audio-reactive" type="checkbox" ${s.audioReactiveCovers ? 'checked' : ''} />
        Enable audio-reactive shaders on covers without custom video
      </label>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;">
        <input id="set-automix-enabled" type="checkbox" ${s.automixEnabled ? 'checked' : ''} />
        Enable AutoMix (smooth DJ crossfade transitions between tracks)
      </label>
      <div class="form-group" style="max-width:340px;">
        <label>AutoMix Crossfade Duration: <span id="set-automix-sec-val">${Number(s.automixSeconds || 6)}s</span></label>
        <input id="set-automix-seconds" type="range" min="3" max="12" step="1" value="${Number(s.automixSeconds || 6)}" class="apple-slider" />
      </div>
    </div>
    <br/>
    <div class="settings-panel">
      <h3>Discord Rich Presence ("Listening to ...")</h3>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;">
        <input id="set-discord-rpc" type="checkbox" ${s.discordRpcEnabled !== false ? 'checked' : ''} />
        Broadcast live track, album art, timestamp bar &amp; Apple Music buttons to Discord
      </label>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;">
        <input id="set-discord-unreleased" type="checkbox" ${s.discordShowUnreleased !== false ? 'checked' : ''} />
        Show unreleased, local &amp; iCloud uploaded songs in Discord Game Activity
      </label>
      <div class="form-group" style="margin-top:4px;">
        <label>Discord Status Text ("Listening to ...")</label>
        <select id="set-discord-display-mode" class="settings-input">
          <option value="app" ${(s.discordDisplayMode || 'app') === 'app' ? 'selected' : ''}>Listening to Apple Music</option>
          <option value="artist" ${s.discordDisplayMode === 'artist' ? 'selected' : ''}>Listening to &lt;Artist&gt;</option>
          <option value="album" ${s.discordDisplayMode === 'album' ? 'selected' : ''}>Listening to &lt;Album&gt;</option>
          <option value="song" ${s.discordDisplayMode === 'song' ? 'selected' : ''}>Listening to &lt;Song Title&gt;</option>
        </select>
      </div>
      <div class="inline-input-row">
        <input id="set-discord-client-id" class="settings-input" type="text" placeholder="Discord Application Client ID" value="${escapeHtml(s.discordClientId || '1066220978406953012')}" />
        <button id="set-save-discord" class="pill-btn subtle">Save Client ID</button>
      </div>
    </div>
    <br/>
    <div class="settings-panel">
      <h3>AI Lyrics &amp; Sync (Local OpenVINO Whisper)</h3>
      <label style="display:flex;align-items:center;gap:10px;font-size:14px;cursor:pointer;">
        <input id="set-ai-lyrics-auto" type="checkbox" ${s.aiLyricsAuto ? 'checked' : ''} />
        Auto-generate or align synced lyrics when LRCLIB has no timestamps
      </label>
      <div class="form-group two-col" style="margin-top:8px;">
        <div>
          <label>Compute Device</label>
          <select id="set-ai-lyrics-device" class="settings-input">
            <option value="auto" ${(s.aiLyricsDevice || 'auto') === 'auto' ? 'selected' : ''}>Auto (Intel UHD 630 iGPU → CPU fallback)</option>
            <option value="igpu" ${s.aiLyricsDevice === 'igpu' ? 'selected' : ''}>Intel(R) UHD Graphics 630 (GPU.0)</option>
            <option value="dgpu" ${s.aiLyricsDevice === 'dgpu' ? 'selected' : ''}>Radeon RX 580 (GPU.1)</option>
            <option value="cpu" ${s.aiLyricsDevice === 'cpu' ? 'selected' : ''}>CPU (i7-8700 OpenVINO FP16)</option>
          </select>
        </div>
        <div>
          <label>Whisper Model</label>
          <select id="set-ai-lyrics-model" class="settings-input">
            <option value="tiny" ${s.aiLyricsModel === 'tiny' ? 'selected' : ''}>Tiny (~100 MB, Ultra-Fast)</option>
            <option value="base" ${(s.aiLyricsModel || 'base') === 'base' ? 'selected' : ''}>Base (~150 MB, Recommended)</option>
            <option value="small" ${s.aiLyricsModel === 'small' ? 'selected' : ''}>Small (~480 MB, Higher Accuracy)</option>
          </select>
        </div>
      </div>
    </div>
  `;

  const fWrap = root.querySelector('#settings-folders');
  (s.musicFolders || []).forEach((folder) => {
    const chip = document.createElement('div');
    chip.className = 'folder-chip';
    chip.innerHTML = `<span>${escapeHtml(folder)}</span>`;
    fWrap.appendChild(chip);
  });

  root.querySelector('#set-add-folder').onclick = pickAndAddMusicFolder;
  root.querySelector('#set-rescan').onclick = async () => {
    toast('Scanning local audio folders...');
    state.store.tracks = await invoke('scan_local_library', { folders: null });
    refreshSidebarBadges();
    toast(`Library now has ${state.store.tracks.length} tracks`);
  };
  root.querySelector('#set-sync-apple').onclick = syncAppleLibraryAction;
  root.querySelector('#set-open-web').onclick = () => invoke('open_apple_music_web');
  root.querySelector('#set-save-auth').onclick = async () => {
    const tok = root.querySelector('#set-token-input').value.trim();
    if (!tok) {
      state.store.session = await invoke('logout_apple');
      updateAccountUI();
      await loadAppleAccountData();
      return toast('Signed out of Apple Music');
    }
    try {
      state.store.session = await invoke('login_with_token', { token: tok, userName: null });
      root.querySelector('#set-storefront').value = state.store.session.storefront;
      updateAccountUI();
      await loadAppleAccountData();
      toast(`Signed in! Storefront: ${state.store.session.storefront.toUpperCase()}`);
    } catch (e) {
      toast(`Auth verification failed: ${e}`);
    }
  };

  root.querySelector('#set-sp-oauth-btn').onclick = async () => {
    const cid = root.querySelector('#set-sp-client-id').value.trim();
    if (!cid) return toast('Enter your Spotify App Client ID first');
    try {
      toast('Opening Spotify sign-in window...');
      await invoke('start_spotify_oauth_login', { clientId: cid });
    } catch (e) {
      toast(`Spotify OAuth failed: ${e}`);
    }
  };
  root.querySelector('#set-sp-token-btn').onclick = async () => {
    const tok = root.querySelector('#set-sp-token-input').value.trim();
    const cid = root.querySelector('#set-sp-client-id').value.trim();
    if (!tok) return toast('Paste a Spotify OAuth access token');
    try {
      state.store.spotifySession = await invoke('login_spotify_with_token', {
        accessToken: tok,
        clientId: cid || null,
      });
      updateAccountUI();
      await loadSpotifyAccountData();
      renderCurrentView();
      toast(`Spotify connected as ${state.store.spotifySession.userName}`);
    } catch (e) {
      toast(`Spotify auth failed: ${e}`);
    }
  };
  root.querySelector('#set-sp-logout-btn')?.addEventListener('click', async () => {
    try {
      state.store.spotifySession = await invoke('logout_spotify');
      state.spotifyPlaylists = [];
      state.spotifySavedTracks = [];
      state.spotifyAlbums = [];
      state.spotifyRecent = [];
      updateAccountUI();
      refreshSidebarBadges();
      renderCurrentView();
      toast('Signed out of Spotify');
    } catch (e) {
      toast(`Spotify sign out failed: ${e}`);
    }
  });

  root.querySelector('#set-sync-apple-cloud').onchange = async (e) => {
    state.store.settings.syncUploadsToAppleCloud = e.target.checked;
    await invoke('update_settings', { settings: state.store.settings });
  };
  root.querySelector('#set-auto-motion').onchange = async (e) => {
    state.store.settings.autoAppleMotion = e.target.checked;
    await invoke('update_settings', { settings: state.store.settings });
  };
  root.querySelector('#set-audio-reactive').onchange = async (e) => {
    state.store.settings.audioReactiveCovers = e.target.checked;
    await invoke('update_settings', { settings: state.store.settings });
  };
  root.querySelector('#set-automix-enabled').onchange = async (e) => {
    await toggleAutomix(e.target.checked);
  };
  root.querySelector('#set-automix-seconds').oninput = (e) => {
    const val = Number(e.target.value) || 6;
    const lbl = root.querySelector('#set-automix-sec-val');
    if (lbl) lbl.textContent = `${val}s`;
  };
  root.querySelector('#set-automix-seconds').onchange = async (e) => {
    state.store.settings.automixSeconds = Math.max(3, Math.min(12, Number(e.target.value) || 6));
    syncAutomixButtonsUI();
    await invoke('update_settings', { settings: state.store.settings });
  };
  root.querySelector('#set-discord-rpc').onchange = async (e) => {
    state.store.settings.discordRpcEnabled = e.target.checked;
    await invoke('update_settings', { settings: state.store.settings });
    if (e.target.checked) syncDiscordPresence(true);
    else invoke('clear_discord_presence').catch(() => {});
  };
  root.querySelector('#set-discord-unreleased').onchange = async (e) => {
    state.store.settings.discordShowUnreleased = e.target.checked;
    await invoke('update_settings', { settings: state.store.settings });
    syncDiscordPresence(true);
    toast(e.target.checked ? 'Unreleased tracks enabled in Discord Activity' : 'Unreleased tracks hidden from Discord Activity');
  };
  root.querySelector('#set-discord-display-mode').onchange = async (e) => {
    state.store.settings.discordDisplayMode = e.target.value;
    await invoke('update_settings', { settings: state.store.settings });
    syncDiscordPresence(true);
    toast(`Discord status set to: ${e.target.options[e.target.selectedIndex].text}`);
  };
  root.querySelector('#set-save-discord').onclick = async () => {
    const cid = root.querySelector('#set-discord-client-id').value.trim();
    state.store.settings.discordClientId = cid || '1066220978406953012';
    await invoke('update_settings', { settings: state.store.settings });
    syncDiscordPresence(true);
    toast('Saved Discord Client ID & refreshed Rich Presence');
  };
  root.querySelector('#set-ai-lyrics-auto').onchange = async (e) => {
    state.store.settings.aiLyricsAuto = e.target.checked;
    await invoke('update_settings', { settings: state.store.settings });
  };
  root.querySelector('#set-ai-lyrics-device').onchange = async (e) => {
    state.store.settings.aiLyricsDevice = e.target.value;
    await invoke('update_settings', { settings: state.store.settings });
    toast(`AI Lyrics device set to ${e.target.options[e.target.selectedIndex].text}`);
  };
  root.querySelector('#set-ai-lyrics-model').onchange = async (e) => {
    state.store.settings.aiLyricsModel = e.target.value;
    await invoke('update_settings', { settings: state.store.settings });
    toast(`AI Lyrics model set to Whisper ${e.target.value}`);
  };
  root.querySelector('#set-dark-mode').onchange = async (e) => {
    await setDarkMode(e.target.checked);
  };

  const renderThemesGrid = () => {
    const tGrid = root.querySelector('#set-themes-grid');
    if (!tGrid) return;
    const curTheme = state.store.settings?.theme === 'modern' ? 'modern' : 'itunes';
    const activePreset = (state.store.settings?.wmpSkin || '').toLowerCase();
    tGrid.innerHTML = '';

    const baseThemes = [
      {
        id: 'itunes',
        name: 'Classic iTunes',
        sub: 'Brushed Metal • OG 4.1',
        thumb: 'icons/itunes4.png',
        chromeBg: 'linear-gradient(180deg, #e4e5e7 0%, #b3b5b9 100%)',
        canvasBg: '#ffffff',
        accent: '#2d73d6',
      },
      {
        id: 'modern',
        name: 'Studio Graphite',
        sub: 'Neutral charcoal • Cover accent',
        thumb: null,
        chromeBg: '#18181b',
        canvasBg: '#141415',
        accent: '#e5384b',
      },
    ];

    baseThemes.forEach((bt) => {
      const isActive = !activePreset && curTheme === bt.id;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `theme-preset-card${isActive ? ' active' : ''}`;
      card.setAttribute('data-theme-id', bt.id);
      card.setAttribute('data-theme-kind', 'base');
      const thumbHtml = bt.thumb
        ? `<img src="${escapeHtml(bt.thumb)}" alt="${escapeHtml(bt.name)}" />`
        : `<span class="theme-modern-orb" aria-hidden="true"></span>`;
      card.innerHTML = `
        <div class="theme-preset-thumb ${bt.id === 'modern' ? 'is-modern' : 'is-itunes'}">${thumbHtml}</div>
        <div class="theme-preset-name">${escapeHtml(bt.name)}</div>
        <div class="theme-preset-sub">${escapeHtml(bt.sub)}</div>
        <div class="theme-preset-swatches" aria-hidden="true">
          <span style="background:${escapeHtml(bt.chromeBg)}"></span>
          <span style="background:${escapeHtml(bt.canvasBg)}"></span>
          <span style="background:${escapeHtml(bt.accent)}"></span>
        </div>
      `;
      card.onclick = async () => {
        state.store.settings.wmpSkin = null;
        await setThemePreset(bt.id);
        renderThemesGrid();
        renderColorThemesGrid();
        toast(`Theme: ${bt.name}`);
      };
      tGrid.appendChild(card);
    });

    WMP_SKINS.forEach((sk) => {
      const isActive = activePreset === sk.id;
      const card = document.createElement('button');
      card.type = 'button';
      card.className = `theme-preset-card${isActive ? ' active' : ''}`;
      card.setAttribute('data-theme-id', sk.id);
      card.setAttribute('data-theme-kind', 'preset');
      card.innerHTML = `
        <div class="theme-preset-thumb"><img src="${escapeHtml(sk.thumb)}" alt="${escapeHtml(sk.name)}" /></div>
        <div class="theme-preset-name">${escapeHtml(sk.name)}</div>
        <div class="theme-preset-sub">${escapeHtml(sk.sub)}</div>
        <div class="theme-preset-swatches" aria-hidden="true">
          <span style="background:${escapeHtml(sk.chromeBg)}"></span>
          <span style="background:${escapeHtml(sk.canvasBg)}"></span>
          <span style="background:${escapeHtml(sk.accent)}"></span>
        </div>
      `;
      card.onclick = async () => {
        state.store.settings.wmpSkin = sk.id;
        state.store.settings.colorTheme = null;
        state.store.settings.darkMode = !!sk.dark;
        applyThemeState();
        await invoke('update_settings', { settings: state.store.settings });
        root.querySelector('#set-custom-gradient-bar')?.classList.add('hidden');
        renderThemesGrid();
        renderColorThemesGrid();
        toast(`Theme: ${sk.name}`);
      };
      tGrid.appendChild(card);
    });
  };

  // Color Themes Swatch Grid
  const renderColorThemesGrid = () => {
    const gridEl = root.querySelector('#set-color-themes-grid');
    if (!gridEl) return;
    const activeId = state.store.settings?.colorTheme || '';
    gridEl.innerHTML = '';

    // First tile: Custom Color Theme Palette
    const customBtn = document.createElement('button');
    customBtn.type = 'button';
    customBtn.className = `color-swatch-btn custom-palette-btn${activeId === 'custom' ? ' active' : ''}`;
    customBtn.title = 'Custom Gradient Theme';
    customBtn.innerHTML = `
      <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true"><path d="M12 2C6.49 2 2 6.49 2 12s4.49 10 10 10a2.5 2.5 0 0 0 2.5-2.5c0-.61-.23-1.21-.64-1.67-.08-.09-.13-.21-.13-.33 0-.28.22-.5.5-.5H16c3.31 0 6-2.69 6-6 0-4.96-4.49-9-10-9zM6.5 13a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm3-4a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm5 0a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3zm3 4a1.5 1.5 0 1 1 0-3 1.5 1.5 0 0 1 0 3z"/></svg>
    `;
    customBtn.onclick = () => {
      root.querySelector('#set-custom-gradient-bar')?.classList.toggle('hidden');
    };
    gridEl.appendChild(customBtn);

    DISCORD_COLOR_THEMES.forEach((th) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `color-swatch-btn${activeId === th.id ? ' active' : ''}`;
      btn.title = th.name;
      btn.style.background = `linear-gradient(${th.angle}deg, ${th.c1} 0%, ${th.c2} 100%)`;
      if (activeId === th.id) {
        btn.innerHTML = `<span class="color-swatch-check">✓</span>`;
      }
      btn.onclick = async () => {
        state.store.settings.wmpSkin = null;
        state.store.settings.colorTheme = th.id;
        state.store.settings.darkMode = !!th.dark;
        applyThemeState();
        await invoke('update_settings', { settings: state.store.settings });
        root.querySelector('#set-custom-gradient-bar')?.classList.add('hidden');
        renderColorThemesGrid();
        renderThemesGrid();
        toast(`Color theme: ${th.name}`);
      };
      gridEl.appendChild(btn);
    });
  };
  renderThemesGrid();
  renderColorThemesGrid();

  root.querySelector('#set-reset-color-theme').onclick = async () => {
    state.store.settings.colorTheme = null;
    applyThemeState();
    await invoke('update_settings', { settings: state.store.settings });
    root.querySelector('#set-custom-gradient-bar')?.classList.add('hidden');
    renderColorThemesGrid();
    toast('Restored default theme colors');
  };

  root.querySelector('#set-apply-custom-grad').onclick = async () => {
    const startColor = root.querySelector('#set-grad-c1')?.value || '#3a298a';
    const endColor = root.querySelector('#set-grad-c2')?.value || '#ba6937';
    const angle = Number(root.querySelector('#set-grad-angle')?.value) || 135;
    const avgLum = (rgbLuminance(parseHexRgb(startColor)) + rgbLuminance(parseHexRgb(endColor))) / 2;
    state.store.settings.wmpSkin = null;
    state.store.settings.customColorTheme = { startColor, endColor, angle };
    state.store.settings.colorTheme = 'custom';
    state.store.settings.darkMode = avgLum <= 0.58;
    applyThemeState();
    await invoke('update_settings', { settings: state.store.settings });
    renderThemesGrid();
    renderColorThemesGrid();
    toast('Applied custom gradient theme');
  };

  // Custom Fonts controls
  const renderFontsSection = () => {
    const curSettings = state.store.settings || {};
    const customFonts = Array.isArray(curSettings.customFonts) ? curSettings.customFonts : [];
    const uiSel = root.querySelector('#set-ui-font-select');
    const lyrSel = root.querySelector('#set-lyrics-font-select');
    const builtInPresets = [
      'SF Pro Display',
      'Helvetica Neue',
      'Lucida Grande',
      'Inter',
      'Segoe UI',
      'JetBrains Mono',
      'Georgia',
    ];

    const populateSelect = (sel, activeVal, defaultLabel) => {
      if (!sel) return;
      sel.innerHTML = '';
      const defOpt = document.createElement('option');
      defOpt.value = '';
      defOpt.textContent = defaultLabel;
      sel.appendChild(defOpt);

      if (customFonts.length) {
        const grpCustom = document.createElement('optgroup');
        grpCustom.label = 'Imported Custom Fonts';
        customFonts.forEach((f) => {
          const opt = document.createElement('option');
          opt.value = `custom:${f.id}`;
          opt.textContent = `${f.name} (.${f.format})`;
          grpCustom.appendChild(opt);
        });
        sel.appendChild(grpCustom);
      }

      const grpPreset = document.createElement('optgroup');
      grpPreset.label = 'System / Built-in Presets';
      builtInPresets.forEach((name) => {
        const opt = document.createElement('option');
        opt.value = name;
        opt.textContent = name;
        grpPreset.appendChild(opt);
      });
      if (activeVal && !activeVal.startsWith('custom:') && !builtInPresets.includes(activeVal)) {
        const customNameOpt = document.createElement('option');
        customNameOpt.value = activeVal;
        customNameOpt.textContent = `${activeVal} (Custom)`;
        grpPreset.appendChild(customNameOpt);
      }
      sel.appendChild(grpPreset);
      sel.value = activeVal || '';
    };

    populateSelect(uiSel, curSettings.activeUiFont || '', 'Theme Default (iTunes / Modern)');
    populateSelect(lyrSel, curSettings.activeLyricsFont || '', 'Theme Default (Helvetica Neue)');

    const listEl = root.querySelector('#settings-custom-fonts');
    if (listEl) {
      listEl.innerHTML = '';
      if (!customFonts.length) {
        const hint = document.createElement('div');
        hint.className = 'help-text';
        hint.textContent = 'No custom font files imported yet.';
        listEl.appendChild(hint);
      } else {
        customFonts.forEach((f) => {
          const refVal = `custom:${f.id}`;
          const isUi = curSettings.activeUiFont === refVal;
          const isLyr = curSettings.activeLyricsFont === refVal;
          const row = document.createElement('div');
          row.className = 'font-chip-row';
          row.innerHTML = `
            <div class="font-chip-meta">
              <div class="font-chip-name">${escapeHtml(f.name)} <span class="pill-tag" style="margin-left:6px;">.${escapeHtml(f.format.toUpperCase())}</span></div>
              <div class="font-chip-sample" style="font-family:'${escapeHtml(getCustomFontCssName(f.id))}', sans-serif;">The quick brown fox • 0123456789 • Now Playing</div>
            </div>
            <div class="font-chip-actions">
              <button type="button" class="pill-btn tiny ${isUi ? 'primary' : 'subtle'}" data-font-act="ui">${isUi ? '✓ UI Font' : 'Use for UI'}</button>
              <button type="button" class="pill-btn tiny ${isLyr ? 'primary' : 'subtle'}" data-font-act="lyrics">${isLyr ? '✓ Lyrics' : 'Use for Lyrics'}</button>
              <button type="button" class="pill-btn tiny subtle" data-font-act="delete">Remove</button>
            </div>
          `;
          row.querySelector('[data-font-act="ui"]').onclick = async () => {
            state.store.settings.activeUiFont = isUi ? null : refVal;
            applyThemeState();
            await invoke('update_settings', { settings: state.store.settings });
            renderFontsSection();
            toast(state.store.settings.activeUiFont ? `UI font set to ${f.name}` : 'Restored default UI font');
          };
          row.querySelector('[data-font-act="lyrics"]').onclick = async () => {
            state.store.settings.activeLyricsFont = isLyr ? null : refVal;
            applyThemeState();
            await invoke('update_settings', { settings: state.store.settings });
            renderFontsSection();
            toast(state.store.settings.activeLyricsFont ? `Lyrics font set to ${f.name}` : 'Restored default lyrics font');
          };
          row.querySelector('[data-font-act="delete"]').onclick = async () => {
            state.store.settings = await invoke('delete_custom_font', { fontId: f.id });
            applyThemeState();
            renderFontsSection();
            toast(`Removed font "${f.name}"`);
          };
          listEl.appendChild(row);
        });
      }
    }
  };

  renderFontsSection();

  root.querySelector('#set-ui-font-select').onchange = async (e) => {
    state.store.settings.activeUiFont = e.target.value || null;
    applyThemeState();
    await invoke('update_settings', { settings: state.store.settings });
    renderFontsSection();
  };
  root.querySelector('#set-lyrics-font-select').onchange = async (e) => {
    state.store.settings.activeLyricsFont = e.target.value || null;
    applyThemeState();
    await invoke('update_settings', { settings: state.store.settings });
    renderFontsSection();
  };
  root.querySelector('#set-apply-system-ui').onclick = async () => {
    const val = root.querySelector('#set-system-font-input').value.trim();
    state.store.settings.activeUiFont = val || null;
    applyThemeState();
    await invoke('update_settings', { settings: state.store.settings });
    renderFontsSection();
    toast(val ? `UI font set to "${val}"` : 'Restored default UI font');
  };
  root.querySelector('#set-apply-system-lyrics').onclick = async () => {
    const val = root.querySelector('#set-system-font-input').value.trim();
    state.store.settings.activeLyricsFont = val || null;
    applyThemeState();
    await invoke('update_settings', { settings: state.store.settings });
    renderFontsSection();
    toast(val ? `Lyrics font set to "${val}"` : 'Restored default lyrics font');
  };
  root.querySelector('#set-reset-fonts').onclick = async () => {
    state.store.settings.activeUiFont = null;
    state.store.settings.activeLyricsFont = null;
    const inp = root.querySelector('#set-system-font-input');
    if (inp) inp.value = '';
    applyThemeState();
    await invoke('update_settings', { settings: state.store.settings });
    renderFontsSection();
    toast('Reset UI and Lyrics fonts to Theme Default');
  };
  root.querySelector('#set-import-font').onclick = async () => {
    try {
      const picked = await window.__TAURI__.dialog.open({
        multiple: false,
        title: 'Import Custom Font File',
        filters: [{ name: 'Font Files', extensions: ['ttf', 'otf', 'woff2', 'woff'] }],
      });
      if (!picked || Array.isArray(picked)) return;
      const updated = await invoke('import_custom_font', {
        filePath: picked,
        displayName: null,
      });
      const newest = updated.customFonts?.[0];
      if (newest) {
        updated.activeUiFont = `custom:${newest.id}`;
        state.store.settings = await invoke('update_settings', { settings: updated });
      } else {
        state.store.settings = updated;
      }
      applyThemeState();
      renderFontsSection();
      toast(newest ? `Imported & applied font "${newest.name}"` : 'Font imported');
    } catch (e) {
      toast(`Could not import font: ${e}`);
    }
  };
}

// ============================================================================
// Animated Cover Modal
// ============================================================================
function openCoverModal(item, defaultScope = 'album', existingRule = null, triggerEl = null) {
  if (!item) return;
  const albumKey = item.albumKey || normalizeKey(item.artist, item.album || item.title);
  const trackKey = item.trackKey || normalizeKey(item.artist, item.title);
  const initialRule =
    existingRule ||
    state.store.coverRules[`${defaultScope}:${defaultScope === 'track' ? trackKey : albumKey}`] ||
    window.motionCovers.resolveRule(item, state.store);

  state.modalState = {
    item,
    albumKey,
    trackKey,
    scope: existingRule?.scope || defaultScope,
    mode: initialRule?.mode || 'shader',
    pickedFilePath: null,
    existingFilePath: initialRule?.filePath || null,
    existingMediaKind: initialRule?.mediaKind || null,
    tenorUrl: '',
    tenorMediaKind: 'video',
    tenorResults: [],
    tenorSearchedQuery: '',
    hlsUrl: initialRule?.hlsUrl || '',
    hlsTallUrl: initialRule?.hlsTallUrl || '',
    shaderPreset: initialRule?.shaderPreset || 'liquid_pulse',
    shaderIntensity: initialRule?.shaderIntensity ?? 1.0,
    glowPrimary: initialRule?.glowPrimary || '#fa243c',
    glowSecondary: initialRule?.glowSecondary || '#7c3aed',
  };

  document.getElementById('cm-heading').textContent = `Animated Cover — ${item.album || item.title}`;
  document.getElementById('cm-sub').textContent = `${item.artist || ''} • Assign video, Tenor GIF, HLS, or shader`;
  document.getElementById('cm-hls-url').value = state.modalState.hlsUrl;
  const tenorDefaultQ = `${item.album || item.title || ''} ${item.artist || ''}`.trim();
  const tenorInput = document.getElementById('cm-tenor-query');
  if (tenorInput) tenorInput.value = tenorDefaultQ;
  const tenorGrid = document.getElementById('cm-tenor-grid');
  if (tenorGrid) tenorGrid.innerHTML = '';
  const tenorStatus = document.getElementById('cm-tenor-status');
  if (tenorStatus) tenorStatus.textContent = 'Pick a Tenor GIF below to preview it on this cover, then Save.';
  document.getElementById('cm-intensity').value = state.modalState.shaderIntensity;
  document.getElementById('cm-intensity-val').textContent = `${state.modalState.shaderIntensity.toFixed(1)}x`;
  document.getElementById('cm-glow1').value = state.modalState.glowPrimary;
  document.getElementById('cm-glow2').value = state.modalState.glowSecondary;
  document.getElementById('cm-file-label').textContent = state.modalState.existingFilePath
    ? `Current file: ${state.modalState.existingFilePath}`
    : 'No local file selected yet';

  const hasSavedRule = !!(
    state.store.coverRules[`album:${albumKey}`] || state.store.coverRules[`track:${trackKey}`]
  );
  document.getElementById('cm-remove-rule').style.display = hasSavedRule ? 'inline-block' : 'none';

  syncModalControlsUI();
  renderModalPreview();
  coverModalCtrl.open(triggerEl);
}

function syncModalControlsUI() {
  const m = state.modalState;
  if (!m) return;
  document.querySelectorAll('#cm-scope-seg button').forEach((b) => b.classList.toggle('active', b.dataset.scope === m.scope));
  document.querySelectorAll('#cm-mode-seg button').forEach((b) => b.classList.toggle('active', b.dataset.mode === m.mode));
  document.querySelectorAll('#cm-shader-grid button').forEach((b) => b.classList.toggle('active', b.dataset.shader === m.shaderPreset));

  document.getElementById('cm-panel-video').classList.toggle('hidden', m.mode !== 'video');
  document.getElementById('cm-panel-tenor').classList.toggle('hidden', m.mode !== 'tenor');
  document.getElementById('cm-panel-hls').classList.toggle('hidden', m.mode !== 'hls');
  document.getElementById('cm-panel-shader').classList.toggle('hidden', m.mode !== 'shader');
  document.getElementById('cm-active-mode-pill').textContent = m.mode.toUpperCase();
}

function renderModalPreview() {
  const m = state.modalState;
  if (!m) return;
  const previewRule = {
    mode: m.mode === 'tenor' ? 'video' : m.mode,
    filePath: m.mode === 'tenor' ? (m.tenorUrl || null) : (m.pickedFilePath || m.existingFilePath),
    mediaKind: m.mode === 'tenor'
      ? (m.tenorMediaKind || 'video')
      : (m.pickedFilePath
          ? (/\.(gif|webp|apng|png|jpe?g)$/i.test(m.pickedFilePath) ? 'image' : 'video')
          : m.existingMediaKind),
    hlsUrl: m.hlsUrl,
    hlsTallUrl: m.hlsTallUrl,
    shaderPreset: m.shaderPreset,
    shaderIntensity: m.shaderIntensity,
    glowPrimary: m.glowPrimary,
    glowSecondary: m.glowSecondary,
  };
  window.motionCovers.renderCover(document.getElementById('cm-preview-slot'), m.item, state.store, {
    forcedRule: previewRule,
    showBadge: true,
    enableShader: true,
  });
}

function closeCoverModal() {
  coverModalCtrl.close();
  state.modalState = null;
}

// ============================================================================
// Native Actions (Folders, Apple Library, Dialogs)
// ============================================================================
async function pickAndAddMusicFolder() {
  try {
    const selected = await window.__TAURI__.dialog.open({
      directory: true,
      multiple: false,
      title: 'Select Local Music Folder',
    });
    if (!selected) return;
    toast(`Scanning ${selected}...`);
    state.store = await invoke('add_music_folder', { folder: selected });
    refreshSidebarBadges();
    renderCurrentView();
    toast(`Library updated (${state.store.tracks.length} tracks)`);
  } catch (e) {
    toast(`Folder scan error: ${e}`);
  }
}

async function syncAppleLibraryAction() {
  try {
    toast('Syncing Apple Music Library (artwork.sqlite)...');
    const tracks = await invoke('import_apple_library');
    state.store.tracks = tracks;
    refreshSidebarBadges();
    renderCurrentView();
    toast(`Synced ${tracks.length} tracks with local & Apple Music artwork`);
  } catch (e) {
    toast(`Apple Library sync note: ${e}`);
  }
}

// ============================================================================
// Event Listeners
// ============================================================================
document.querySelectorAll('.nav-item[data-view]').forEach((btn) => {
  btn.onclick = () => navigate(btn.dataset.view);
});

document.getElementById('btn-nav-back').onclick = () => {
  if (!state.history.length) return;
  const prev = state.history.pop();
  navigate(prev.view, prev.arg, false);
};

document.getElementById('win-min').onclick = () => invoke('window_minimize');
document.getElementById('win-max').onclick = () => invoke('window_toggle_maximize');
document.getElementById('win-close').onclick = () => invoke('window_close');
document.getElementById('btn-open-apple-web').onclick = () => invoke('open_apple_music_web');

let lastMiniSyncAt = 0;
let lastMiniCoverKey = '';
let lastMiniLyricsSig = '';
let lastMiniQueueSig = '';

function buildMiniSyncSnapshot() {
  const t = state.currentTrack || null;
  const art = t ? window.motionCovers.getStaticArt(t) : '';
  const upcoming = state.queueIndex >= 0 ? state.queue.slice(state.queueIndex + 1, state.queueIndex + 26) : [];
  return {
    track: t,
    artUrl: art,
    isPlaying: !!state.isPlaying,
    curSec: Number(state.lastKnownCur || 0),
    durSec: Number(state.lastKnownDur || getActiveDuration() || t?.duration || 0),
    volume: Number(currentVolume),
    shuffle: !!state.shuffle,
    repeat: !!state.repeat,
    miniAutoplay: !!state.miniAutoplay,
    isFavorite: !!(t && (state.store.favorites || []).includes(t.id)),
    upcoming,
    playHistory: (state.playHistory || []).slice(0, 30),
    tracksPool: (state.store?.tracks || []).slice(0, 40),
    lyrics: state.lyrics || [],
    plainLyrics: state.plainLyrics || '',
    settings: state.store?.settings || {},
    coverRules: state.store?.coverRules || {},
  };
}

function broadcastMiniSync(force = false) {
  if (IS_MINI_WINDOW || !state.miniPlayer) return;
  const now = performance.now();
  if (!force && now - lastMiniSyncAt < 280) return;
  lastMiniSyncAt = now;
  invoke('sync_mini_state', { payload: buildMiniSyncSnapshot() }).catch(() => {});
}

function sendMiniCommand(type, data = {}) {
  return invoke('dispatch_mini_command', { payload: { type, ...data } }).catch(() => {});
}

function applyMiniSyncSnapshot(snap) {
  if (!snap || !IS_MINI_WINDOW) return;
  if (snap.settings) {
    state.store.settings = snap.settings;
    state.store.coverRules = snap.coverRules || {};
    applyThemeState();
  }
  state.currentTrack = snap.track || null;
  state.isPlaying = !!snap.isPlaying;
  state.shuffle = !!snap.shuffle;
  state.repeat = !!snap.repeat;
  state.miniAutoplay = snap.miniAutoplay !== false;
  state.lyrics = Array.isArray(snap.lyrics) ? snap.lyrics : [];
  state.plainLyrics = snap.plainLyrics || '';
  state._miniSyncedUpcoming = Array.isArray(snap.upcoming) ? snap.upcoming : [];
  state._miniSyncedHistory = Array.isArray(snap.playHistory) ? snap.playHistory : [];
  state._miniSyncedPool = Array.isArray(snap.tracksPool) ? snap.tracksPool : [];
  state.lastKnownCur = Number(snap.curSec || 0);
  state.lastKnownDur = Number(snap.durSec || 0);
  if (typeof snap.volume === 'number') {
    currentVolume = snap.volume;
    if (ampVolScrubber && !document.getElementById('amp-vol-scrubber')?.classList.contains('is-scrubbing')) {
      ampVolScrubber.setRatio(currentVolume);
    }
  }

  document.body.classList.toggle('is-idle', !state.currentTrack);
  syncMiniPlayerMeta(state.currentTrack, snap.artUrl || '');
  updatePlayButtons();
  updatePlaybackProgressUI(state.lastKnownCur, state.lastKnownDur);
  if (state.miniTab === 'queue') renderMiniPlayerQueue();
  if (state.miniTab === 'lyrics') {
    renderMiniPlayerLyrics();
    syncLyricsHighlight(state.lastKnownCur);
  }
}

async function initMiniPlayerWindowClient() {
  syncMiniPlayerMeta(state.currentTrack, '');
  try {
    const snap = await invoke('get_mini_sync_snapshot');
    if (snap) applyMiniSyncSnapshot(snap);
  } catch (_) {}
  if (window.__TAURI__?.event?.listen) {
    window.__TAURI__.event.listen('mini-state-sync', (ev) => {
      applyMiniSyncSnapshot(ev?.payload);
    });
  }
  sendMiniCommand('request_sync');
}

function setupMainMiniCommandListener() {
  if (!window.__TAURI__?.event?.listen) return;
  window.__TAURI__.event.listen('mini-window-state', (ev) => {
    const isOpen = !!ev?.payload?.open;
    state.miniPlayer = isOpen;
    document.getElementById('btn-mini-player')?.classList.toggle('active', isOpen);
    document.getElementById('it-btn-mini')?.classList.toggle('active', isOpen);
    if (isOpen) broadcastMiniSync(true);
  });
  window.__TAURI__.event.listen('mini-command', (ev) => {
    const cmd = ev?.payload || {};
    switch (cmd.type) {
      case 'request_sync':
        state.miniPlayer = true;
        document.getElementById('btn-mini-player')?.classList.toggle('active', true);
        document.getElementById('it-btn-mini')?.classList.toggle('active', true);
        broadcastMiniSync(true);
        break;
      case 'play_pause':
        togglePlayPause();
        break;
      case 'prev':
        playPrev();
        break;
      case 'next':
        playNext();
        break;
      case 'seek':
        if (typeof cmd.sec === 'number') {
          const dur = getActiveDuration();
          if (dur > 0) handleSeekCommit(Math.max(0, Math.min(1, cmd.sec / dur)));
        }
        break;
      case 'volume':
        if (typeof cmd.ratio === 'number') applyVolumeChange(Math.max(0, Math.min(1, cmd.ratio)), 'amp');
        break;
      case 'fav':
        if (state.currentTrack) toggleFavorite(state.currentTrack.id);
        break;
      case 'shuffle':
        toggleShuffleState();
        broadcastMiniSync(true);
        break;
      case 'repeat':
        toggleRepeatState();
        broadcastMiniSync(true);
        break;
      case 'automix':
        toggleAutomix().then(() => broadcastMiniSync(true));
        break;
      case 'clear_queue':
        if (state.queueIndex >= 0 && state.queue.length > state.queueIndex + 1) {
          state.queue = state.queue.slice(0, state.queueIndex + 1);
        }
        broadcastMiniSync(true);
        toast('Cleared Playing Next queue');
        break;
      case 'toggle_autoplay':
        state.miniAutoplay = !state.miniAutoplay;
        broadcastMiniSync(true);
        break;
      case 'play_queue_id': {
        const target =
          (state.queue || []).find((x) => x?.id === cmd.id) ||
          (state.playHistory || []).find((x) => x?.id === cmd.id) ||
          (state.store?.tracks || []).find((x) => x?.id === cmd.id);
        if (target) playTrack(target, state.queue.length ? state.queue : [target]);
        break;
      }
      case 'ai_lyrics':
        if (state.currentTrack) triggerAiLyricsGeneration(state.currentTrack, state.plainLyrics || '', false);
        break;
    }
  });
}

function syncMiniPlayerMeta(track, artUrl) {
  const amp = document.getElementById('apple-mini-player');
  if (!amp) return;
  const titleEl = document.getElementById('amp-title');
  const subEl = document.getElementById('amp-sub');
  const expEl = document.getElementById('amp-explicit');
  const bgEl = document.getElementById('amp-bg-img');
  const covEl = document.getElementById('amp-cover-slot');

  if (titleEl) titleEl.textContent = track ? track.title : 'Nothing Playing';
  if (subEl) subEl.textContent = track ? `${track.artist}${track.album ? ` — ${track.album}` : ''}` : 'Select a track';
  if (expEl) {
    const isExp = !!(track?.explicit || track?.contentRating === 'explicit');
    expEl.classList.toggle('hidden', !isExp);
  }
  if (bgEl) {
    if (artUrl) {
      if (bgEl.getAttribute('src') !== artUrl) bgEl.src = artUrl;
      bgEl.classList.add('has-art');
    } else {
      bgEl.removeAttribute('src');
      bgEl.classList.remove('has-art');
    }
  }
  const coverKey = `${track?.id || ''}|${artUrl || ''}|${JSON.stringify(state.store?.settings?.audioReactiveCovers)}`;
  if (covEl && IS_MINI_WINDOW && coverKey !== lastMiniCoverKey) {
    lastMiniCoverKey = coverKey;
    window.motionCovers.renderCover(covEl, track, state.store, {
      showBadge: false,
      enableShader: true,
    });
  }
}

function buildMiniQueueRow(track, onClick) {
  const row = document.createElement('div');
  row.className = 'amp-q-row';
  const thumb = window.motionCovers?.getStaticArt?.(track) || 'icons/itunes4.png';
  const isExp = !!(track?.explicit || track?.contentRating === 'explicit');
  const dur = track?.duration ? fmtTime(track.duration) : '';
  row.innerHTML = `
    <img class="amp-q-thumb" src="${escapeHtml(thumb)}" alt="" loading="lazy" />
    <div class="amp-q-info">
      <div class="amp-q-title-row">
        <span class="amp-q-title">${escapeHtml(track?.title || 'Unknown')}</span>
        ${isExp ? '<span class="amp-explicit">E</span>' : ''}
      </div>
      <div class="amp-q-sub">${escapeHtml(track?.artist || '')}${track?.album ? ` — ${escapeHtml(track.album)}` : ''}</div>
    </div>
    <span class="amp-q-dur">${escapeHtml(dur)}</span>
  `;
  row.onclick = onClick;
  return row;
}

function renderMiniPlayerQueue() {
  const nextListEl = document.getElementById('amp-queue-list');
  const autoListEl = document.getElementById('amp-autoplay-list');
  const histListEl = document.getElementById('amp-history-list');
  const nextWrap = document.getElementById('amp-q-next-wrap');
  const histWrap = document.getElementById('amp-q-hist-wrap');
  const segNext = document.getElementById('amp-seg-next');
  const segHist = document.getElementById('amp-seg-hist');
  if (!nextListEl || !histListEl) return;

  const isNext = state.miniQueueSub !== 'history';
  nextWrap?.classList.toggle('hidden', !isNext);
  histWrap?.classList.toggle('hidden', isNext);
  segNext?.classList.toggle('active', isNext);
  segHist?.classList.toggle('active', !isNext);

  const amBtn = document.getElementById('amp-q-automix');
  if (amBtn) amBtn.classList.toggle('active', !!state.store?.settings?.automixEnabled);
  const apBtn = document.getElementById('amp-autoplay-toggle');
  if (apBtn) apBtn.classList.toggle('active', !!state.miniAutoplay);

  const upcoming = IS_MINI_WINDOW
    ? (state._miniSyncedUpcoming || [])
    : (state.queueIndex >= 0 ? state.queue.slice(state.queueIndex + 1, state.queueIndex + 26) : []);
  const hist = IS_MINI_WINDOW ? (state._miniSyncedHistory || []) : (state.playHistory || []);
  const pool = IS_MINI_WINDOW ? (state._miniSyncedPool || []) : (state.store?.tracks || []);
  const qSig = `${state.miniQueueSub}|${state.miniAutoplay}|${state.currentTrack?.id || ''}|${upcoming.map((x) => x?.id).join(',')}|${hist.map((x) => x?.id).join(',')}`;
  if (qSig === lastMiniQueueSig) return;
  lastMiniQueueSig = qSig;

  if (isNext) {
    nextListEl.innerHTML = '';
    if (upcoming.length === 0) {
      nextListEl.innerHTML = '<div class="amp-q-empty">No upcoming tracks in queue</div>';
    } else {
      upcoming.forEach((tr) => {
        nextListEl.appendChild(buildMiniQueueRow(tr, () => {
          if (IS_MINI_WINDOW) sendMiniCommand('play_queue_id', { id: tr.id });
          else playTrack(tr, state.queue);
        }));
      });
    }

    if (autoListEl) {
      autoListEl.innerHTML = '';
      if (state.miniAutoplay) {
        const queuedIds = new Set(upcoming.map((t) => t?.id).filter(Boolean));
        if (state.currentTrack?.id) queuedIds.add(state.currentTrack.id);
        const avail = pool.filter((t) => t && t.id && !queuedIds.has(t.id));
        const curArtist = (state.currentTrack?.artist || '').toLowerCase();
        const picks = [
          ...avail.filter((t) => curArtist && (t.artist || '').toLowerCase().includes(curArtist)),
          ...avail.filter((t) => !curArtist || !(t.artist || '').toLowerCase().includes(curArtist)),
        ].slice(0, 8);
        picks.forEach((tr) => {
          autoListEl.appendChild(buildMiniQueueRow(tr, () => {
            if (IS_MINI_WINDOW) sendMiniCommand('play_queue_id', { id: tr.id });
            else playTrack(tr, [tr, ...picks.filter((x) => x.id !== tr.id)]);
          }));
        });
      }
    }
  } else {
    histListEl.innerHTML = '';
    if (hist.length === 0) {
      histListEl.innerHTML = '<div class="amp-q-empty">No playback history yet</div>';
    } else {
      hist.slice(0, 30).forEach((tr) => {
        histListEl.appendChild(buildMiniQueueRow(tr, () => {
          if (IS_MINI_WINDOW) sendMiniCommand('play_queue_id', { id: tr.id });
          else playTrack(tr, [tr, ...hist.filter((x) => x.id !== tr.id)]);
        }));
      });
    }
  }
}

function renderMiniPlayerLyrics() {
  const wrap = document.getElementById('amp-lyrics-scroll');
  if (!wrap) return;
  const sig = `${state.currentTrack?.id || ''}|${state.lyrics?.length || 0}|${state.plainLyrics?.length || 0}`;
  if (sig === lastMiniLyricsSig) return;
  lastMiniLyricsSig = sig;
  wrap.innerHTML = '';

  if (state.lyrics && state.lyrics.length > 0) {
    state.lyrics.forEach((line, idx) => {
      const el = document.createElement('div');
      el.className = 'amp-lyric-line';
      el.dataset.idx = idx;
      el.textContent = line.text;
      el.onclick = () => {
        if (IS_MINI_WINDOW) {
          sendMiniCommand('seek', { sec: line.time });
        } else if (state.usingMusicKit) {
          invoke('apple_web_control', { action: 'seek', value: line.time }).catch(() => {});
        } else if (audioEl.duration) {
          audioEl.currentTime = line.time;
        }
      };
      wrap.appendChild(el);
    });
    const curSec = IS_MINI_WINDOW
      ? (state.lastKnownCur || 0)
      : (state.usingMusicKit ? (state.appleWebStartedSec || 0) : (audioEl.currentTime || 0));
    syncLyricsHighlight(curSec);
    return;
  }

  if (state.plainLyrics) {
    state.plainLyrics.split(/\r?\n/).filter(Boolean).forEach((lineText) => {
      const el = document.createElement('div');
      el.className = 'amp-lyric-line is-plain';
      el.textContent = lineText;
      wrap.appendChild(el);
    });
    return;
  }

  wrap.innerHTML = `
    <div class="amp-lyrics-empty">
      <div>No synced lyrics loaded for this track.</div>
      <button id="amp-ai-lyrics-btn" class="pill-btn primary">Sync Lyrics</button>
    </div>
  `;
  const btn = document.getElementById('amp-ai-lyrics-btn');
  if (btn && state.currentTrack) {
    btn.onclick = () => {
      if (IS_MINI_WINDOW) sendMiniCommand('ai_lyrics');
      else triggerAiLyricsGeneration(state.currentTrack, state.plainLyrics || '', false);
    };
  }
}

function syncMiniPlayerDrawer() {
  const drawer = document.getElementById('amp-drawer');
  const qPane = document.getElementById('amp-pane-queue');
  const lPane = document.getElementById('amp-pane-lyrics');
  const btnQ = document.getElementById('amp-btn-queue');
  const btnL = document.getElementById('amp-btn-lyrics');
  const amp = document.getElementById('apple-mini-player');
  const expanded = !!(state.miniPlayer && state.miniTab);

  if (amp) {
    amp.setAttribute('aria-hidden', state.miniPlayer ? 'false' : 'true');
  }
  if (drawer) drawer.classList.toggle('hidden', !expanded);
  if (qPane) qPane.classList.toggle('hidden', state.miniTab !== 'queue');
  if (lPane) lPane.classList.toggle('hidden', state.miniTab !== 'lyrics');
  if (btnQ) btnQ.classList.toggle('active', state.miniTab === 'queue');
  if (btnL) btnL.classList.toggle('active', state.miniTab === 'lyrics');

  if (state.miniTab === 'queue') renderMiniPlayerQueue();
  if (state.miniTab === 'lyrics') renderMiniPlayerLyrics();

  if (IS_MINI_WINDOW) {
    invoke('set_mini_player_size', { expanded }).catch(() => {});
  }
}

function toggleMiniDrawerTab(tab) {
  state.miniTab = state.miniTab === tab ? null : tab;
  document.getElementById('amp-vol-popover')?.classList.add('hidden');
  document.getElementById('amp-more-menu')?.classList.add('hidden');
  syncMiniPlayerDrawer();
}

async function toggleMiniPlayer(forceState = null) {
  if (IS_MINI_WINDOW) {
    return invoke('set_mini_player_mode', { enabled: false });
  }
  const next = typeof forceState === 'boolean' ? forceState : !state.miniPlayer;
  if (next) {
    await invoke('sync_mini_state', { payload: buildMiniSyncSnapshot() }).catch(() => {});
  }
  try {
    const applied = await invoke('set_mini_player_mode', { enabled: next, expanded: false });
    state.miniPlayer = !!applied;
  } catch (e) {
    state.miniPlayer = next;
  }
  const topBtn = document.getElementById('btn-mini-player');
  const stBtn = document.getElementById('it-btn-mini');
  if (topBtn) {
    topBtn.classList.toggle('active', state.miniPlayer);
    topBtn.title = state.miniPlayer ? 'Close Floating Mini Player (Ctrl+M)' : 'Open Floating Mini Player (Ctrl+M)';
  }
  if (stBtn) stBtn.classList.toggle('active', state.miniPlayer);
  if (state.miniPlayer) {
    setTimeout(() => broadcastMiniSync(true), 220);
  }
}

async function handleDroppedPaths(paths) {
  if (!Array.isArray(paths) || paths.length === 0) return;
  toast(`Importing ${paths.length} item(s) to Unreleased Library...`);
  try {
    const report = await invoke('import_dropped_files', { paths });
    const imported = Array.isArray(report) ? report : (report?.tracks || []);
    if (!imported || imported.length === 0) {
      toast('No supported audio files found (MP3, M4A, FLAC, WAV, OGG, AAC, OPUS, AIFF)');
      return;
    }
    const boot = await invoke('get_bootstrap_state');
    if (boot?.tracks) state.store.tracks = boot.tracks;
    refreshSidebarBadges();
    if (state.view !== 'unreleased' && state.view !== 'songs' && state.view !== 'recents') {
      navigate('unreleased');
    } else {
      renderCurrentView();
    }
    const syncedCount = report?.syncedToAppleCloud || 0;
    if (syncedCount > 0) {
      toast(`Uploaded ${imported.length} unreleased track(s) & synced ${syncedCount} to Apple Music Cloud`);
    } else {
      toast(`Uploaded ${imported.length} unreleased track(s)`);
    }
    if (!state.currentTrack && imported.length > 0) {
      playTrack(imported[0], imported);
    }
  } catch (e) {
    toast(`Upload failed: ${e}`);
  }
}

function setupDragDropUploads() {
  const dropEl = document.getElementById('drop-upload-overlay');
  const showDrop = (vis) => {
    if (!dropEl) return;
    dropEl.classList.toggle('hidden', !vis);
    dropEl.setAttribute('aria-hidden', vis ? 'false' : 'true');
  };

  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => e.preventDefault());

  if (window.__TAURI__?.event?.listen) {
    window.__TAURI__.event.listen('am-drag-enter', () => showDrop(true));
    window.__TAURI__.event.listen('am-drag-leave', () => showDrop(false));
    window.__TAURI__.event.listen('am-file-drop', (ev) => {
      showDrop(false);
      handleDroppedPaths(ev?.payload || []);
    });
  }
}

document.getElementById('btn-add-folder').onclick = pickAndAddMusicFolder;
document.getElementById('btn-sync-apple').onclick = syncAppleLibraryAction;

document.getElementById('btn-new-playlist').onclick = async () => {
  const title = prompt('New playlist name:');
  if (!title || !title.trim()) return;
  const pl = await invoke('create_playlist', { title: title.trim(), trackIds: [] });
  state.store.playlists.push(pl);
  refreshSidebarBadges();
  toast(`Created playlist "${pl.title}"`);
};

// Unified Catalog Search (Apple Music + Spotify when signed in)
async function performCatalogSearch(query) {
  const [amRes, spRes] = await Promise.all([
    invoke('search_catalog', { query }).catch(() => null),
    state.store.spotifySession?.hasSpotifyAuth
      ? invoke('search_spotify_catalog', { query }).catch(() => null)
      : Promise.resolve(null),
  ]);
  const base = amRes || { songs: [], albums: [], artists: [], playlists: [] };
  if (spRes) {
    return {
      songs: [...(base.songs || []), ...(spRes.songs || [])],
      albums: [...(base.albums || []), ...(spRes.albums || [])],
      artists: [...(base.artists || []), ...(spRes.artists || [])],
      playlists: [...(base.playlists || []), ...(spRes.playlists || [])],
    };
  }
  return base;
}

// Search with debounce
let searchTimer = null;
const searchInput = document.getElementById('global-search-input');
searchInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  const q = searchInput.value.trim();
  searchTimer = setTimeout(async () => {
    state.searchQuery = q;
    if (!q) {
      state.searchResults = null;
      if (state.view === 'search') renderCurrentView();
      return;
    }
    navigate('search');
    try {
      state.searchResults = await performCatalogSearch(q);
      renderCurrentView();
    } catch (e) {
      console.warn('Search error:', e);
    }
  }, 320);
});

window.addEventListener('keydown', (e) => {
  const inField = ['INPUT', 'TEXTAREA'].includes(document.activeElement.tagName);
  if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    if (isWindowVisualizerOpen) setWindowVisualizer(false);
    searchInput.focus();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 't') {
    e.preventDefault();
    if (isSheetOpen) {
      setFullscreenTab(currentFsTab === 'visualizer' ? 'split' : 'visualizer');
    } else {
      setWindowVisualizer(!isWindowVisualizerOpen);
    }
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'm') {
    e.preventDefault();
    toggleMiniPlayer();
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'i' && !inField) {
    e.preventDefault();
    const t = state.selectedTrack || state.currentTrack;
    if (t) openTrackInfoModal(t);
  } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'c' && !inField) {
    const t = state.selectedTrack || state.currentTrack;
    if (t && !window.getSelection()?.toString()) {
      navigator.clipboard?.writeText(`${t.artist} - ${t.title}`).catch(() => {});
      toast('Copied song info');
    }
  } else if (!inField && (isWindowVisualizerOpen || (isSheetOpen && currentFsTab === 'visualizer'))) {
    const k = e.key.toLowerCase();
    if (k === 'm') { window.itunesVisualizer?.nextMode(true); return; }
    if (k === 'c') { window.itunesVisualizer?.nextPalette(true); return; }
    if (k === 'i') { window.itunesVisualizer?.showTrackInfo(6000); return; }
    if (k === 'f') {
      e.preventDefault();
      if (isSheetOpen) closeFullscreenSheet();
      else openFullscreenSheet(null, 'visualizer');
      return;
    }
  }
  if (e.code === 'Space' && !inField) {
    e.preventDefault();
    togglePlayPause();
  } else if (e.key === 'Escape') {
    if (confirmModalCtrl.isOpen()) return settleConfirmModal(false);
    closeSongContextMenu();
    closeCoverModal();
    closeLoginModal();
    infoModalCtrl.close();
    closeShareModal();
    if (isSheetOpen) closeFullscreenSheet();
    else if (isWindowVisualizerOpen) setWindowVisualizer(false);
  }
});

// Transport controls
document.getElementById('btn-play-pause').onclick = togglePlayPause;
document.getElementById('fs-play').onclick = togglePlayPause;
document.getElementById('btn-next').onclick = playNext;
document.getElementById('fs-next').onclick = playNext;
document.getElementById('btn-prev').onclick = playPrev;
document.getElementById('fs-prev').onclick = playPrev;

function toggleShuffleState() {
  state.shuffle = !state.shuffle;
  document.getElementById('btn-shuffle')?.classList.toggle('active', state.shuffle);
  document.getElementById('it-btn-shuffle')?.classList.toggle('active', state.shuffle);
  document.getElementById('fs-shuffle')?.classList.toggle('active', state.shuffle);
}

function toggleRepeatState() {
  state.repeat = !state.repeat;
  document.getElementById('btn-repeat')?.classList.toggle('active', state.repeat);
  document.getElementById('it-btn-repeat')?.classList.toggle('active', state.repeat);
  document.getElementById('fs-repeat')?.classList.toggle('active', state.repeat);
}

document.getElementById('btn-shuffle').onclick = toggleShuffleState;
document.getElementById('btn-repeat').onclick = toggleRepeatState;
document.getElementById('fs-shuffle')?.addEventListener('click', toggleShuffleState);
document.getElementById('fs-repeat')?.addEventListener('click', toggleRepeatState);

// Classic iTunes Chrome Controls & Dark Mode Toggles
const bindClick = (id, fn) => {
  const el = document.getElementById(id);
  if (el) el.onclick = fn;
};
bindClick('btn-dark-mode', () => setDarkMode(!state.store.settings.darkMode));
bindClick('it-btn-dark-toggle', () => setDarkMode(!state.store.settings.darkMode));
bindClick('it-btn-replay', () => invoke('apple_web_init', { show: true }));
bindClick('btn-browse-iris', () => navigate('covers'));
bindClick('it-btn-covers', () => navigate('covers'));
bindClick('it-btn-folder', pickAndAddMusicFolder);
bindClick('it-btn-sync', syncAppleLibraryAction);
bindClick('it-btn-add-pl', () => document.getElementById('btn-new-playlist')?.click());
bindClick('it-btn-shuffle', () => document.getElementById('btn-shuffle')?.click());
bindClick('it-btn-repeat', () => document.getElementById('btn-repeat')?.click());
bindClick('it-btn-lyrics', () => openFullscreenSheet(null, 'split'));
bindClick('it-btn-expand', () => setWindowVisualizer(!isWindowVisualizerOpen));
bindClick('it-viz-close', () => setWindowVisualizer(false));
bindClick('it-viz-fs', () => openFullscreenSheet(null, 'visualizer'));
bindClick('btn-mini-player', () => toggleMiniPlayer());
bindClick('it-btn-mini', () => toggleMiniPlayer());
bindClick('btn-automix', () => toggleAutomix());
bindClick('it-btn-automix', () => toggleAutomix());
bindClick('fs-btn-automix', () => toggleAutomix());

document.querySelectorAll('#itunes-subbar .it-scope-tab').forEach((btn) => {
  btn.onclick = () => navigate(btn.dataset.view);
});

function getActiveDuration() {
  if (state.usingMusicKit) {
    return state.appleWebDuration || state.currentTrack?.duration || 0;
  }
  if (state.usingSpotifySdk) {
    return (state.spotifyDurMs ? state.spotifyDurMs / 1000 : 0) || state.currentTrack?.duration || 0;
  }
  return audioEl.duration || state.currentTrack?.duration || 0;
}

function handleSeekPreview(ratio) {
  const dur = getActiveDuration();
  if (dur > 0) updatePlaybackProgressUI(ratio * dur, dur);
}

function handleSeekCommit(ratio) {
  const dur = getActiveDuration();
  if (dur <= 0) return;
  const targetSec = ratio * dur;
  if (state.usingMusicKit) {
    state.appleWebLastTime = targetSec;
    invoke('apple_web_control', { action: 'seek', value: targetSec }).catch(() => {});
    syncDiscordPresence(true);
  } else if (state.usingSpotifySdk) {
    const posMs = Math.round(targetSec * 1000);
    state.spotifyPosMs = posMs;
    if (state.spotifyPlayer) {
      state.spotifyPlayer.seek(posMs).catch(() => {});
    } else {
      invoke('spotify_player_control', {
        action: 'seek',
        deviceId: state.spotifyDeviceId || null,
        positionMs: posMs,
      }).catch(() => {});
    }
  } else {
    audioEl.currentTime = targetSec;
  }
}

seekScrubber = window.FluidUI.attachFluidScrubber(document.getElementById('seek-scrubber'), {
  onSeek: handleSeekPreview,
  onCommit: handleSeekCommit,
});

fsSeekScrubber = window.FluidUI.attachFluidScrubber(document.getElementById('fs-seek-scrubber'), {
  onSeek: handleSeekPreview,
  onCommit: handleSeekCommit,
});

function applyVolumeChange(ratio, source) {
  currentVolume = ratio;
  audioEl.volume = ratio;
  if (state.usingMusicKit) {
    invoke('apple_web_control', { action: 'volume', value: ratio }).catch(() => {});
  }
  if (state.usingSpotifySdk) {
    if (state.spotifyPlayer) {
      state.spotifyPlayer.setVolume(ratio).catch(() => {});
    } else {
      invoke('spotify_player_control', {
        action: 'volume',
        deviceId: state.spotifyDeviceId || null,
        volumePct: Math.round(ratio * 100),
      }).catch(() => {});
    }
  }
  if (source !== 'main' && volScrubber) volScrubber.setRatio(ratio);
  if (source !== 'fs' && fsVolScrubber) fsVolScrubber.setRatio(ratio);
  if (source !== 'amp' && ampVolScrubber) ampVolScrubber.setRatio(ratio);
}

volScrubber = window.FluidUI.attachFluidScrubber(document.getElementById('volume-scrubber'), {
  onSeek: (ratio) => applyVolumeChange(ratio, 'main'),
  onCommit: (ratio) => applyVolumeChange(ratio, 'main'),
});

fsVolScrubber = window.FluidUI.attachFluidScrubber(document.getElementById('fs-volume-scrubber'), {
  onSeek: (ratio) => applyVolumeChange(ratio, 'fs'),
  onCommit: (ratio) => applyVolumeChange(ratio, 'fs'),
});

ampSeekScrubber = window.FluidUI.attachFluidScrubber(document.getElementById('amp-seek-scrubber'), {
  onSeek: (ratio) => {
    if (IS_MINI_WINDOW && state.lastKnownDur > 0) updatePlaybackProgressUI(ratio * state.lastKnownDur, state.lastKnownDur);
    else handleSeekPreview(ratio);
  },
  onCommit: (ratio) => {
    if (IS_MINI_WINDOW) {
      if (state.lastKnownDur > 0) sendMiniCommand('seek', { sec: ratio * state.lastKnownDur });
    } else {
      handleSeekCommit(ratio);
    }
  },
});

ampVolScrubber = window.FluidUI.attachFluidScrubber(document.getElementById('amp-vol-scrubber'), {
  onSeek: (ratio) => {
    if (IS_MINI_WINDOW) sendMiniCommand('volume', { ratio });
    else applyVolumeChange(ratio, 'amp');
  },
  onCommit: (ratio) => {
    if (IS_MINI_WINDOW) sendMiniCommand('volume', { ratio });
    else applyVolumeChange(ratio, 'amp');
  },
});

// Wire Apple Music MiniPlayer controls
bindClick('amp-win-min', () => invoke('window_minimize'));
bindClick('amp-win-expand', () => invoke('focus_main_window'));
bindClick('amp-win-close', () => toggleMiniPlayer(false));
bindClick('amp-cover-slot', () => invoke('focus_main_window'));
bindClick('amp-btn-prev', () => (IS_MINI_WINDOW ? sendMiniCommand('prev') : playPrev()));
bindClick('amp-btn-play', () => (IS_MINI_WINDOW ? sendMiniCommand('play_pause') : togglePlayPause()));
bindClick('amp-btn-next', () => (IS_MINI_WINDOW ? sendMiniCommand('next') : playNext()));
bindClick('amp-btn-lyrics', () => toggleMiniDrawerTab('lyrics'));
bindClick('amp-btn-queue', () => toggleMiniDrawerTab('queue'));
bindClick('amp-seg-next', () => { state.miniQueueSub = 'next'; renderMiniPlayerQueue(); });
bindClick('amp-seg-hist', () => { state.miniQueueSub = 'history'; renderMiniPlayerQueue(); });
bindClick('amp-q-clear', () => {
  if (IS_MINI_WINDOW) {
    sendMiniCommand('clear_queue');
  } else {
    if (state.queueIndex >= 0 && state.queue.length > state.queueIndex + 1) {
      state.queue = state.queue.slice(0, state.queueIndex + 1);
    }
    renderMiniPlayerQueue();
    toast('Cleared Playing Next queue');
  }
});
bindClick('amp-q-automix', () => (IS_MINI_WINDOW ? sendMiniCommand('automix') : (toggleAutomix(), renderMiniPlayerQueue())));
bindClick('amp-autoplay-toggle', () => {
  if (IS_MINI_WINDOW) sendMiniCommand('toggle_autoplay');
  else { state.miniAutoplay = !state.miniAutoplay; renderMiniPlayerQueue(); }
});
bindClick('amp-btn-vol', (e) => {
  e.stopPropagation();
  document.getElementById('amp-more-menu')?.classList.add('hidden');
  document.getElementById('amp-vol-popover')?.classList.toggle('hidden');
  if (ampVolScrubber) ampVolScrubber.setRatio(currentVolume);
});
bindClick('amp-btn-more', (e) => {
  e.stopPropagation();
  document.getElementById('amp-vol-popover')?.classList.add('hidden');
  document.getElementById('amp-more-menu')?.classList.toggle('hidden');
});
bindClick('amp-m-fav', () => {
  if (IS_MINI_WINDOW) sendMiniCommand('fav');
  else if (state.currentTrack) toggleFavorite(state.currentTrack.id);
  document.getElementById('amp-more-menu')?.classList.add('hidden');
});
bindClick('amp-m-shuffle', () => {
  if (IS_MINI_WINDOW) sendMiniCommand('shuffle');
  else toggleShuffleState();
  document.getElementById('amp-more-menu')?.classList.add('hidden');
});
bindClick('amp-m-repeat', () => {
  if (IS_MINI_WINDOW) sendMiniCommand('repeat');
  else toggleRepeatState();
  document.getElementById('amp-more-menu')?.classList.add('hidden');
});
bindClick('amp-m-automix', () => {
  if (IS_MINI_WINDOW) sendMiniCommand('automix');
  else toggleAutomix();
  document.getElementById('amp-more-menu')?.classList.add('hidden');
});
bindClick('amp-m-full', () => invoke('focus_main_window'));
document.getElementById('apple-mini-player')?.addEventListener('pointerdown', (e) => {
  if (!e.target.closest('#amp-vol-popover') && !e.target.closest('#amp-btn-vol')) {
    document.getElementById('amp-vol-popover')?.classList.add('hidden');
  }
  if (!e.target.closest('#amp-more-menu') && !e.target.closest('#amp-btn-more')) {
    document.getElementById('amp-more-menu')?.classList.add('hidden');
  }
});
document.getElementById('amp-btn-vol')?.addEventListener('wheel', (e) => {
  e.preventDefault();
  const next = Math.max(0, Math.min(1, currentVolume + (e.deltaY < 0 ? 0.05 : -0.05)));
  if (IS_MINI_WINDOW) {
    currentVolume = next;
    sendMiniCommand('volume', { ratio: next });
  } else {
    applyVolumeChange(next, 'wheel');
  }
}, { passive: false });

function setupAppleWebBridgeListener() {
  if (!window.__TAURI__?.event?.listen) return;
  window.__TAURI__.event.listen('am-login-success', async (ev) => {
    const sess = ev?.payload;
    if (!sess) return;
    state.store.session = sess;
    state.appleAuthExpired = false;
    updateAccountUI();
    closeLoginModal();
    toast(`Signed in as ${sess.userName || 'Apple Music'} (${(sess.storefront || 'us').toUpperCase()})`);
    await loadAppleAccountData();
  });
  window.__TAURI__.event.listen('apple-web-state', (ev) => {
    const p = ev?.payload;
    if (!p) return;
    state.appleWebDiag = p;
    state.appleWebReady = !!p.ready;
    state.appleWebAuthorized = !!p.authorized;

    const repBtn = document.getElementById('it-btn-replay');
    if (repBtn) {
      repBtn.classList.toggle('replay-online', state.appleWebAuthorized);
      repBtn.textContent = state.appleWebAuthorized ? '● Replay Active' : '♫ Replay Web';
      repBtn.title = state.appleWebAuthorized
        ? `Connected to Apple Music Web (DRM: ${p.drm || 'checking'}, Sub: ${p.hasSub})`
        : 'Click to sign into Apple Music Web so catalog streams count toward Replay';
    }

    if (p.err === 'NOT_AUTHORIZED' && state.usingMusicKit) {
      state.usingMusicKit = false;
      state.isPlaying = false;
      updatePlayButtons();
      toast('Sign in once inside Apple Music Web to stream directly from Apple Music');
      invoke('apple_web_init', { show: true }).catch(() => {});
      return;
    }

    if (p.err && p.err.startsWith('PREVIEW_ONLY:') && state.usingMusicKit) {
      if (state.currentTrack) {
        document.getElementById('np-artist').textContent = `${state.currentTrack.artist} — ${state.currentTrack.album} (30s Preview)`;
      }
      toast(`MusicKit preview fallback (${p.err.replace('PREVIEW_ONLY:', '')})`);
    } else if (state.usingMusicKit && p.playbackType === 1 && p.isPlaying) {
      if (state.currentTrack) {
        document.getElementById('np-artist').textContent = `${state.currentTrack.artist} — ${state.currentTrack.album} (30s Preview)`;
      }
    }

    if (p.err && p.err.startsWith('PLAYBACK_ERROR:') && state.usingMusicKit) {
      state.usingMusicKit = false;
      state.isPlaying = false;
      updatePlayButtons();
      const errDetail = p.err.replace('PLAYBACK_ERROR:', '');
      if (state.currentTrack && !state.currentTrack.audioPath) {
        playCatalogPreviewFallback(state.currentTrack, state.playGeneration, errDetail);
      } else {
        toast(`Apple Music Web playback notice (${errDetail})`);
      }
      return;
    }

    if (state.usingMusicKit) {
      const dur = Number(p.dur || state.currentTrack?.duration || 0);
      const time = Number(p.time || 0);
      state.appleWebLastTime = time;
      state.appleWebDuration = dur;
      if (dur > 5 && state.currentTrack) state.currentTrack.duration = Math.round(dur);
      if (time > state.appleWebStartedSec) state.appleWebStartedSec = time;

      state.isPlaying = !!p.isPlaying;
      window.coverShaderEngine.setPlaying(state.isPlaying);
      updatePlayButtons();
      updatePlaybackProgressUI(time, dur);
      syncLyricsHighlight(time);

      // AutoMix pre-staging & cross-transition for MusicKit Web tracks
      const cfgFade = Math.max(3, Math.min(12, Number(state.store.settings?.automixSeconds || 6)));
      const effectiveFade = dur > 10 ? Math.min(cfgFade, Math.max(2.5, dur * 0.35)) : cfgFade;
      if (
        state.store.settings?.automixEnabled &&
        !state.repeat &&
        !state.automixRunning &&
        !state.automixMkStarted &&
        !state.appleWebEnding &&
        state.queue.length > 1 &&
        dur > 10 &&
        time > 2
      ) {
        const rem = dur - time;
        if (rem <= effectiveFade + 12 && rem > effectiveFade) {
          prestageAutomixNext();
        } else if (rem <= effectiveFade && rem > 0.35) {
          state.automixMkStarted = true;
          triggerAutomixTransition(effectiveFade);
        }
      }

      // Auto-advance when MusicKit track finishes (5 = ended, 10 = completed)
      const reachedEnd = state.appleWebStartedSec > 3 && !p.isPlaying && (p.state === 0 || p.state === 5 || p.state === 10 || (dur > 5 && time >= dur - 0.8));
      if (reachedEnd && !state.appleWebEnding && !state.automixRunning) {
        state.appleWebEnding = true;
        if (state.repeat) {
          invoke('apple_web_control', { action: 'seek', value: 0 }).then(() =>
            invoke('apple_web_control', { action: 'play' })
          ).catch(() => {});
          state.appleWebEnding = false;
        } else {
          playNext();
        }
      }
    }
  });
}

// ============================================================================
// Classic iTunes 4 Context Menu & Get Info Metadata Dialog
// ============================================================================
const ctxMenu = document.getElementById('song-context-menu');
let ctxState = null;

function closeSongContextMenu() {
  if (!ctxMenu) return;
  ctxMenu.classList.add('hidden');
  ctxState = null;
}

document.addEventListener('pointerdown', (e) => {
  if (ctxMenu && !ctxMenu.classList.contains('hidden') && !e.target.closest('#song-context-menu')) {
    closeSongContextMenu();
  }
});
window.addEventListener('blur', closeSongContextMenu);
document.getElementById('main-content')?.addEventListener('scroll', closeSongContextMenu, { passive: true });

function openSongContextMenu(clientX, clientY, track, listTracks = [], albumCtx = null) {
  if (!ctxMenu || !track) return;
  ctxState = { track, listTracks, albumCtx };

  const albumTarget = albumCtx || {
    id: null,
    title: track.album || track.title,
    artist: track.artist,
    cover: track.artworkUrl || track.artworkPath || null,
    albumKey: track.albumKey || normalizeKey(track.artist, track.album),
    tracks: listTracks.filter((t) => normalizeKey(t.artist, t.album) === normalizeKey(track.artist, track.album)),
  };
  const inLib = isAlbumInLibrary(albumTarget);
  const addAlbBtn = document.getElementById('ctx-add-album');
  if (addAlbBtn) {
    addAlbBtn.querySelector('.ctx-label').textContent = inLib ? 'Delete Album from Library...' : '+ Add Album to Library';
  }

  const albumKey = track.albumKey || normalizeKey(track.artist, track.album);
  const isPinned = (state.store.pinnedAlbums || []).includes(albumKey);
  const isFav = (state.store.favorites || []).includes(track.id);
  const albumLabel = (track.album || 'Album').slice(0, 26);

  document.getElementById('ctx-pin-album').querySelector('.ctx-label').textContent = isPinned ? 'Unpin Album' : 'Pin Album';
  document.getElementById('ctx-play-track').querySelector('.ctx-label').textContent = `Play "${(track.title || 'Song').slice(0, 26)}"`;
  document.getElementById('ctx-play-album').querySelector('.ctx-label').textContent = `Play "${albumLabel}"`;
  document.getElementById('ctx-shuffle-album').querySelector('.ctx-label').textContent = `Shuffle "${albumLabel}"`;
  document.getElementById('ctx-favorite').querySelector('.ctx-label').textContent = isFav ? 'Unfavorite' : 'Favorite';

  // Populate Add to Playlist submenu
  const sub = document.getElementById('ctx-playlist-submenu');
  sub.innerHTML = '';
  for (const pl of state.store.playlists || []) {
    const btn = document.createElement('button');
    btn.className = 'it-ctx-item';
    btn.textContent = pl.title;
    btn.onclick = async () => {
      closeSongContextMenu();
      await invoke('add_track_to_playlist', { playlistId: pl.id, trackId: track.id });
      const target = state.store.playlists.find((p) => p.id === pl.id);
      if (target && !target.trackIds.includes(track.id)) target.trackIds.push(track.id);
      toast(`Added to "${pl.title}"`);
    };
    sub.appendChild(btn);
  }
  if ((state.store.playlists || []).length) {
    const sep = document.createElement('div');
    sep.className = 'it-ctx-sep';
    sub.appendChild(sep);
  }
  const newBtn = document.createElement('button');
  newBtn.className = 'it-ctx-item';
  newBtn.textContent = '+ New Playlist...';
  newBtn.onclick = async () => {
    closeSongContextMenu();
    const title = prompt('New playlist name:');
    if (!title || !title.trim()) return;
    const pl = await invoke('create_playlist', { title: title.trim(), trackIds: [track.id] });
    state.store.playlists.push(pl);
    refreshSidebarBadges();
    toast(`Added to "${pl.title}"`);
  };
  sub.appendChild(newBtn);

  ctxMenu.classList.remove('hidden');
  const rect = ctxMenu.getBoundingClientRect();
  const x = Math.min(clientX, window.innerWidth - rect.width - 10);
  const y = Math.min(clientY, window.innerHeight - rect.height - 10);
  ctxMenu.style.left = `${Math.max(8, x)}px`;
  ctxMenu.style.top = `${Math.max(8, y)}px`;
  document.getElementById('ctx-add-playlist').classList.toggle('open-left', x + rect.width + 195 > window.innerWidth);
}

document.getElementById('ctx-add-album').onclick = async () => {
  if (!ctxState) return;
  const { track, listTracks, albumCtx } = ctxState;
  closeSongContextMenu();
  const albumTarget = albumCtx || {
    id: null,
    title: track.album || track.title,
    artist: track.artist,
    cover: track.artworkUrl || track.artworkPath || null,
    albumKey: track.albumKey || normalizeKey(track.artist, track.album),
    tracks: listTracks.filter((t) => normalizeKey(t.artist, t.album) === normalizeKey(track.artist, track.album)),
  };
  if (isAlbumInLibrary(albumTarget)) {
    await removeAlbumFromLibraryAction(albumTarget);
  } else {
    await addAlbumToLibraryAction(albumTarget);
  }
};

document.getElementById('ctx-pin-album').onclick = async () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  const albumKey = track.albumKey || normalizeKey(track.artist, track.album);
  state.store.pinnedAlbums = await invoke('toggle_pin_album', { albumKey });
  toast(state.store.pinnedAlbums.includes(albumKey) ? `Pinned "${track.album}"` : `Unpinned "${track.album}"`);
  if (state.view === 'home') renderCurrentView();
};

document.getElementById('ctx-play-track').onclick = () => {
  if (!ctxState) return;
  const { track, listTracks } = ctxState;
  closeSongContextMenu();
  playTrack(track, listTracks.length ? listTracks : [track]);
};

document.getElementById('ctx-play-album').onclick = async () => {
  if (!ctxState) return;
  const { track, listTracks } = ctxState;
  closeSongContextMenu();
  const sameAlb = listTracks.filter((t) => normalizeKey(t.artist, t.album) === normalizeKey(track.artist, track.album));
  if (sameAlb.length > 1) return playTrack(sameAlb[0], sameAlb);
  try {
    const det = await fetchAlbumDetailCached({ title: track.album, artist: track.artist });
    if (det?.tracks?.length) return playTrack(det.tracks[0], det.tracks);
  } catch (_) {}
  playTrack(track, [track]);
};

document.getElementById('ctx-shuffle-album').onclick = async () => {
  if (!ctxState) return;
  const { track, listTracks } = ctxState;
  closeSongContextMenu();
  let pool = listTracks.filter((t) => normalizeKey(t.artist, t.album) === normalizeKey(track.artist, track.album));
  if (pool.length <= 1) {
    try {
      const det = await fetchAlbumDetailCached({ title: track.album, artist: track.artist });
      if (det?.tracks?.length) pool = det.tracks;
    } catch (_) {}
  }
  const shuffled = [...(pool.length ? pool : [track])].sort(() => Math.random() - 0.5);
  playTrack(shuffled[0], shuffled);
};

document.getElementById('ctx-play-next').onclick = () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  if (!state.queue.length) {
    playTrack(track, [track]);
    return;
  }
  const insertAt = Math.max(0, state.queueIndex + 1);
  state.queue.splice(insertAt, 0, track);
  toast(`Playing "${track.title}" next`);
};

document.getElementById('ctx-add-queue').onclick = () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  if (!state.queue.length) {
    playTrack(track, [track]);
    return;
  }
  state.queue.push(track);
  toast(`Added "${track.title}" to queue`);
};

document.getElementById('ctx-go-artist').onclick = () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  openArtistDetail({ id: null, name: track.artist, cover: '' });
};

document.getElementById('ctx-favorite').onclick = async () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  const isNowFav = await toggleFavoriteTrack(track);
  toast(isNowFav ? `Favorited "${track.title}" (moved to top)` : `Removed "${track.title}" from Favorites`);
};

document.getElementById('ctx-animate-cover').onclick = () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  openCoverModal(track, 'track');
};

document.getElementById('ctx-get-info').onclick = () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  openTrackInfoModal(track);
};

document.getElementById('ctx-open-pc-app').onclick = async () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  try {
    await invoke('open_in_apple_music_app', {
      catalogId: track.remoteId || null,
      title: track.title || null,
      artist: track.artist || null,
    });
    toast(`Opening "${track.title}" in Apple Music app`);
  } catch (e) {
    toast(`Could not launch Apple Music app: ${e}`);
  }
};

document.getElementById('ctx-find-store').onclick = async () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  const q = `${track.artist} ${track.title}`.trim();
  searchInput.value = q;
  state.searchQuery = q;
  navigate('search');
  try {
    state.searchResults = await performCatalogSearch(q);
    renderCurrentView();
  } catch (_) {}
};

document.getElementById('ctx-copy').onclick = () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  navigator.clipboard?.writeText(`${track.artist} - ${track.title}`).catch(() => {});
  toast('Copied song info');
};

document.getElementById('ctx-share').onclick = () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  openShareModal(track);
};

document.getElementById('ctx-delete').onclick = async () => {
  if (!ctxState) return;
  const { track } = ctxState;
  closeSongContextMenu();
  state.store.tracks = await invoke('remove_library_track', { trackId: track.id });
  refreshSidebarBadges();
  renderCurrentView();
  toast(`Removed "${track.title}" from library`);
};

// ============================================================================
// Classic iTunes 4 Get Info / Song Metadata Modal
// ============================================================================
let activeInfoTrack = null;
let activeInfoMeta = null;

function setInfoTab(tabName) {
  document.querySelectorAll('#im-tabs button').forEach((b) => {
    b.classList.toggle('active', b.dataset.tab === tabName);
  });
  document.getElementById('im-panel-summary').classList.toggle('hidden', tabName !== 'summary');
  document.getElementById('im-panel-info').classList.toggle('hidden', tabName !== 'info');
  document.getElementById('im-panel-lyrics').classList.toggle('hidden', tabName !== 'lyrics');
}

document.querySelectorAll('#im-tabs button').forEach((btn) => {
  btn.onclick = () => setInfoTab(btn.dataset.tab);
});
document.getElementById('im-close').onclick = () => infoModalCtrl.close();
document.getElementById('im-ok').onclick = () => infoModalCtrl.close();
document.getElementById('info-modal').addEventListener('pointerdown', (e) => {
  if (e.target.id === 'info-modal') infoModalCtrl.close();
});

function renderMetaKv(gridEl, pairs) {
  gridEl.innerHTML = pairs
    .filter(([, val]) => val !== null && val !== undefined && String(val).trim() !== '')
    .map(([k, v]) => `<dt>${escapeHtml(k)}</dt><dd>${escapeHtml(v)}</dd>`)
    .join('');
}

async function openTrackInfoModal(track, triggerEl = null) {
  if (!track) return;
  activeInfoTrack = track;
  activeInfoMeta = null;
  setInfoTab('summary');

  document.getElementById('im-title').textContent = track.title || 'Unknown Song';
  document.getElementById('im-subtitle').textContent = `${track.artist || 'Unknown Artist'} — ${track.album || 'Unknown Album'}`;
  document.getElementById('im-kind-pill').textContent = track.sourceType === 'cloud_upload' ? 'iCloud Upload' : track.audioPath ? 'Local File' : 'Apple Music';

  window.motionCovers.renderCover(document.getElementById('im-cover-slot'), track, state.store, {
    showBadge: false,
    enableShader: true,
  });

  renderMetaKv(document.getElementById('im-summary-grid'), [
    ['Kind', 'Loading details...'],
    ['Duration', fmtTime(track.duration)],
    ['Source', track.sourceType || 'catalog'],
  ]);
  renderMetaKv(document.getElementById('im-info-grid'), [
    ['Title', track.title],
    ['Artist', track.artist],
    ['Album', track.album],
    ['Track #', track.trackNumber || '—'],
  ]);
  document.getElementById('im-lyrics-box').textContent = 'Loading lyrics...';

  infoModalCtrl.open(triggerEl);

  // Fetch rich metadata + lyrics in parallel
  try {
    const [meta, lyr] = await Promise.all([
      invoke('get_track_metadata', { track }),
      invoke('get_lyrics', {
        artist: track.artist || '',
        title: track.title || '',
        duration: track.duration || null,
        trackId: track.id || null,
        audioPath: track.audioPath || null,
        sourceType: track.sourceType || null,
        trackKey: track.trackKey || null,
      }).catch(() => null),
    ]);
    if (activeInfoTrack?.id !== track.id) return;
    activeInfoMeta = meta;
    if (meta) {
      document.getElementById('im-kind-pill').textContent = meta.kind || 'Audio';
      const sizeStr = meta.fileSizeBytes ? `${(meta.fileSizeBytes / (1024 * 1024)).toFixed(2)} MB` : null;
      const rateStr = meta.sampleRateHz ? `${(meta.sampleRateHz / 1000).toFixed(1)} kHz` : null;
      const brStr = meta.bitrateKbps ? `${meta.bitrateKbps} kbps` : null;
      renderMetaKv(document.getElementById('im-summary-grid'), [
        ['Kind', meta.kind],
        ['Codec / Quality', meta.codec || 'AAC'],
        ['Duration', fmtTime(meta.duration || track.duration)],
        ['Bitrate', brStr],
        ['Sample Rate', rateStr],
        ['Channels', meta.channels ? (meta.channels === 2 ? 'Stereo' : `${meta.channels} ch`) : null],
        ['File Size', sizeStr],
        ['Explicit', meta.explicit ? 'Yes (Explicit)' : 'Clean / Standard'],
        ['Apple ID', meta.remoteId],
        ['Location', meta.filePath || (track.sourceType === 'cloud_upload' ? 'iCloud Music Library' : 'Apple Music Cloud')],
      ]);
      renderMetaKv(document.getElementById('im-info-grid'), [
        ['Title', meta.title],
        ['Artist', meta.artist],
        ['Album', meta.album],
        ['Genre', meta.genre || '—'],
        ['Release Date', meta.releaseDate || '—'],
        ['Track #', meta.trackNumber || '—'],
        ['Disc #', meta.discNumber || '—'],
        ['Composer', meta.composer || '—'],
        ['ISRC', meta.isrc || '—'],
      ]);
    }
    const lyricsBox = document.getElementById('im-lyrics-box');
    if (lyr?.syncedLyrics) {
      lyricsBox.textContent = parseLrc(lyr.syncedLyrics).map((l) => l.text).join('\n');
    } else if (lyr?.plainLyrics) {
      lyricsBox.textContent = lyr.plainLyrics;
    } else {
      lyricsBox.textContent = 'No lyrics available for this song.';
    }
  } catch (e) {
    console.warn('Metadata lookup error:', e);
  }
}

document.getElementById('im-play').onclick = () => {
  if (!activeInfoTrack) return;
  infoModalCtrl.close();
  playTrack(activeInfoTrack, [activeInfoTrack]);
};
document.getElementById('im-open-artist').onclick = () => {
  if (!activeInfoTrack) return;
  infoModalCtrl.close();
  openArtistDetail({ id: null, name: activeInfoTrack.artist, cover: '' });
};
document.getElementById('im-open-album').onclick = () => {
  if (!activeInfoTrack) return;
  infoModalCtrl.close();
  openAlbumDetail({
    id: null,
    albumKey: activeInfoTrack.albumKey || normalizeKey(activeInfoTrack.artist, activeInfoTrack.album),
    title: activeInfoTrack.album,
    artist: activeInfoTrack.artist,
    cover: window.motionCovers.getStaticArt(activeInfoTrack),
    tracks: [],
  });
};
document.getElementById('im-customize-cover').onclick = () => {
  if (!activeInfoTrack) return;
  const t = activeInfoTrack;
  infoModalCtrl.close();
  openCoverModal(t, 'track');
};
document.getElementById('im-share').onclick = (e) => {
  if (!activeInfoTrack) return;
  const t = activeInfoTrack;
  infoModalCtrl.close();
  openShareModal(t, e.currentTarget);
};
document.getElementById('im-copy-meta').onclick = () => {
  if (!activeInfoTrack) return;
  const m = activeInfoMeta || activeInfoTrack;
  const summary = `${m.title} — ${m.artist} (${m.album})${m.genre ? ` [${m.genre}]` : ''}${m.releaseDate ? ` • ${m.releaseDate}` : ''}`;
  navigator.clipboard?.writeText(summary).catch(() => {});
  toast('Copied song metadata');
};
if (volScrubber) volScrubber.setRatio(currentVolume);
if (fsVolScrubber) fsVolScrubber.setRatio(currentVolume);

document.getElementById('btn-np-fav').onclick = async () => {
  if (!state.currentTrack) return;
  const isNowFav = await toggleFavoriteTrack(state.currentTrack);
  toast(isNowFav ? `Favorited "${state.currentTrack.title}"` : `Removed "${state.currentTrack.title}" from Favorites`);
};

document.getElementById('btn-np-share')?.addEventListener('click', (e) => {
  const t = state.currentTrack || state.store.tracks?.[0] || state.charts?.[0];
  if (!t) return toast('Play or select a track first');
  openShareModal(t, e.currentTarget);
});

const npAnimateBtn = document.getElementById('btn-np-animate');
if (npAnimateBtn) {
  npAnimateBtn.onclick = (e) => {
    const t = state.currentTrack || state.store.tracks[0] || state.charts[0];
    if (!t) return toast('Play or select a track first');
    openCoverModal(t, 'album', null, e.currentTarget);
  };
}

// ============================================================================
// Apple Share Sheet Modal
// ============================================================================
let activeShareState = null;

function buildFallbackShareUrl(item) {
  const sf = (state.store.session?.storefront || 'us').trim() || 'us';
  const kind = item.kind || 'song';
  const cid = (item.remoteId || '').trim();
  if (cid && !cid.startsWith('i.') && !cid.startsWith('l.')) {
    return `https://music.apple.com/${encodeURIComponent(sf)}/${kind}/${encodeURIComponent(cid)}`;
  }
  const term = kind === 'artist'
    ? (item.artist || item.title || '')
    : `${item.artist || ''} ${item.title || ''}`.trim();
  return `https://music.apple.com/${encodeURIComponent(sf)}/search?term=${encodeURIComponent(term)}`;
}

function getShareLyricSnippet(target) {
  if (!target || target.kind !== 'song') return '';
  if (state.currentTrack?.id === target.rawTrack?.id && Array.isArray(state.lyricsLines) && state.lyricsLines.length) {
    const idx = Math.max(0, state.activeLyricIdx >= 0 ? state.activeLyricIdx : 0);
    const slice = state.lyricsLines.slice(idx, idx + 3).map((l) => l.text).filter(Boolean);
    if (slice.length) return slice.join('\n');
  }
  return '';
}

function closeShareModal() {
  shareModalCtrl.close();
}

async function openShareModal(input, triggerEl = null) {
  if (!input) return;
  const kind = input.kind || 'song';
  const title = input.title || 'Unknown Title';
  const artist = input.artist || 'Unknown Artist';
  const album = input.album || '';
  const remoteId = input.remoteId || null;
  const artworkUrl = input.artworkUrl || input.cover || window.motionCovers?.getStaticArt?.(input) || '';
  const initialUrl = buildFallbackShareUrl({ kind, remoteId, title, artist });

  const reqToken = {};
  activeShareState = {
    reqToken,
    kind,
    title,
    artist,
    album,
    remoteId,
    artworkUrl,
    url: initialUrl,
    rawTrack: kind === 'song' ? input : null,
  };

  document.getElementById('sm-heading').textContent =
    kind === 'album' ? 'Share Album' : kind === 'artist' ? 'Share Artist' : 'Share Song';
  document.getElementById('sm-kind-pill').textContent =
    input.sourceType === 'cloud_upload' || input.audioPath ? 'LOCAL / UNRELEASED' : kind.toUpperCase();
  document.getElementById('sm-title').textContent = title;
  document.getElementById('sm-artist').textContent =
    kind === 'artist' ? 'Artist' : album && kind === 'song' ? `${artist} • ${album}` : artist;

  const coverSlot = document.getElementById('sm-cover-slot');
  coverSlot.classList.toggle('is-round', kind === 'artist');
  coverSlot.innerHTML = artworkUrl
    ? `<img src="${escapeHtml(artworkUrl)}" alt="" />`
    : `<span style="font-size:22px;opacity:0.6;">♫</span>`;

  const urlInput = document.getElementById('sm-url-input');
  urlInput.value = initialUrl;

  const copyLinkBtn = document.getElementById('sm-copy-link');
  copyLinkBtn.textContent = 'Copy Link';

  const snippet = getShareLyricSnippet(activeShareState);
  document.getElementById('sm-copy-lyrics').classList.toggle('hidden', !snippet);
  document.getElementById('sm-share-native').classList.toggle('hidden', typeof navigator.share !== 'function');

  shareModalCtrl.open(triggerEl);

  try {
    const resolved = await invoke('resolve_share_link', {
      kind,
      remoteId,
      title,
      artist,
      album: album || null,
      artworkUrl: artworkUrl && artworkUrl.startsWith('http') ? artworkUrl : null,
    });
    if (!activeShareState || activeShareState.reqToken !== reqToken) return;
    if (resolved?.url) {
      activeShareState.url = resolved.url;
      urlInput.value = resolved.url;
    }
    if (!artworkUrl && resolved?.artworkUrl) {
      activeShareState.artworkUrl = resolved.artworkUrl;
      coverSlot.innerHTML = `<img src="${escapeHtml(resolved.artworkUrl)}" alt="" />`;
    }
  } catch (_) {}
}

function getShareHeadline() {
  if (!activeShareState) return '';
  const { kind, title, artist } = activeShareState;
  if (kind === 'artist') return `Check out ${title} on Apple Music`;
  if (kind === 'album') return `Listening to "${title}" by ${artist}`;
  return `Listening to "${title}" by ${artist}`;
}

document.getElementById('sm-close')?.addEventListener('click', closeShareModal);
document.getElementById('sm-done')?.addEventListener('click', closeShareModal);
document.getElementById('share-modal')?.addEventListener('pointerdown', (e) => {
  if (e.target.id === 'share-modal') closeShareModal();
});
document.getElementById('sm-copy-link')?.addEventListener('click', async () => {
  if (!activeShareState?.url) return;
  try {
    await navigator.clipboard.writeText(activeShareState.url);
    const btn = document.getElementById('sm-copy-link');
    btn.textContent = '✓ Copied';
    setTimeout(() => { btn.textContent = 'Copy Link'; }, 1600);
    toast('Copied Apple Music link');
  } catch (e) {
    toast(`Copy failed: ${e}`);
  }
});
document.getElementById('sm-copy-card')?.addEventListener('click', async () => {
  if (!activeShareState) return;
  const text = `${getShareHeadline()}\n${activeShareState.url}`;
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied share text & link');
  } catch (e) {
    toast(`Copy failed: ${e}`);
  }
});
document.getElementById('sm-copy-lyrics')?.addEventListener('click', async () => {
  if (!activeShareState) return;
  const snippet = getShareLyricSnippet(activeShareState);
  if (!snippet) return;
  const text = `"${snippet}"\n— ${activeShareState.title}, ${activeShareState.artist}\n${activeShareState.url}`;
  try {
    await navigator.clipboard.writeText(text);
    toast('Copied lyric quote');
  } catch (e) {
    toast(`Copy failed: ${e}`);
  }
});
document.getElementById('sm-open-web')?.addEventListener('click', () => {
  if (!activeShareState?.url) return;
  invoke('open_external_url', { url: activeShareState.url }).catch((e) => toast(`Could not open browser: ${e}`));
});
document.getElementById('sm-share-x')?.addEventListener('click', () => {
  if (!activeShareState?.url) return;
  const xUrl = `https://x.com/intent/tweet?text=${encodeURIComponent(getShareHeadline())}&url=${encodeURIComponent(activeShareState.url)}`;
  invoke('open_external_url', { url: xUrl }).catch((e) => toast(`Could not open X: ${e}`));
});
document.getElementById('sm-share-wa')?.addEventListener('click', () => {
  if (!activeShareState?.url) return;
  const waUrl = `https://wa.me/?text=${encodeURIComponent(`${getShareHeadline()} ${activeShareState.url}`)}`;
  invoke('open_external_url', { url: waUrl }).catch((e) => toast(`Could not open WhatsApp: ${e}`));
});
document.getElementById('sm-share-native')?.addEventListener('click', async () => {
  if (!activeShareState || typeof navigator.share !== 'function') return;
  try {
    await navigator.share({
      title: activeShareState.title,
      text: getShareHeadline(),
      url: activeShareState.url,
    });
  } catch (_) {}
});

// Physical Sheet controls
document.getElementById('mini-cover-slot').onclick = () => openFullscreenSheet();
document.getElementById('btn-fullscreen').onclick = () => openFullscreenSheet();
document.getElementById('btn-open-lyrics').onclick = () => openFullscreenSheet();
document.getElementById('fs-btn-close').onclick = () => closeFullscreenSheet();
document.getElementById('fs-btn-share')?.addEventListener('click', (e) => {
  const t = state.currentTrack || state.store.tracks?.[0] || state.charts?.[0];
  if (!t) return toast('Play or select a track first');
  openShareModal(t, e.currentTarget);
});
document.getElementById('fs-btn-customize').onclick = (e) => {
  if (state.currentTrack) openCoverModal(state.currentTrack, 'album', null, e.currentTarget);
};
document.getElementById('fs-tab-split').onclick = () => setFullscreenTab('split');
document.getElementById('fs-tab-showcase').onclick = () => setFullscreenTab('showcase');
document.getElementById('fs-tab-visualizer').onclick = () => setFullscreenTab('visualizer');

document.querySelectorAll('[data-viz-size]').forEach((btn) => {
  btn.onclick = () => {
    window.itunesVisualizer?.setSizePreset(btn.dataset.vizSize);
    syncVisualizerSizeButtons();
    window.itunesVisualizer?.flashStatus(`Size: ${btn.dataset.vizSize.toUpperCase()}`);
  };
});
document.querySelectorAll('[data-viz-action]').forEach((btn) => {
  btn.onclick = () => {
    const act = btn.dataset.vizAction;
    if (act === 'mode') window.itunesVisualizer?.nextMode(true);
    else if (act === 'palette') window.itunesVisualizer?.nextPalette(true);
    else if (act === 'info') window.itunesVisualizer?.showTrackInfo(6000);
    else if (act === 'auto') {
      const on = window.itunesVisualizer?.toggleAutoCycle();
      btn.classList.toggle('active', !!on);
    }
  };
});

// Modal controls
document.getElementById('cm-close').onclick = closeCoverModal;
document.getElementById('cm-cancel').onclick = closeCoverModal;

document.querySelectorAll('#cm-scope-seg button').forEach((btn) => {
  btn.onclick = () => {
    state.modalState.scope = btn.dataset.scope;
    syncModalControlsUI();
  };
});

document.querySelectorAll('#cm-mode-seg button').forEach((btn) => {
  btn.onclick = () => {
    state.modalState.mode = btn.dataset.mode;
    syncModalControlsUI();
    renderModalPreview();
    if (btn.dataset.mode === 'tenor' && !state.modalState.tenorResults.length) {
      runModalTenorSearch();
    }
  };
});

document.querySelectorAll('#cm-shader-grid button').forEach((btn) => {
  btn.onclick = () => {
    state.modalState.shaderPreset = btn.dataset.shader;
    syncModalControlsUI();
    renderModalPreview();
  };
});

document.getElementById('cm-intensity').oninput = (e) => {
  state.modalState.shaderIntensity = parseFloat(e.target.value);
  document.getElementById('cm-intensity-val').textContent = `${state.modalState.shaderIntensity.toFixed(1)}x`;
  renderModalPreview();
};
document.getElementById('cm-glow1').oninput = (e) => {
  state.modalState.glowPrimary = e.target.value;
  renderModalPreview();
};
document.getElementById('cm-glow2').oninput = (e) => {
  state.modalState.glowSecondary = e.target.value;
  renderModalPreview();
};
document.getElementById('cm-hls-url').oninput = (e) => {
  state.modalState.hlsUrl = e.target.value.trim();
  renderModalPreview();
};

document.getElementById('cm-pick-file').onclick = async () => {
  try {
    const file = await window.__TAURI__.dialog.open({
      multiple: false,
      title: 'Select Animated Cover (MP4, WebM, MOV, GIF, WebP, APNG)',
      filters: [
        { name: 'Animated Cover Media', extensions: ['mp4', 'webm', 'mov', 'm4v', 'gif', 'webp', 'apng', 'png', 'jpg'] },
      ],
    });
    if (!file) return;
    state.modalState.pickedFilePath = file;
    state.modalState.mode = 'video';
    document.getElementById('cm-file-label').textContent = `Selected: ${file}`;
    syncModalControlsUI();
    renderModalPreview();
  } catch (e) {
    toast(`File picker error: ${e}`);
  }
};

async function runModalTenorSearch() {
  const m = state.modalState;
  if (!m) return;
  const inputEl = document.getElementById('cm-tenor-query');
  const statusEl = document.getElementById('cm-tenor-status');
  const gridEl = document.getElementById('cm-tenor-grid');
  const q = (inputEl?.value || '').trim();
  if (!q) {
    if (statusEl) statusEl.textContent = 'Enter an album, artist, or vibe to search Tenor.';
    return;
  }

  if (statusEl) statusEl.textContent = `Searching Tenor for "${q}"...`;
  if (gridEl) gridEl.innerHTML = '';
  try {
    const items = await invoke('search_tenor_gifs', { query: q, limit: 20 });
    if (!state.modalState || state.modalState !== m) return;
    m.tenorResults = Array.isArray(items) ? items : [];
    m.tenorSearchedQuery = q;

    if (!m.tenorResults.length) {
      if (statusEl) statusEl.textContent = `No Tenor GIFs found for "${q}". Try a shorter search (e.g. artist name).`;
      return;
    }

    if (statusEl) statusEl.textContent = `Found ${m.tenorResults.length} Tenor GIFs. Click one to preview & select:`;
    m.tenorResults.forEach((gif) => {
      const mediaUrl = gif.mp4Url || gif.gifUrl;
      const mediaKind = gif.mp4Url ? 'video' : 'image';
      const tile = document.createElement('button');
      tile.type = 'button';
      tile.className = `tenor-thumb-btn${m.tenorUrl === mediaUrl ? ' active' : ''}`;
      tile.title = gif.title || 'Tenor GIF';
      const im = document.createElement('img');
      im.src = gif.previewUrl || gif.gifUrl;
      im.alt = gif.title || 'Tenor GIF';
      im.loading = 'lazy';
      tile.appendChild(im);
      tile.onclick = () => {
        m.tenorUrl = mediaUrl;
        m.tenorMediaKind = mediaKind;
        gridEl.querySelectorAll('.tenor-thumb-btn').forEach((b) => b.classList.remove('active'));
        tile.classList.add('active');
        renderModalPreview();
      };
      gridEl.appendChild(tile);
    });

    if (!m.tenorUrl && m.tenorResults.length) {
      const first = m.tenorResults[0];
      m.tenorUrl = first.mp4Url || first.gifUrl;
      m.tenorMediaKind = first.mp4Url ? 'video' : 'image';
      gridEl.firstElementChild?.classList.add('active');
      renderModalPreview();
    }
  } catch (e) {
    if (statusEl) statusEl.textContent = `Tenor search failed: ${e}`;
  }
}

document.getElementById('cm-tenor-search').onclick = runModalTenorSearch;
document.getElementById('cm-tenor-query').onkeydown = (e) => {
  if (e.key === 'Enter') {
    e.preventDefault();
    runModalTenorSearch();
  }
};

document.getElementById('cm-fetch-apple-motion').onclick = async () => {
  const m = state.modalState;
  const term = `${m.item.album || m.item.title || ''} ${m.item.artist || ''}`.trim();
  toast('Querying Apple Music Motion Artwork...');
  try {
    const builtin = window.motionCovers.lookupBuiltinMotion(m.item, false);
    const res = await invoke('get_motion_artwork', { albumId: null, term });
    const sq = res?.square || builtin;
    const tl = res?.tall || null;
    if (sq || tl) {
      m.hlsUrl = sq || tl;
      m.hlsTallUrl = tl;
      m.mode = 'hls';
      document.getElementById('cm-hls-url').value = m.hlsUrl;
      syncModalControlsUI();
      renderModalPreview();
      toast('Found official Apple Music motion artwork!');
    } else {
      toast('No official Apple Motion stream found for this release — try Video/GIF or Shader!');
    }
  } catch (e) {
    toast(`Motion lookup error: ${e}`);
  }
};

document.getElementById('cm-save').onclick = async () => {
  const m = state.modalState;
  if (!m) return;
  const isTrack = m.scope === 'track';
  const key = isTrack ? `track:${m.trackKey}` : `album:${m.albumKey}`;
  const label = isTrack ? `${m.item.title} (${m.item.artist})` : `${m.item.album || m.item.title} (${m.item.artist})`;

  try {
    let savedRule;
    if (m.mode === 'tenor') {
      if (!m.tenorUrl) {
        return toast('Pick a Tenor GIF from the grid first');
      }
      toast('Downloading & saving Tenor animated cover...');
      savedRule = await invoke('save_remote_cover_rule', {
        key,
        scope: m.scope,
        label,
        url: m.tenorUrl,
        shaderPreset: m.shaderPreset,
        shaderIntensity: m.shaderIntensity,
        glowPrimary: m.glowPrimary,
        glowSecondary: m.glowSecondary,
      });
    } else if (m.mode === 'video' && m.pickedFilePath) {
      savedRule = await invoke('assign_custom_cover_file', {
        key,
        scope: m.scope,
        label,
        filePath: m.pickedFilePath,
        shaderPreset: m.shaderPreset,
        shaderIntensity: m.shaderIntensity,
        glowPrimary: m.glowPrimary,
        glowSecondary: m.glowSecondary,
      });
    } else {
      if (m.mode === 'video' && !m.existingFilePath) {
        return toast('Please choose an MP4/WebM/GIF/APNG file first');
      }
      if (m.mode === 'hls' && !m.hlsUrl) {
        return toast('Please enter or auto-fetch an .m3u8 URL first');
      }
      savedRule = await invoke('save_cover_rule', {
        rule: {
          key,
          scope: m.scope,
          label,
          mode: m.mode,
          filePath: m.existingFilePath,
          mediaKind: m.existingMediaKind,
          hlsUrl: m.hlsUrl || null,
          hlsTallUrl: m.hlsTallUrl || null,
          shaderPreset: m.shaderPreset,
          shaderIntensity: m.shaderIntensity,
          glowPrimary: m.glowPrimary,
          glowSecondary: m.glowSecondary,
          updatedAt: 0,
        },
      });
    }
    state.store.coverRules[key] = savedRule;
    refreshSidebarBadges();
    updateNowPlayingUI();
    renderCurrentView();
    if (state.currentTrack) updateAmbientColors(state.currentTrack);
    closeCoverModal();
    toast('Animated cover saved!');
  } catch (e) {
    toast(`Save error: ${e}`);
  }
};

document.getElementById('cm-remove-rule').onclick = async () => {
  const m = state.modalState;
  if (!m) return;
  const key = m.scope === 'track' ? `track:${m.trackKey}` : `album:${m.albumKey}`;
  try {
    await invoke('delete_cover_rule', { key });
    delete state.store.coverRules[key];
    refreshSidebarBadges();
    updateNowPlayingUI();
    renderCurrentView();
    closeCoverModal();
    toast('Reset cover to default');
  } catch (e) {
    toast(`Reset error: ${e}`);
  }
};

// Login Modal Controls (Apple Music + Spotify)
let activeLoginService = 'apple';

function syncLoginModalSpotifyState() {
  const sp = state.store.spotifySession || {};
  const isSp = !!(sp.hasSpotifyAuth && sp.accessToken);
  const cidInput = document.getElementById('lm-sp-client-id');
  const tokInput = document.getElementById('lm-sp-token');
  const statusEl = document.getElementById('lm-sp-status-text');
  const spLogout = document.getElementById('lm-sp-logout');
  if (cidInput) cidInput.value = sp.clientId || '';
  if (tokInput) tokInput.value = sp.accessToken || '';
  if (statusEl) {
    statusEl.textContent = isSp
      ? `Connected as ${sp.userName || 'Spotify User'} • ${(sp.country || 'US').toUpperCase()} • ${(sp.product || 'free').toUpperCase()}`
      : 'Not connected to Spotify';
  }
  if (spLogout) spLogout.style.display = activeLoginService === 'spotify' && isSp ? 'inline-block' : 'none';
}

function setLoginModalService(svc) {
  activeLoginService = svc === 'spotify' ? 'spotify' : 'apple';
  document.querySelectorAll('#lm-service-tabs button').forEach((b) => {
    b.classList.toggle('active', b.dataset.service === activeLoginService);
  });
  document.getElementById('lm-pane-apple')?.classList.toggle('hidden', activeLoginService !== 'apple');
  document.getElementById('lm-pane-spotify')?.classList.toggle('hidden', activeLoginService !== 'spotify');

  const sess = state.store.session || {};
  const isApple = !!(sess.hasMusickitAuth && sess.musicUserToken);
  const sp = state.store.spotifySession || {};
  const isSp = !!(sp.hasSpotifyAuth && sp.accessToken);

  document.getElementById('lm-logout').style.display = activeLoginService === 'apple' && isApple ? 'inline-block' : 'none';
  document.getElementById('lm-sp-logout').style.display = activeLoginService === 'spotify' && isSp ? 'inline-block' : 'none';
  document.getElementById('lm-login-btn').style.display = activeLoginService === 'apple' ? 'inline-flex' : 'none';
}

function openLoginModal(triggerEl = null, defaultService = 'apple') {
  const sess = state.store.session || {};
  const isAuth = !!(sess.hasMusickitAuth && sess.musicUserToken);
  document.getElementById('lm-username').value = sess.userName || 'lucaciu';
  document.getElementById('lm-token').value = sess.musicUserToken || '';
  document.getElementById('lm-status-text').textContent = state.appleAuthExpired
    ? 'Session expired (HTTP 403) — click 1-Click Sign In below or paste a fresh token'
    : isAuth
      ? `Signed in as ${sess.userName || 'Apple Music'} • Storefront: ${(sess.storefront || 'us').toUpperCase()}`
      : 'Not signed in — use 1-Click Sign In or paste your music-user-token';
  document.getElementById('lm-sync-cloud').classList.toggle('hidden', !isAuth);
  syncLoginModalSpotifyState();
  setLoginModalService(defaultService);
  loginModalCtrl.open(triggerEl);
}

function closeLoginModal() {
  loginModalCtrl.close();
}

document.querySelectorAll('#lm-service-tabs button').forEach((b) => {
  b.onclick = () => setLoginModalService(b.dataset.service);
});

document.getElementById('lm-sp-copy-redirect')?.addEventListener('click', () => {
  navigator.clipboard?.writeText('http://127.0.0.1:43821/callback').catch(() => {});
  toast('Copied Redirect URI');
});

document.getElementById('lm-sp-oauth-btn')?.addEventListener('click', async () => {
  const cid = document.getElementById('lm-sp-client-id')?.value.trim() || '';
  if (!cid) return toast('Enter your Spotify App Client ID first');
  try {
    toast('Opening Spotify sign-in window...');
    await invoke('start_spotify_oauth_login', { clientId: cid });
  } catch (e) {
    toast(`Spotify login error: ${e}`);
  }
});

document.getElementById('lm-sp-token-btn')?.addEventListener('click', async () => {
  const tok = document.getElementById('lm-sp-token')?.value.trim() || '';
  const cid = document.getElementById('lm-sp-client-id')?.value.trim() || '';
  if (!tok) return toast('Paste a Spotify OAuth access token');
  const btn = document.getElementById('lm-sp-token-btn');
  btn.disabled = true;
  try {
    state.store.spotifySession = await invoke('login_spotify_with_token', {
      accessToken: tok,
      clientId: cid || null,
    });
    updateAccountUI();
    syncLoginModalSpotifyState();
    await loadSpotifyAccountData();
    closeLoginModal();
    toast(`Spotify connected as ${state.store.spotifySession.userName}`);
  } catch (e) {
    toast(`Spotify auth failed: ${e}`);
  } finally {
    btn.disabled = false;
  }
});

document.getElementById('lm-sp-logout')?.addEventListener('click', async () => {
  try {
    state.store.spotifySession = await invoke('logout_spotify');
    state.spotifyPlaylists = [];
    state.spotifyAlbums = [];
    state.spotifyRecent = [];
    state.spotifySavedTracks = [];
    if (state.spotifyPlayer) {
      state.spotifyPlayer.disconnect();
      state.spotifyPlayer = null;
    }
    state.spotifyDeviceId = null;
    updateAccountUI();
    refreshSidebarBadges();
    renderCurrentView();
    closeLoginModal();
    toast('Signed out of Spotify');
  } catch (e) {
    toast(`Spotify sign out error: ${e}`);
  }
});

document.getElementById('cover-modal').addEventListener('pointerdown', (e) => {
  if (e.target.id === 'cover-modal') closeCoverModal();
});
document.getElementById('login-modal').addEventListener('pointerdown', (e) => {
  if (e.target.id === 'login-modal') closeLoginModal();
});

document.getElementById('btn-account-pill').onclick = (e) => openLoginModal(e.currentTarget);
document.getElementById('lm-close').onclick = closeLoginModal;
document.getElementById('lm-cancel').onclick = closeLoginModal;
document.getElementById('lm-open-web').onclick = () => {
  toast('Opening Apple Music sign-in window...');
  invoke('open_apple_login_window').catch((e) => toast(`Login window error: ${e}`));
};

document.getElementById('lm-login-btn').onclick = async () => {
  const token = document.getElementById('lm-token').value.trim();
  const userName = document.getElementById('lm-username').value.trim();
  if (!token) return toast('Please paste your Apple Music user token');
  const btn = document.getElementById('lm-login-btn');
  btn.disabled = true;
  btn.textContent = 'Verifying...';
  try {
    const sess = await invoke('login_with_token', { token, userName: userName || null });
    state.store.session = sess;
    state.appleAuthExpired = false;
    updateAccountUI();
    closeLoginModal();
    toast(`Signed in! Storefront: ${sess.storefront.toUpperCase()}`);
    await loadAppleAccountData();
  } catch (e) {
    toast(`Login failed: ${e}`);
  } finally {
    btn.disabled = false;
    btn.textContent = 'Verify & Sign In';
  }
};

document.getElementById('lm-logout').onclick = async () => {
  try {
    state.store.session = await invoke('logout_apple');
    state.applePlaylists = [];
    state.appleAlbums = [];
    state.appleRecent = [];
    state.musicKit = null;
    updateAccountUI();
    refreshSidebarBadges();
    renderCurrentView();
    closeLoginModal();
    toast('Signed out of Apple Music');
  } catch (e) {
    toast(`Logout error: ${e}`);
  }
};

document.getElementById('lm-sync-cloud').onclick = async () => {
  toast('Syncing Apple Music Cloud Library songs...');
  try {
    const songs = await invoke('get_apple_library_songs');
    state.store.tracks = (await invoke('get_bootstrap_state')).tracks;
    refreshSidebarBadges();
    renderCurrentView();
    toast(`Synced ${songs.length} cloud songs into your library!`);
  } catch (e) {
    toast(`Cloud sync error: ${e}`);
  }
};

if (IS_MAC_PLATFORM) {
  document.body.classList.add('platform-mac');
  const kbdEl = document.querySelector('.search-box kbd');
  if (kbdEl) kbdEl.textContent = '⌘K';
}

bootstrap();
