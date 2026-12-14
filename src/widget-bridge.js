// Runs in soundcloud.com's MAIN world (see "world": "MAIN" in manifest.json),
// not in the isolated content-script world content.js lives in.
//
// Playback uses SoundCloud's official Widget API (SC.Widget):
// https://developers.soundcloud.com/docs/api/html5-widget
// That API is a remote script (w.soundcloud.com/player/api.js) that can't be
// bundled, and an isolated content script can't use page globals like
// window.SC. So this small bridge lives in the page's own world, loads the API
// on first use exactly as any site embedding a SoundCloud player would, and
// drives a single iframe plus one SC.Widget instance for the whole page.
//
// content.js talks to it only through window.postMessage:
//   in:  { target: 'sc-filter-widget-bridge', type: 'load' | 'toggle' | 'pause' | 'volume', url?, volume? }
//   out: { source: 'sc-filter-widget-bridge', type: 'ready' | 'play' | 'pause' | 'finish' | 'error', payload? }
//
// Before this was a file of its own, content.js injected the same code as an
// inline <script> element. A main-world content script doesn't depend on the
// page's content security policy allowing that, and can be linted normally.
(function () {
  'use strict';

  // Both must match the constants of the same names in content.js.
  const WIDGET_BRIDGE_TARGET = 'sc-filter-widget-bridge';
  // Query parameter that marks the iframe as ours. widget-auth.js and
  // widget-theme.css match every w.soundcloud.com frame in the browser,
  // including embeds on other websites, so they only act when it is present.
  // Must also match EMBED_MARKER in widget-auth.js.
  const WIDGET_EMBED_MARKER = 'sc_filter_embed';

  // Guards against a second copy (e.g. the add-on reloaded during development)
  // answering every message twice.
  if (window.__scFilterWidgetBridge) return;
  window.__scFilterWidgetBridge = true;

  // Shared with every widget.load() call below, not just the very first
  // iframe embed: SC's load(url, options) does NOT inherit display settings
  // from the original embed URL, it resets anything left unspecified to the
  // widget's own defaults (artwork/user/like/buy all shown). Without repeating
  // these on every load, track 1 (built via buildSrc) looked different from
  // every track after it.
  const WIDGET_DISPLAY_OPTS = {
    auto_play: true,
    visual: false,
    show_artwork: true,
    show_user: true,
    show_comments: false,
    show_reposts: false,
    show_teaser: false,
    sharing: false,
    download: false,
    buying: true,
    liking: true,
  };

  let widget = null;
  // 0-100. Remembered so it can be applied once the widget exists and again
  // after each load, rather than relying on the widget to keep it.
  let volume = 100;

  function applyVolume() {
    if (widget) widget.setVolume(volume);
  }

  function takeVolume(value) {
    const n = Number(value);
    if (Number.isFinite(n)) volume = Math.min(100, Math.max(0, n));
  }

  function ensureSdkLoaded() {
    return new Promise((resolve, reject) => {
      if (window.SC && window.SC.Widget) return resolve();
      const s = document.createElement('script');
      s.src = 'https://w.soundcloud.com/player/api.js';
      s.onload = () => resolve();
      s.onerror = () => reject(new Error('failed to load SC widget API script'));
      document.head.appendChild(s);
    });
  }

  function buildSrc(trackUrl) {
    const params = new URLSearchParams({ url: trackUrl });
    Object.entries(WIDGET_DISPLAY_OPTS).forEach(([key, value]) => {
      params.set(key, String(value));
    });
    params.set(WIDGET_EMBED_MARKER, '1');
    return 'https://w.soundcloud.com/player/?' + params.toString();
  }

  function post(type, payload) {
    window.postMessage({ source: WIDGET_BRIDGE_TARGET, type, payload }, '*');
  }

  async function createWidget(trackUrl) {
    await ensureSdkLoaded();
    const iframe = document.createElement('iframe');
    iframe.id = 'sc-filter-widget-iframe';
    iframe.setAttribute('allow', 'autoplay');
    // Sized like a normal compact SC embed. Both worlds share the same DOM, so
    // the container content.js rendered can be found by id.
    iframe.style.cssText = 'width:100%;height:120px;border:0;display:block;';
    iframe.src = buildSrc(trackUrl);
    const container = document.getElementById('sc-filter-embedded-player') || document.body;
    container.appendChild(iframe);
    widget = window.SC.Widget(iframe);
    widget.bind(window.SC.Widget.Events.READY, () => {
      applyVolume();
      post('ready');
    });
    widget.bind(window.SC.Widget.Events.PLAY, () => {
      applyVolume();
      post('play');
    });
    widget.bind(window.SC.Widget.Events.PAUSE, () => post('pause'));
    widget.bind(window.SC.Widget.Events.FINISH, () => post('finish'));
    widget.bind(window.SC.Widget.Events.ERROR, () => post('error'));
  }

  window.addEventListener('message', async (event) => {
    if (event.source !== window) return;
    const data = event.data;
    if (!data || data.target !== WIDGET_BRIDGE_TARGET) return;
    try {
      if (data.type === 'load') {
        if (data.volume != null) takeVolume(data.volume);
        if (!widget) await createWidget(data.url);
        else widget.load(data.url, { ...WIDGET_DISPLAY_OPTS });
      } else if (data.type === 'toggle') {
        if (widget) widget.toggle();
      } else if (data.type === 'pause') {
        if (widget) widget.pause();
      } else if (data.type === 'volume') {
        takeVolume(data.volume);
        applyVolume();
      }
    } catch (e) {
      post('error', { message: e.message });
    }
  });
})();
