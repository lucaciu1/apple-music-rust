/**
 * Animated Cover Resolver & Renderer
 * Supports:
 * 1. Custom MP4 / WebM / MOV / GIF / WebP / APNG assigned per track or album
 * 2. Apple Music HLS (.m3u8) motion artwork via Hls.js (curated + dynamic editorialVideo)
 * 3. Real-time Audio-Reactive Shader Covers (CoverShaderEngine)
 */
const BUILTIN_APPLE_MOTION = {
  'whole lotta red': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/de/fa/fb/defafb09-63ec-b88f-ad8a-b799bc7d477a/P359419592_default.m3u8',
  },
  'after hours': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/21/67/52/21675282-f02b-b806-f98b-ecda247e8720/P359475928_default.m3u8',
  },
  'a great chaos': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/f4/df/60/f4df609c-a24b-f06c-d9b9-4c4dafe9c668/P631148987_default.m3u8',
    tall: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic116/v4/af/23/ef/af23ef77-53ea-60bd-3089-f253f7df70af/P631148582_default.m3u8',
  },
  '2093': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSVideo122/v4/8b/7c/dd/8b7cddff-22b6-9be5-7d71-8a16f1149204/P806118279_default.m3u8',
    tall: 'https://mvod.itunes.apple.com/itunes-assets/HLSVideo122/v4/f4/3f/be/f43fbe42-a069-7f86-f700-8b642489f3e7/P806071330_default.m3u8',
  },
  'utopia': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic116/v4/7d/62/ab/7d62ab9b-3d87-5ce6-3076-76beef4a1d1a/P606895970_default.m3u8',
  },
  'dawn fm': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic112/v4/35/7f/54/357f54ab-ed9f-4540-b900-3c620c1655f2/P471842481_default.m3u8',
  },
  'one of wun': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSVideo221/v4/cf/ff/9d/cfff9d58-a215-d358-e946-65b6e3910bcb/P857663024_default.m3u8',
  },
  '1989': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic126/v4/92/2b/de/922bde39-6dc2-8c09-1172-4a405cbc68a1/P637795736_default.m3u8',
  },
  'rap life': {
    square: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic211/v4/c5/3d/da/c53ddaa6-cfda-c87b-aa0b-33c9fc18501e/P631070566_default.m3u8',
    tall: 'https://mvod.itunes.apple.com/itunes-assets/HLSMusic211/v4/c5/3d/da/c53ddaa6-cfda-c87b-aa0b-33c9fc18501e/P631070566_default.m3u8',
  },
};

function toFileSrc(path) {
  if (!path) return '';
  if (path.startsWith('http://') || path.startsWith('https://') || path.startsWith('blob:')) {
    return path;
  }
  try {
    if (window.__TAURI__?.core?.convertFileSrc) {
      return window.__TAURI__.core.convertFileSrc(path);
    }
  } catch (_) {}
  return path;
}

class MotionCoverManager {
  constructor() {
    this.hlsMap = new WeakMap();
    this.dynamicMotionCache = new Map();
    this.pendingAutoTargets = new WeakMap();
    this.autoResolveObserver = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          for (const e of entries) {
            if (!e.isIntersecting) continue;
            const job = this.pendingAutoTargets.get(e.target);
            if (job) {
              this.pendingAutoTargets.delete(e.target);
              this.autoResolveObserver.unobserve(e.target);
              job();
            }
          }
        }, { rootMargin: '160px' })
      : null;
    this.activeGridVideos = new Set();
    this.maxGridVideos = 2;
    this.videoObserver = typeof IntersectionObserver !== 'undefined'
      ? new IntersectionObserver((entries) => {
          for (const e of entries) {
            const v = e.target;
            if (!v || !v.src) continue;
            const isShowcase = !!v.closest('#mini-cover-slot, #fs-cover-slot, #fs-showcase-art-wrap, #hero-art-slot, #detail-cover-slot, #cm-preview-slot, #amp-cover-slot');
            if (e.isIntersecting && !document.hidden) {
              if (isShowcase || this.activeGridVideos.size < this.maxGridVideos || this.activeGridVideos.has(v)) {
                if (!isShowcase) this.activeGridVideos.add(v);
                v.play().catch(() => {});
              } else {
                v.pause();
              }
            } else {
              this.activeGridVideos.delete(v);
              v.pause();
            }
          }
        }, { rootMargin: '100px' })
      : null;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        document.querySelectorAll('video.cover-layer-video').forEach((v) => {
          if (document.hidden) {
            v.pause();
          } else if (v.isConnected && v.src) {
            const isShowcase = !!v.closest('#mini-cover-slot, #fs-cover-slot, #fs-showcase-art-wrap, #hero-art-slot, #detail-cover-slot, #cm-preview-slot, #amp-cover-slot');
            if (isShowcase || this.activeGridVideos.has(v)) v.play().catch(() => {});
          }
        });
      });
    }
  }

  getStaticArt(item) {
    if (!item) return '';
    if (item.artworkPath) return toFileSrc(item.artworkPath);
    if (item.artworkUrl) return item.artworkUrl;
    if (item.cover) return toFileSrc(item.cover);
    return '';
  }

  resolveRule(item, store) {
    if (!item || !store) return null;
    const rules = store.coverRules || {};
    if (item.trackKey && rules[`track:${item.trackKey}`]) {
      return rules[`track:${item.trackKey}`];
    }
    if (item.albumKey && rules[`album:${item.albumKey}`]) {
      return rules[`album:${item.albumKey}`];
    }
    return null;
  }

  lookupBuiltinMotion(item, preferTall = false) {
    if (!item) return null;
    const hay = `${item.album || ''} ${item.title || ''} ${item.artist || ''}`.toLowerCase();
    for (const [k, v] of Object.entries(BUILTIN_APPLE_MOTION)) {
      if (hay.includes(k)) {
        return preferTall && v.tall ? v.tall : v.square;
      }
    }
    return null;
  }

  async resolveOnlineMotion(item, preferTall = false) {
    if (!item) return null;
    const builtin = this.lookupBuiltinMotion(item, preferTall);
    if (builtin) return builtin;

    const cacheKey = item.albumKey || item.trackKey || item.id || item.title;
    if (this.dynamicMotionCache.has(cacheKey)) {
      const cached = this.dynamicMotionCache.get(cacheKey);
      return cached ? (preferTall && cached.tall ? cached.tall : cached.square) : null;
    }

    try {
      if (window.__TAURI__?.core?.invoke) {
        const term = `${item.album || item.title || ''} ${item.artist || ''}`.trim();
        const res = await window.__TAURI__.core.invoke('get_motion_artwork', {
          albumId: null,
          term,
        });
        this.dynamicMotionCache.set(cacheKey, res || null);
        if (res) {
          return preferTall && res.tall ? res.tall : res.square;
        }
      }
    } catch (_) {}

    this.dynamicMotionCache.set(cacheKey, null);
    return null;
  }

  cleanupContainer(container) {
    if (!container) return;
    container.querySelectorAll('video').forEach((v) => this.destroyVideo(v));
    if (window.coverShaderEngine) {
      container.querySelectorAll('canvas.cover-layer-canvas').forEach((c) => {
        window.coverShaderEngine.detach(c);
      });
    }
  }

  destroyVideo(videoEl) {
    if (!videoEl) return;
    this.activeGridVideos?.delete(videoEl);
    if (this.videoObserver) this.videoObserver.unobserve(videoEl);
    const hls = this.hlsMap.get(videoEl);
    if (hls) {
      try { hls.destroy(); } catch (_) {}
      this.hlsMap.delete(videoEl);
    }
    videoEl.pause();
    videoEl.removeAttribute('src');
    videoEl.load();
    videoEl.style.display = 'none';
  }

  attachHls(videoEl, m3u8Url) {
    this.destroyVideo(videoEl);
    if (!m3u8Url) return;
    videoEl.style.display = 'block';
    videoEl.muted = true;
    videoEl.loop = true;
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    if (this.videoObserver) this.videoObserver.observe(videoEl);

    if (window.Hls && window.Hls.isSupported()) {
      const hls = new window.Hls({
        autoStartLoad: true,
        capLevelToPlayerSize: true,
        maxBufferLength: 6,
        maxMaxBufferLength: 10,
        maxBufferSize: 3 * 1000 * 1000,
      });
      hls.loadSource(m3u8Url);
      hls.attachMedia(videoEl);
      hls.on(window.Hls.Events.MANIFEST_PARSED, () => {
        videoEl.play().catch(() => {});
      });
      this.hlsMap.set(videoEl, hls);
    } else if (videoEl.canPlayType('application/vnd.apple.mpegurl')) {
      videoEl.src = m3u8Url;
      videoEl.play().catch(() => {});
    }
  }

  attachLocalVideo(videoEl, srcUrl) {
    this.destroyVideo(videoEl);
    if (!srcUrl) return;
    videoEl.style.display = 'block';
    videoEl.muted = true;
    videoEl.loop = true;
    videoEl.autoplay = true;
    videoEl.playsInline = true;
    videoEl.src = srcUrl;
    if (this.videoObserver) this.videoObserver.observe(videoEl);
    videoEl.play().catch(() => {});
  }

  /**
   * Renders a complete CoverFrame into `container` for `item`.
   * Options: { tall, showBadge, interactive, onPlay, onCustomize, forcedRule, enableShader }
   */
  renderCover(container, item, store, options = {}) {
    if (!container) return;
    const {
      tall = false,
      showBadge = true,
      interactive = false,
      onPlay = null,
      onCustomize = null,
      onAddAlbum = null,
      isInLibrary = false,
      forcedRule = null,
      enableShader = true,
    } = options;

    this.cleanupContainer(container);
    container.innerHTML = '';
    const frame = document.createElement('div');
    frame.className = `cover-frame${tall ? ' tall' : ''}`;

    const rule = forcedRule || this.resolveRule(item, store);
    const settings = store?.settings || {};
    const willAttachShader =
      (rule?.mode === 'shader' && rule.shaderPreset && rule.shaderPreset !== 'none') ||
      (!rule && enableShader && settings.audioReactiveCovers !== false && settings.defaultShaderPreset && settings.defaultShaderPreset !== 'none');

    const img = document.createElement('img');
    img.className = 'cover-layer-img';
    img.alt = item?.title || 'Cover';
    img.loading = 'lazy';
    img.decoding = 'async';
    if (willAttachShader) img.crossOrigin = 'anonymous';
    const staticArt = this.getStaticArt(item);
    if (staticArt) {
      img.src = staticArt;
    } else {
      img.style.display = 'none';
      const emptyPlaceholder = document.createElement('div');
      emptyPlaceholder.className = 'cover-empty-placeholder';
      emptyPlaceholder.setAttribute('aria-hidden', 'true');
      emptyPlaceholder.innerHTML = '<svg viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M9 18V5l12-2v13"/><circle cx="6" cy="18" r="3"/><circle cx="18" cy="16" r="3"/></svg>';
      frame.appendChild(emptyPlaceholder);
    }

    frame.appendChild(img);

    let video = null;
    const ensureVideo = () => {
      if (!video) {
        video = document.createElement('video');
        video.className = 'cover-layer-video';
        video.style.display = 'none';
        frame.insertBefore(video, img.nextSibling);
      }
      return video;
    };

    let canvas = null;
    if (willAttachShader) {
      canvas = document.createElement('canvas');
      canvas.className = 'cover-layer-canvas';
      frame.appendChild(canvas);
    }

    let badgeText = null;
    let badgeKind = '';

    if (rule) {
      if (rule.mode === 'video' && rule.filePath) {
        const assetSrc = toFileSrc(rule.filePath);
        if (rule.mediaKind === 'image') {
          img.style.display = 'block';
          img.src = assetSrc;
          badgeText = 'GIF/ANIM';
          badgeKind = 'video';
        } else {
          this.attachLocalVideo(ensureVideo(), assetSrc);
          badgeText = 'CUSTOM VIDEO';
          badgeKind = 'video';
        }
      } else if (rule.mode === 'hls' && (rule.hlsUrl || rule.hlsTallUrl)) {
        const m3u8 = tall && rule.hlsTallUrl ? rule.hlsTallUrl : (rule.hlsUrl || rule.hlsTallUrl);
        this.attachHls(ensureVideo(), m3u8);
        badgeText = 'APPLE MOTION';
        badgeKind = 'hls';
      } else if (rule.mode === 'shader' && rule.shaderPreset && rule.shaderPreset !== 'none') {
        window.coverShaderEngine.attach(
          canvas,
          img,
          rule.shaderPreset,
          rule.shaderIntensity || 1.0,
          rule.glowPrimary || '#fa243c',
          rule.glowSecondary || '#7c3aed'
        );
        badgeText = 'SHADER';
        badgeKind = 'shader';
      }
    } else {
      // Check built-in Apple Motion catalog automatically if enabled
      const builtinHls = settings.autoAppleMotion !== false
        ? this.lookupBuiltinMotion(item, tall)
        : null;
      if (builtinHls) {
        this.attachHls(ensureVideo(), builtinHls);
        badgeText = 'APPLE MOTION';
        badgeKind = 'hls';
      } else {
        if (enableShader && settings.audioReactiveCovers !== false && settings.defaultShaderPreset && settings.defaultShaderPreset !== 'none') {
          // Subtle default shader only on main/featured/fullscreen slots when requested
          window.coverShaderEngine.attach(
            canvas,
            img,
            settings.defaultShaderPreset,
            0.75,
            '#fa243c',
            '#6d28d9'
          );
        }

        const allowAuto = !forcedRule && options.autoFallback !== false && settings.autoAppleMotion !== false;
        if (allowAuto) {
          const triggerAutoResolve = async () => {
            if (!frame.isConnected) return;
            const m3u8 = await this.resolveOnlineMotion(item, tall);
            if (m3u8 && frame.isConnected) {
              if (canvas && window.coverShaderEngine) {
                window.coverShaderEngine.detach(canvas);
                canvas.remove();
              }
              this.attachHls(ensureVideo(), m3u8);
              if (showBadge && !frame.querySelector('.cover-badge')) {
                const b = document.createElement('span');
                b.className = 'cover-badge hls';
                b.textContent = 'APPLE MOTION';
                frame.appendChild(b);
              }
            }
          };

          if (this.autoResolveObserver) {
            this.pendingAutoTargets.set(frame, triggerAutoResolve);
            this.autoResolveObserver.observe(frame);
          } else {
            triggerAutoResolve();
          }
        }
      }
    }

    if (showBadge && badgeText) {
      const badge = document.createElement('span');
      badge.className = `cover-badge ${badgeKind}`;
      badge.textContent = badgeText;
      frame.appendChild(badge);
    }

    if (interactive) {
      const overlay = document.createElement('div');
      overlay.className = 'cover-hover-actions';

      const playBtn = document.createElement('button');
      playBtn.className = 'cover-play-fab';
      playBtn.title = 'Play';
      playBtn.innerHTML = '▶';
      playBtn.onclick = (e) => {
        e.stopPropagation();
        if (onPlay) onPlay();
      };

      const rightGroup = document.createElement('div');
      rightGroup.className = 'cover-actions-right';

      if (onAddAlbum) {
        const addBtn = document.createElement('button');
        addBtn.className = `cover-add-fab${isInLibrary ? ' added' : ''}`;
        addBtn.title = isInLibrary ? 'Album in Library' : 'Add Album to Library';
        addBtn.textContent = isInLibrary ? '✓' : '+ Library';
        addBtn.onclick = (e) => {
          e.stopPropagation();
          onAddAlbum(addBtn);
        };
        rightGroup.appendChild(addBtn);
      }

      const editBtn = document.createElement('button');
      editBtn.className = 'cover-edit-fab';
      editBtn.title = 'Add or Edit Animated Cover';
      editBtn.textContent = 'Cover';
      editBtn.onclick = (e) => {
        e.stopPropagation();
        if (onCustomize) onCustomize();
      };

      rightGroup.appendChild(editBtn);
      overlay.appendChild(playBtn);
      overlay.appendChild(rightGroup);
      frame.appendChild(overlay);
    }

    container.appendChild(frame);
  }
}

window.motionCovers = new MotionCoverManager();
window.toFileSrc = toFileSrc;
