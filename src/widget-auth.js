// Runs INSIDE the embedded SC widget's iframe (w.soundcloud.com), which is a
// different origin from soundcloud.com -- so this is the only place that can
// see whether the widget currently holds a valid OAuth token.
//
// Why this exists: the embed player is a separate OAuth application from the
// soundcloud.com session, its access token lasts exactly one hour (verified:
// the JWT's exp - iat = 3600), and it stores no refresh token, so it cannot
// renew silently. Once it lapses, the widget still renders its Like button
// looking exactly as it does when you simply haven't liked the track -- so
// clicking it appears to do nothing except trigger a re-authorisation prompt.
// Here we detect that state and swap those buttons for a clear "disconnected"
// indicator (styling lives in widget-theme.css).
//
// PRIVACY: the stored blob also contains the bearer token itself plus personal
// data (email, date of birth, subscription tier). Nothing is read out of it
// except the token's `exp` claim, nothing is sent anywhere -- no postMessage,
// no storage writes -- and nothing is logged.
(function () {
  'use strict';

  // The manifest injects this script (and widget-theme.css) into EVERY
  // w.soundcloud.com frame, including SoundCloud players embedded on other
  // websites. Only our own player carries this query parameter (added in
  // widget-bridge.js's buildSrc), so everything below is skipped for other embeds.
  // Read once at document_start, before the widget can rewrite its own URL;
  // later widget.load() calls happen inside this same document.
  const EMBED_MARKER = 'sc_filter_embed';
  const THEMED_CLASS = 'sc-filter-themed';
  if (!new URLSearchParams(location.search).has(EMBED_MARKER)) return;
  // widget-theme.css scopes every rule to this class.
  document.documentElement.classList.add(THEMED_CLASS);

  const AUTH_KEY = 'WIDGET::local::auth';
  const UNAUTHED_CLASS = 'sc-filter-widget-unauthed';
  const BTN_CLASS = 'sc-filter-disconnected-btn';
  // The token expires on a wall-clock deadline while the page sits open, so
  // re-check periodically rather than only at load. Nothing notifies us about
  // expiry, so this stays as the baseline even with the fast poll below.
  const CHECK_INTERVAL_MS = 15000;
  // Covers the case where authorisation completes without a page load -- e.g.
  // you approve a prompt raised by the widget itself. Without it the buttons
  // take up to a full baseline interval to come back.
  const FAST_CHECK_INTERVAL_MS = 500;
  const FAST_CHECK_DURATION_MS = 30000;

  // "link-off": a chain link with a slash through it. Built with DOM calls
  // rather than an innerHTML string, which keeps AMO's linter quiet.
  const SVG_NS = 'http://www.w3.org/2000/svg';
  const ICON_PATHS = [
    'M10 13a5 5 0 0 0 7 0l2-2a5 5 0 0 0-7-7l-1 1',
    'M14 11a5 5 0 0 0-7 0l-2 2a5 5 0 0 0 7 7l1-1',
    'M3 3l18 18',
  ];

  function createIcon() {
    const svg = document.createElementNS(SVG_NS, 'svg');
    const attrs = {
      viewBox: '0 0 24 24',
      'aria-hidden': 'true',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '2',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
    };
    for (const [name, value] of Object.entries(attrs)) svg.setAttribute(name, value);
    for (const d of ICON_PATHS) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      svg.appendChild(path);
    }
    return svg;
  }

  // Three-state on purpose:
  //   true  -> token present and still valid
  //   false -> nothing stored, or stored token has expired
  //   null  -> can't tell (storage blocked, or the shape isn't what we expect)
  //
  // null must NOT be treated as disconnected. The storage key and payload are
  // private SoundCloud internals; if they change shape, failing back to "leave
  // the widget exactly as SoundCloud rendered it" degrades to today's behavior,
  // whereas guessing "disconnected" would hide working buttons.
  function isTokenValid() {
    let raw;
    try {
      raw = window.localStorage.getItem(AUTH_KEY);
    } catch (e) {
      return null; // storage access denied (e.g. strict cookie blocking)
    }
    if (raw == null) return false; // never authorised
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      return null;
    }
    if (!parsed || typeof parsed !== 'object') return null;
    // Verified signed-out shape: SoundCloud leaves the key behind holding an
    // empty object. That's a definite "no session", not an unreadable blob.
    if (Object.keys(parsed).length === 0) return false;
    // Populated but with no oauth_token at all is a shape we don't recognise --
    // more likely SoundCloud changed the format than a real signed-out state,
    // and guessing "disconnected" there would hide buttons that work.
    if (!('oauth_token' in parsed)) return null;
    const token = parsed.oauth_token;
    if (!token) return false;
    const parts = String(token).split('.');
    if (parts.length !== 3) return null; // not a JWT
    let exp;
    try {
      // base64url -> base64 before decoding.
      const json = atob(parts[1].replace(/-/g, '+').replace(/_/g, '/'));
      exp = JSON.parse(json).exp;
    } catch (e) {
      return null;
    }
    if (typeof exp !== 'number') return null;
    return exp * 1000 > Date.now();
  }

  // SoundCloud groups the widget's action buttons (Like, Buy, ...) in here.
  function getButtonGroup() {
    return document.querySelector('.soundHeader__buttons');
  }

  function ensureButton() {
    const group = getButtonGroup();
    if (!group || group.querySelector('.' + BTN_CLASS)) return;

    const btn = document.createElement('button');
    btn.type = 'button';
    // Borrows SoundCloud's own button classes so it picks up their sizing and
    // our dark-theme .sc-button rules, keeping it visually identical to the
    // buttons it replaces.
    btn.className = 'sc-button sc-button-small ' + BTN_CLASS;
    btn.title = 'Not connected to SoundCloud — click to connect (this also likes the current track).';
    btn.setAttribute('aria-label', 'Not connected to SoundCloud — click to connect');
    btn.appendChild(createIcon());

    // Forwards the click to the widget's own Like button (hidden, not removed),
    // which is what raises SoundCloud's authorise prompt. Only ever targets a
    // like-ish control -- never Buy, which would open an external store.
    //
    // Note this DOES like the current track as a side effect: authorisation can
    // only be triggered by a real user action inside the widget, and every
    // action it offers changes something on the account. Reloading the widget
    // was tried instead and does not authorise at all (it mints no token on
    // load), and an API call can't raise the prompt -- only a navigation to
    // secure.soundcloud.com/authorize does, which the widget initiates itself.
    // The tooltip above states the side effect so it isn't a surprise.
    btn.addEventListener('click', () => {
      const candidates = Array.from(group.children);
      const like = candidates.find(
        (el) => el !== btn && typeof el.className === 'string' && /like|favorite/i.test(el.className)
      );
      if (like && typeof like.click === 'function') like.click();
      // Authorisation completes without a page load here, so watch closely for
      // the result instead of waiting for the next baseline check.
      startFastPolling();
    });

    group.appendChild(btn);
  }

  function apply() {
    const state = isTokenValid();
    // Only an explicit `false` flips the UI; `null` leaves everything alone.
    const disconnected = state === false;
    document.documentElement.classList.toggle(UNAUTHED_CLASS, disconnected);
    if (disconnected) ensureButton();
    return disconnected;
  }

  let fastTimer = null;
  let fastStopTimer = null;

  function stopFastPolling() {
    if (fastTimer !== null) {
      clearInterval(fastTimer);
      fastTimer = null;
    }
    if (fastStopTimer !== null) {
      clearTimeout(fastStopTimer);
      fastStopTimer = null;
    }
  }

  function startFastPolling() {
    // Restart cleanly if the button is clicked again mid-window, rather than
    // stacking a second interval on top of the first.
    stopFastPolling();
    fastTimer = setInterval(() => {
      // Stops as soon as we're connected -- no reason to keep polling once the
      // thing we were waiting for has happened.
      if (apply() === false) stopFastPolling();
    }, FAST_CHECK_INTERVAL_MS);
    // Hard stop, so an abandoned or failed authorisation can't leave a 500ms
    // timer running for the life of the page.
    fastStopTimer = setTimeout(stopFastPolling, FAST_CHECK_DURATION_MS);
  }

  apply();

  // This script runs at document_start, so the button group usually doesn't
  // exist yet -- and the widget re-renders its header as tracks change. Watch
  // for that instead of assuming a single static DOM.
  if (document.documentElement) {
    new MutationObserver(() => {
      if (document.documentElement.classList.contains(UNAUTHED_CLASS)) ensureButton();
    }).observe(document.documentElement, { childList: true, subtree: true });
  }

  setInterval(apply, CHECK_INTERVAL_MS);
})();
