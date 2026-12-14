// SoundCloud Custom Feed
// Adds a "Custom Feed" nav entry between "Feed" and "Library" that opens a
// full-page view for filtering tracks liked by the profiles you follow
// (AND/OR), then playing them inline or saving them as a private playlist.
//
// Filters cover the posted date, like and play counts, duration, free text and
// genre/tag text, and can be stored as named presets. Playback runs through
// SoundCloud's official Widget API via widget-bridge.js, a main-world content
// script (see the "inline playback" section), and all data comes from api-v2
// using the logged-in session plus a client_id scraped from SoundCloud's own
// JS bundles.

(function () {
  'use strict';

  const STORAGE_KEYS = {
    CLIENT_ID: 'sc_filter_client_id',
    FOLLOWINGS: 'sc_filter_followings_cache',
    LIKES_PREFIX: 'sc_filter_likes_cache_',
    PRESETS: 'sc_filter_presets',
    PROFILE_PRESETS: 'sc_filter_profile_presets',
    VOLUME: 'sc_filter_volume',
  };

  const FOLLOWINGS_TTL_MS = 60 * 60 * 1000; // 1 hour
  const LIKES_TTL_MS = 15 * 60 * 1000; // 15 minutes
  // Backstop only. SoundCloud rotates this key rarely (months), and a rotation
  // is normally caught by the failure path in apiRequest() below -- this just
  // stops a long-lived profile from holding a dead key indefinitely if that
  // path never happens to fire.
  const CLIENT_ID_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

  // ---------------------------------------------------------------------
  // client_id + api-v2 wrapper
  // ---------------------------------------------------------------------
  let cachedClientId = null;
  // Re-scraping means downloading SoundCloud's homepage and then its JS bundles
  // (several MB) to hunt for the key, so it's allowed at most once per page
  // load. Without this, any repeated failure -- most likely an expired
  // oauth_token rather than a bad client_id -- would trigger that download over
  // and over while still not fixing anything.
  let clientIdRescrapedThisSession = false;

  async function getClientId(forceRefresh = false) {
    if (forceRefresh) {
      if (clientIdRescrapedThisSession) return cachedClientId;
      clientIdRescrapedThisSession = true;
    }
    if (cachedClientId && !forceRefresh) return cachedClientId;
    if (!forceRefresh) {
      const stored = await storageGet(STORAGE_KEYS.CLIENT_ID);
      // The stored timestamp was written but never read, so a rotated key could
      // sit here forever. Treat anything older than the TTL as absent and fall
      // through to a fresh scrape.
      const fresh = stored && stored.ts && Date.now() - stored.ts < CLIENT_ID_TTL_MS;
      if (stored && stored.value && fresh) {
        cachedClientId = stored.value;
        return cachedClientId;
      }
    }
    const homepage = await fetch('https://soundcloud.com/', { credentials: 'include' }).then((r) => r.text());
    const scriptUrls = [...homepage.matchAll(/src="(https:\/\/a-v2\.sndcdn\.com\/assets\/[^"]+\.js)"/g)].map((m) => m[1]);
    for (const url of scriptUrls) {
      try {
        const js = await fetch(url).then((r) => r.text());
        const match = js.match(/client_id\s*[:=]\s*"([a-zA-Z0-9]{32})"/);
        if (match) {
          cachedClientId = match[1];
          await storageSet(STORAGE_KEYS.CLIENT_ID, { value: cachedClientId, ts: Date.now() });
          return cachedClientId;
        }
      } catch (e) {
        // try next script bundle
      }
    }
    throw new Error('Could not extract client_id from SoundCloud assets');
  }

  // Your account's api-v2 access token, read from the `oauth_token` cookie
  // soundcloud.com sets (readable from page/content-script JS -- verified
  // present in document.cookie). Returns null when absent, e.g. signed out.
  //
  // Needed because api-v2 rejects account-scoped endpoints with 401 unless the
  // request carries `Authorization: OAuth <token>`; a session cookie plus
  // client_id is not enough. Confirmed empirically: with cookies + client_id
  // alone, /me returns 401 while public reads like /users/{id} and
  // /users/{id}/followings return 200. SoundCloud's own requests send this
  // header too (seen in a HAR capture of its playlist-create call).
  function getOAuthToken() {
    const match = /(?:^|;\s*)oauth_token=([^;]+)/.exec(document.cookie || '');
    if (!match) return null;
    try {
      return decodeURIComponent(match[1]);
    } catch (e) {
      return match[1]; // not percent-encoded
    }
  }

  async function apiRequest(path, options = {}, retry = true) {
    const clientId = await getClientId();
    const url = path.startsWith('http') ? new URL(path) : new URL(`https://api-v2.soundcloud.com${path}`);
    if (!url.searchParams.has('client_id')) url.searchParams.set('client_id', clientId);
    // Read per-request rather than cached: the cookie is rotated periodically,
    // and a stale value would 401 for the rest of the session.
    const token = getOAuthToken();
    const authHeader = token ? { Authorization: `OAuth ${token}` } : {};
    const res = await fetch(url.toString(), {
      credentials: 'include',
      method: options.method || 'GET',
      // options.headers last so a caller can still override anything here.
      headers: { Accept: 'application/json', ...authHeader, ...(options.headers || {}) },
      body: options.body,
    });
    // Self-healing path for a rotated client_id: refresh it and try once more.
    // 403 is covered as well as 401 because it isn't confirmed which of the two
    // api-v2 returns for an invalid key, and guessing wrong would mean no
    // recovery at all. getClientId() rate-limits itself to one re-scrape per
    // page load, so this stays cheap even when the real cause is something else
    // entirely (an expired oauth_token is now the likelier reason for a 401).
    // Once that re-scrape has been used, a retry would only repeat the same
    // request with the same key, so later 401/403s (e.g. a DataDome block)
    // are returned straight away instead of costing a second request.
    if ((res.status === 401 || res.status === 403) && retry && !clientIdRescrapedThisSession) {
      await getClientId(true);
      return apiRequest(path, options, false);
    }
    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch (e) {
      // non-JSON response, leave json null
    }
    return { status: res.status, ok: res.ok, json, raw: text };
  }

  function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  async function fetchAllPages(initialPath, { maxPages = 40, delayMs = 150 } = {}) {
    let items = [];
    let nextUrl = initialPath;
    let page = 0;
    while (nextUrl && page < maxPages) {
      const r = await apiRequest(nextUrl);
      if (!r.ok) throw new Error(`Request failed (${r.status}) for ${nextUrl}`);
      const collection = (r.json && r.json.collection) || [];
      items = items.concat(collection);
      nextUrl = (r.json && r.json.next_href) || null;
      page++;
      if (nextUrl) await sleep(delayMs);
    }
    return items;
  }

  // ---------------------------------------------------------------------
  // storage helpers
  // ---------------------------------------------------------------------
  function storageGet(key) {
    return browser.storage.local.get(key).then((r) => r[key]);
  }
  function storageSet(key, value) {
    return browser.storage.local.set({ [key]: value });
  }

  // Wipes every cached likes payload on page load.
  //
  // Each loaded profile gets its own entry holding the RAW API objects (full
  // track plus nested user), and nothing ever removed them: the TTL below only
  // decides whether to refetch and then overwrites in place, so entries for
  // profiles you stopped selecting months ago stayed on disk forever. Across
  // dozens of followings that adds up to a lot of permanently-resident storage.
  //
  // Clearing at load bounds the cache to a single browsing session. The TTL
  // still does its job within that session, so repeatedly hitting "Load tracks"
  // doesn't refetch -- only the first load after a page load does.
  //
  // Deliberately scoped to the likes prefix: followings, presets and the
  // client_id are small, long-lived, and cheap to keep.
  async function clearLikesCache() {
    try {
      const all = await browser.storage.local.get(null);
      const staleKeys = Object.keys(all).filter((k) => k.startsWith(STORAGE_KEYS.LIKES_PREFIX));
      if (staleKeys.length) await browser.storage.local.remove(staleKeys);
    } catch (e) {
      // Non-fatal: a failed cleanup only means the cache survives this session.
    }
  }

  // ---------------------------------------------------------------------
  // data functions
  // ---------------------------------------------------------------------
  async function getMe() {
    const r = await apiRequest('/me');
    // 401 here almost always means the oauth_token cookie is missing or stale
    // rather than something being wrong with the request, so say so -- the
    // generic "status 401" sent us on a long detour once already.
    if (r.status === 401) {
      throw new Error(
        getOAuthToken()
          ? 'Not authorised (401). Your SoundCloud session token may have expired -- reload soundcloud.com and try again.'
          : 'Not signed in to SoundCloud (no session token found). Sign in on soundcloud.com and try again.'
      );
    }
    if (!r.ok) throw new Error(`Could not resolve current user (status ${r.status})`);
    return r.json;
  }

  async function getFollowings(userId, { forceRefresh = false } = {}) {
    if (!forceRefresh) {
      const cached = await storageGet(STORAGE_KEYS.FOLLOWINGS);
      if (cached && Date.now() - cached.ts < FOLLOWINGS_TTL_MS) return cached.items;
    }
    const items = await fetchAllPages(`/users/${userId}/followings?limit=200&linked_partitioning=1`);
    await storageSet(STORAGE_KEYS.FOLLOWINGS, { items, ts: Date.now() });
    return items;
  }

  // maxItems caps how many of a profile's likes we bother fetching (most
  // recently liked first, per the API's own ordering) -- mainly so a profile
  // with thousands of likes doesn't mean hundreds of paginated requests
  // every time. The cache records whether we actually reached the end of
  // that profile's likes (reachedEnd); if so, it's a complete/authoritative
  // list and can satisfy any maxItems on a later call without refetching.
  async function getTrackLikes(userId, { forceRefresh = false, onProgress, maxItems = Infinity } = {}) {
    const cacheKey = STORAGE_KEYS.LIKES_PREFIX + userId;
    if (!forceRefresh) {
      const cached = await storageGet(cacheKey);
      if (cached && Date.now() - cached.ts < LIKES_TTL_MS) {
        if (cached.reachedEnd || cached.items.length >= maxItems) return cached.items.slice(0, maxItems);
      }
    }
    let items = [];
    let nextUrl = `/users/${userId}/track_likes?limit=200&linked_partitioning=1`;
    let page = 0;
    let reachedEnd = false;
    while (nextUrl && page < 100 && items.length < maxItems) {
      const r = await apiRequest(nextUrl);
      if (!r.ok) throw new Error(`Likes request failed (status ${r.status})`);
      const collection = (r.json && r.json.collection) || [];
      items = items.concat(collection);
      if (onProgress) onProgress(items.length);
      nextUrl = (r.json && r.json.next_href) || null;
      if (!nextUrl) reachedEnd = true;
      page++;
      if (nextUrl && items.length < maxItems) await sleep(150);
    }
    items = items.slice(0, maxItems);
    await storageSet(cacheKey, { items, ts: Date.now(), reachedEnd });
    return items;
  }

  // `tracks` must be a flat array of numeric track ids -- verified against a
  // HAR capture of soundcloud.com's own successful playlist-create request.
  // Both `[{ id: 123 }]` and `[{ urn: "soundcloud:tracks:123" }]` (the shape
  // the *public* API's docs describe) are rejected here with a misleading
  // 400 {"errors":["Unable to parse JSON"]}: api-v2 is strongly typed and
  // expects an array of longs, so handing it objects fails deserialization
  // and surfaces as a generic parse error rather than a schema complaint.
  async function createPlaylist(title, trackIds, isPrivate) {
    const r = await apiRequest('/playlists', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        playlist: {
          title,
          sharing: isPrivate ? 'private' : 'public',
          tracks: trackIds,
        },
      }),
    });
    if (!r.ok) throw new Error(`Playlist creation failed (status ${r.status}): ${(r.raw || '').slice(0, 300)}`);
    return r.json;
  }

  // ---------------------------------------------------------------------
  // nav injection
  // Nav items are located by SC's own data-menu-name attribute, falling back
  // to matching visible text ("Feed" / "Library") -- both are more stable
  // than SC's hashed CSS classes. See window.__scFilterDebug at the bottom
  // of this file for live troubleshooting helpers.
  // ---------------------------------------------------------------------
  function findNavItemByText(text) {
    const candidates = Array.from(document.querySelectorAll('a, button'));
    return candidates.find((el) => el.textContent.trim().toLowerCase() === text.toLowerCase());
  }

  // Prefer the stable data-menu-name attribute SC uses for nav tracking;
  // fall back to matching visible text in case the markup changes.
  function findNavAnchor(menuName, fallbackText) {
    const byAttr = document.querySelector(`a[data-menu-name="${menuName}"]`);
    if (byAttr) return byAttr;
    return findNavItemByText(fallbackText);
  }

  let navButton = null;
  let navLinkEl = null; // the actual <a>, whether or not it's wrapped in our own <li>
  let previouslySelectedNavEl = null; // whichever real SC nav item we borrowed "selected" from
  let navContainer = null; // the shared <ul>, tracked so the watcher can scope itself to it

  // Real SC nav links (Home/Feed/Library) get a direct listener so our page
  // closes the instant one is clicked, rather than waiting to detect the
  // resulting navigation. We don't preventDefault/stopPropagation on these --
  // their normal click behavior (real navigation) still happens untouched.
  function closeOnRealNavClick(el) {
    if (!el || el.dataset.scFilterWired) return;
    el.dataset.scFilterWired = '1';
    el.addEventListener('click', () => {
      if (overlayEl && overlayEl.style.display !== 'none') togglePage(false);
    });
  }

  function injectNavButton() {
    const feed = findNavAnchor('stream', 'Feed');
    const library = findNavAnchor('library', 'Library');
    const home = findNavAnchor('home', 'Home');
    if (!feed || !library) return false;
    closeOnRealNavClick(feed);
    closeOnRealNavClick(library);
    closeOnRealNavClick(home);
    if (navButton && document.body.contains(navButton)) return true;

    const feedLi = feed.closest('li') || feed.parentElement;
    const libraryLi = library.closest('li') || library.parentElement;
    const sharedParent = feedLi && libraryLi && feedLi.parentElement === libraryLi.parentElement ? feedLi.parentElement : null;
    navContainer = sharedParent;

    const link = document.createElement('a');
    link.textContent = 'Custom Feed';
    link.id = 'sc-filter-nav-link';
    link.href = '#';
    link.className = feed.className; // best-effort visual match with the existing nav items
    link.setAttribute('data-menu-name', 'custom-feed');
    link.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const isOpen = !!(overlayEl && overlayEl.style.display !== 'none');
      togglePage(!isOpen);
    });
    navLinkEl = link;

    if (sharedParent) {
      const li = document.createElement('li');
      li.appendChild(link);
      navButton = li;
      sharedParent.insertBefore(li, libraryLi);
    } else {
      // fallback: markup didn't match the expected li/ul structure, just drop
      // the link in right after Feed's anchor so it's at least visible somewhere
      navButton = link;
      feed.insertAdjacentElement('afterend', link);
    }
    // A bookmarked ...#customfeed load opens our page before SC's React nav
    // has rendered, so the setNavSelected() call inside togglePage() had no
    // link to mark yet and bailed out. Apply it now that the link exists.
    if (isPageOpen()) setNavSelected(true);
    return true;
  }

  // Mirrors how SC's own nav items get a "selected" class (with underline
  // styling) when their route is active. Since our "page" isn't a real route
  // SC's router knows about, we manage this by hand: borrow "selected" away
  // from whatever real nav item currently has it, and give it back on close.
  function setNavSelected(isSelected) {
    if (!navLinkEl) return;
    if (isSelected) {
      const container = navLinkEl.closest('ul') || navLinkEl.parentElement;
      if (container) {
        const currentlySelected = container.querySelector('a.selected');
        if (currentlySelected && currentlySelected !== navLinkEl) {
          previouslySelectedNavEl = currentlySelected;
          currentlySelected.classList.remove('selected');
        }
      }
      navLinkEl.classList.add('selected');
    } else {
      navLinkEl.classList.remove('selected');
      if (previouslySelectedNavEl) {
        previouslySelectedNavEl.classList.add('selected');
        previouslySelectedNavEl = null;
      }
    }
  }

  // SC's nav <ul> is managed by React. Watching the whole document body with
  // subtree:true (as an earlier version did) fires constantly -- the feed
  // re-renders, counters update, etc. -- and raises the odds of our injected
  // <li> getting caught up in one of React's own re-renders of that list and
  // silently removed. Scoping the observer to just that <ul> (childList only,
  // no subtree) cuts that risk down substantially. We still self-heal via a
  // slow persistent recheck in case the observer's target itself gets swapped
  // out for a new element.
  function startNavWatcher() {
    // One observer, moved to the new <ul> whenever SC replaces it (previously
    // a second, identical observer was attached on first injection, and
    // neither followed a replaced <ul>).
    const containerObserver = new MutationObserver(() => {
      injectNavButton();
      if (overlayEl && overlayEl.style.display !== 'none') positionOverlay();
    });
    let observedContainer = null;
    const attachContainerObserver = () => {
      if (!navContainer || navContainer === observedContainer) return;
      containerObserver.disconnect();
      containerObserver.observe(navContainer, { childList: true });
      observedContainer = navContainer;
    };
    injectNavButton();
    attachContainerObserver();
    // Runs for the life of the tab by necessity: this is what puts the "Custom
    // Feed" item in SC's nav, so it has to keep working while our page is
    // CLOSED -- gating it on the page being open would remove the only way to
    // open it. Measured at ~0.0085ms per tick on a live SC page (~15ms of CPU
    // per hour at this interval), so the cost of leaving it running is
    // negligible. The MutationObserver above does the real work; this only
    // covers SC replacing the nav <ul> element wholesale, which the observer
    // can't see.
    setInterval(() => {
      injectNavButton();
      attachContainerObserver();
    }, 2000);
  }

  // Safety net for auto-close: even though pushState/popstate are hooked
  // below and a direct click listener sits on the real nav links, this catches
  // any navigation path those miss (e.g. a route change triggered without
  // pushState).
  //
  // Unlike the nav watcher, this only has a job while our page is open -- its
  // sole purpose is closing it -- so it's started and stopped by togglePage()
  // rather than running for the life of the tab.
  //
  // Compares path+search only, NOT the full href -- our own page is
  // represented by a #customfeed fragment on whatever path you were on, so
  // watching href would treat opening our page as "navigated away" and
  // immediately close it. Real navigation always changes path or search.
  let locationWatcherId = null;

  function startLocationWatcher() {
    if (locationWatcherId !== null) return; // already running
    // Captured at start, so reopening the page baselines against wherever you
    // are now rather than against a stale URL from a previous open.
    let lastUrl = urlWithoutHash();
    locationWatcherId = setInterval(() => {
      const current = urlWithoutHash();
      if (current !== lastUrl) {
        lastUrl = current;
        if (isPageOpen()) togglePage(false);
      }
    }, 500);
  }

  function stopLocationWatcher() {
    if (locationWatcherId === null) return;
    clearInterval(locationWatcherId);
    locationWatcherId = null;
  }

  // ---------------------------------------------------------------------
  // full-page overlay
  // ---------------------------------------------------------------------
  let overlayEl = null;

  // Set on <html> while our page is open; styles.css uses it to hide SC's own
  // content container and suppress the page scrollbar.
  const PAGE_OPEN_CLASS = 'sc-filter-page-open';

  // Our page is reflected in the URL as a fragment on whatever SC path you
  // were already on (e.g. soundcloud.com/discover#customfeed), which makes it
  // bookmarkable and gives the back button something to return to.
  //
  // A fragment rather than a real path (/customfeed) on purpose, verified
  // live against soundcloud.com:
  //   - SC serves usernames from the root, so /customfeed could collide with
  //     a real profile, and would 404 on a fresh load without the extension.
  //   - SC patches both pushState and replaceState, but ignores fragment-only
  //     changes -- no router re-render, the content node stays untouched. A
  //     path change would hand its router a route it doesn't know.
  //   - The fragment survives SC's own boot sequence, so a bookmarked link
  //     still has it by the time we look.
  const PAGE_HASH = '#customfeed';

  function urlWithoutHash() {
    return location.pathname + location.search;
  }

  function isPageOpen() {
    return !!(overlayEl && overlayEl.style.display !== 'none');
  }

  // Adds/removes our fragment. Opening uses pushState so back-navigation
  // returns to the plain URL (closing the page); closing uses replaceState so
  // it doesn't pile up a second entry for what the user perceives as leaving.
  // Neither fires 'hashchange', so this can't feed back into syncFromUrl().
  function setPageHash(present) {
    const base = urlWithoutHash();
    if (present) {
      if (location.hash !== PAGE_HASH) history.pushState(history.state, '', base + PAGE_HASH);
    } else if (location.hash === PAGE_HASH) {
      history.replaceState(history.state, '', base);
    }
  }

  // Single source of truth for "should the page be open": the URL. Used on
  // first load (so a bookmarked link opens straight into our page) and on
  // popstate/hashchange, so back/forward behave as expected.
  function syncFromUrl() {
    const wantOpen = location.hash === PAGE_HASH;
    if (wantOpen !== isPageOpen()) togglePage(wantOpen, { syncUrl: false });
  }

  const pageState = {
    followings: [],
    meId: null, // id of the logged-in user's own profile, pinned at the top of followings
    selectedIds: new Set(),
    mode: 'OR',
    maxPerProfile: 500, // cap on how many of each profile's likes we fetch (most recent first)
    continuousPlayback: true, // auto-advance to the next track in the queue when one finishes
    matchedCount: 0, // how many passed the filters, before the display limit
    topGenres: [], // most common genres in the current fetch, offered as suggestions
    rawResults: [], // combined AND/OR result, before filters are applied
    results: [], // filtered + sorted, what's rendered and what gets saved
    filters: {
      dateFrom: '',
      dateTo: '',
      likesMin: '',
      likesMax: '',
      playsMin: '',
      playsMax: '',
      durationMin: '', // mm:ss, or plain number = minutes
      durationMax: '',
      titleQuery: '',
      genreQuery: '',
      sortBy: 'newest',
      // Caps how many of the sorted results are shown. Lives here alongside
      // sortBy rather than in the filters section, and like sortBy it's
      // deliberately excluded from filter presets (see PRESET_FILTER_KEYS).
      limit: '',
    },
    presets: [], // user-saved filter presets, loaded from storage in buildOverlay()
    selectedPresetId: null, // 'clear', a preset id, or null (nothing selected)
    profilePresets: [], // user-saved profile-selection presets
    selectedProfilePresetId: null, // 'none', 'all', a preset id, or null
  };

  // Height of SoundCloud's own fixed top header, measured live so our page
  // sits right below it instead of covering it up.
  function getHeaderHeight() {
    const header = document.querySelector('.header.fixed') || document.querySelector('.header') || document.querySelector('header');
    if (header) {
      const rect = header.getBoundingClientRect();
      if (rect.height > 0) return rect.height;
    }
    return 64; // fallback if SC's markup changes and we can't find it
  }

  // Detects SC's fixed bottom play-controls bar so we leave room for it
  // instead of covering it. Confirmed live: it's `.playControls`, 48px tall
  // when a track is loaded. Falls back to a generic "fixed + anchored to
  // viewport bottom" heuristic in case that class ever changes.
  function getBottomBarHeight() {
    const bar = document.querySelector('.playControls');
    if (bar) {
      const rect = bar.getBoundingClientRect();
      return rect.height > 0 ? rect.height : 0; // present but collapsed/hidden
    }
    const candidates = Array.from(document.body.children);
    for (const el of candidates) {
      if (el === overlayEl) continue;
      const style = window.getComputedStyle(el);
      if (style.position !== 'fixed') continue;
      const rect = el.getBoundingClientRect();
      if (rect.height <= 10 || rect.height > 200) continue;
      const anchoredToBottom = Math.abs(rect.bottom - window.innerHeight) < 4;
      if (anchoredToBottom) return rect.height;
    }
    return 0;
  }

  function positionOverlay() {
    if (!overlayEl) return;
    overlayEl.style.top = `${getHeaderHeight()}px`;
    overlayEl.style.bottom = `${getBottomBarHeight()}px`;
  }

  // syncUrl:false is used when the URL is already correct and we're just
  // reacting to it (first load from a bookmark, popstate, hashchange) -- so we
  // don't push a redundant history entry on top of the one we're responding to.
  function togglePage(show, { syncUrl = true } = {}) {
    if (!overlayEl) buildOverlay();
    overlayEl.style.display = show ? 'flex' : 'none';
    if (syncUrl) setPageHash(show);
    setNavSelected(show);
    // Hides SC's own page content (and its scrollbar) while our page is open,
    // so nothing shows through and there's only one scrollbar on screen. The
    // header and play-controls bar are siblings of the hidden container, so
    // they stay visible and usable -- see the rules in styles.css.
    document.documentElement.classList.toggle(PAGE_OPEN_CLASS, !!show);
    if (show) {
      positionOverlay();
      // Only polls while there's a page to close (see startLocationWatcher).
      startLocationWatcher();
      if (pageState.followings.length === 0) loadFollowings();
    } else {
      stopLocationWatcher();
    }
  }

  window.addEventListener('resize', () => {
    if (overlayEl && overlayEl.style.display !== 'none') positionOverlay();
  });

  // Every element is built with DOM calls, never from HTML strings, so text
  // written by uploaders (titles, genres, usernames) can only ever become text:
  // children given as strings are added as text nodes, and attribute values go
  // through setAttribute. This also keeps AMO's linter free of innerHTML
  // warnings. `attrs` keys are attribute names, plus `className` and `dataset`;
  // null/false values are skipped, and true sets an empty (boolean) attribute.
  function el(tag, attrs, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs || {})) {
      if (value == null || value === false) continue;
      if (key === 'className') node.className = value;
      else if (key === 'dataset') Object.assign(node.dataset, value);
      else node.setAttribute(key, value === true ? '' : String(value));
    }
    for (const child of children.flat(Infinity)) {
      if (child == null || child === false || child === '') continue;
      node.append(child); // strings become text nodes
    }
    return node;
  }

  // For URLs from the API that go into href/src: only https is allowed, so a
  // `javascript:` value can never become a link. Returns '' for anything else.
  function safeUrl(url) {
    const s = url == null ? '' : String(url);
    return /^https:\/\//i.test(s) ? s : '';
  }

  // The track's own page shows `display_date` ("posted"), which can drift
  // from `created_at` ("uploaded") -- e.g. after the uploader replaces the
  // audio file/does a "retake". Filtering/sorting and the main displayed
  // date use the posted date, since that's what matches the real track page
  // and what SC itself treats as authoritative; the original upload date is
  // still available via a hover tooltip.
  function getTrackPostedDate(t) {
    return t.display_date || t.created_at;
  }

  // Explicit dd.mm.yyyy formatting -- deliberately not toLocaleDateString(),
  // since its output format depends on the browser's locale and would be
  // ambiguous (mm/dd vs dd/mm) depending on the user's system settings.
  // Every displayed date in this extension goes through this function so
  // the format stays consistent everywhere.
  function formatDateDMY(dateInput) {
    if (!dateInput) return '';
    const d = new Date(dateInput);
    if (Number.isNaN(d.getTime())) return '';
    const day = String(d.getDate()).padStart(2, '0');
    const month = String(d.getMonth() + 1).padStart(2, '0');
    return `${day}.${month}.${d.getFullYear()}`;
  }

  // Parses the dd.mm.yyyy text the "Posted between" filter inputs use.
  // These used to be native <input type="date"> fields, but
  // that control's displayed format is tied to Firefox/OS locale settings
  // and can't be reliably forced to dd.mm.yyyy from the page -- so instead
  // these are plain text inputs we fully own, parsed here. Returns null for
  // anything incomplete/invalid (e.g. while the user is still typing), which
  // callers treat as "no filter applied yet".
  function parseDMY(str) {
    if (!str) return null;
    const m = /^(\d{1,2})\.(\d{1,2})\.(\d{4})$/.exec(str.trim());
    if (!m) return null;
    const day = Number(m[1]);
    const month = Number(m[2]);
    const year = Number(m[3]);
    if (month < 1 || month > 12 || day < 1 || day > 31) return null;
    const d = new Date(year, month - 1, day);
    // Guards against JS's date rollover for invalid combos (e.g. Feb 30).
    if (d.getFullYear() !== year || d.getMonth() !== month - 1 || d.getDate() !== day) return null;
    return d;
  }

  // Resolves what the user typed in a date-range field into an actual Date.
  // Two accepted forms:
  //   "31.07.2026" -> that exact calendar day (see parseDMY)
  //   "7"          -> a relative bound, 7 days before today
  // The relative form is stored verbatim in filter presets, so a preset saved
  // with "7" stays a rolling "last 7 days" window rather than freezing to the
  // date it was created on.
  // Only non-negative whole numbers count as relative ("-3", "3.5" and any
  // other junk fall through to null = no bound set, same as an empty field).
  function parseDateFilter(str) {
    const trimmed = (str || '').trim();
    if (!trimmed) return null;
    if (/^\d+$/.test(trimmed)) {
      const daysAgo = Number(trimmed);
      // Built from local midnight today so the result is a clean calendar day,
      // which endOfDay() can then extend for "to" bounds. setDate handles
      // month/year rollover for us.
      const d = new Date();
      d.setHours(0, 0, 0, 0);
      d.setDate(d.getDate() - daysAgo);
      return d;
    }
    return parseDMY(trimmed);
  }

  // Moves a parsed date to 23:59:59.999 on that same day, so it can be used
  // as an inclusive upper bound for a whole calendar day. Passes null/invalid
  // input straight through, since callers treat null as "no bound set".
  function endOfDay(date) {
    if (!date) return null;
    const d = new Date(date.getTime());
    d.setHours(23, 59, 59, 999);
    return d;
  }

  // One date field: the visible text input (accepting either dd.mm.yyyy or a
  // plain number of days ago -- see parseDateFilter), plus a hidden native
  // <input type="date"> + calendar button used only to borrow the browser's
  // own date picker (wired up at the end of buildOverlay()).
  // `id` becomes the text input's id; the native input's id is `${id}-native`.
  function dateField(id) {
    return el(
      'span',
      { className: 'sc-filter-date-input-wrap' },
      el('input', {
        type: 'text',
        id,
        className: 'sc-filter-date-text',
        placeholder: 'dd.mm.yyyy or days',
        maxlength: '10',
      }),
      el('input', {
        type: 'date',
        id: `${id}-native`,
        className: 'sc-filter-date-native-hidden',
        tabindex: '-1',
        'aria-hidden': 'true',
      }),
      el(
        'button',
        { type: 'button', className: 'sc-filter-date-picker-btn', 'data-target': id, 'aria-label': 'Pick date' },
        icon('calendar')
      )
    );
  }

  // In-page replacement for window.prompt(), used for naming playlists and
  // presets. Resolves with the entered string, or null if cancelled.
  //
  // Native dialogs are tab-modal: while one is open the browser stops running
  // JS for every frame in the tab, including the embedded widget's iframe.
  // SoundCloud streams over HLS/MSE, which needs JS on the main thread to keep
  // appending audio segments, so a native prompt starved the buffer and
  // stalled playback. This overlay doesn't block the event loop, so the player
  // keeps going while it's open (and it matches our dark theme, which the
  // native dialog didn't).
  // `existingNames` makes the confirm button read "Update" instead of "OK"
  // whenever the typed name already belongs to something, so overwriting is
  // visible before you commit to it rather than being a silent surprise.
  // Matching is case-insensitive and trimmed, so "techno" and "Techno " count
  // as the same name -- that avoids ending up with near-duplicate presets that
  // differ only in casing.
  function askForText(message, defaultValue = '', { existingNames = [] } = {}) {
    return new Promise((resolve) => {
      const previouslyFocused = document.activeElement;

      const input = el('input', { type: 'text', id: 'sc-filter-modal-input', className: 'sc-filter-modal-input' });
      input.value = defaultValue;
      const cancelBtn = el('button', { type: 'button', className: 'sc-filter-modal-cancel' }, 'Cancel');
      const okBtn = el('button', { type: 'button', className: 'sc-filter-modal-ok sc-filter-primary-btn' }, 'OK');
      const backdrop = el(
        'div',
        { className: 'sc-filter-modal-backdrop' },
        el(
          'div',
          { className: 'sc-filter-modal', role: 'dialog', 'aria-modal': 'true' },
          el('label', { className: 'sc-filter-modal-label', for: 'sc-filter-modal-input' }, message),
          input,
          el('div', { className: 'sc-filter-modal-actions' }, cancelBtn, okBtn)
        )
      );

      const normalize = (s) => (s || '').trim().toLowerCase();
      const normalizedExisting = existingNames.map(normalize).filter(Boolean);
      const syncOkLabel = () => {
        const typed = normalize(input.value);
        okBtn.textContent = typed && normalizedExisting.includes(typed) ? 'Update' : 'OK';
      };
      input.addEventListener('input', syncOkLabel);
      // Run once up front: when the dialog opens prefilled with an existing
      // name (clicking + while a preset is selected), it should already say
      // "Update" rather than only switching after a keystroke.
      syncOkLabel();

      let settled = false;
      const close = (value) => {
        if (settled) return; // guards against double-resolve (e.g. click + keydown)
        settled = true;
        backdrop.remove();
        // Hand focus back where it was, so keyboard users aren't dumped at the
        // top of the document after the dialog closes.
        if (previouslyFocused && typeof previouslyFocused.focus === 'function') previouslyFocused.focus();
        resolve(value);
      };

      okBtn.addEventListener('click', () => close(input.value));
      cancelBtn.addEventListener('click', () => close(null));
      // Clicking the backdrop itself cancels, but clicks inside the dialog
      // must not bubble up into that.
      backdrop.addEventListener('click', (e) => {
        if (e.target === backdrop) close(null);
      });
      input.addEventListener('keydown', (e) => {
        if (e.key === 'Enter') {
          e.preventDefault();
          close(input.value);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          close(null);
        }
      });
      // Escape while focus sits on one of the buttons rather than the input.
      backdrop.addEventListener('keydown', (e) => {
        if (e.key === 'Escape') close(null);
      });

      (overlayEl || document.body).appendChild(backdrop);
      input.focus();
      // Matches native prompt behavior: the prefilled default is selected, so
      // typing replaces it but it's still there to edit.
      input.select();
    });
  }

  // ---------------------------------------------------------------------
  // Genre suggestions
  // ---------------------------------------------------------------------
  const TOP_GENRE_COUNT = 3;

  // Whether the suggestion list under the genre field is currently open. Only
  // ever true while that field has focus.
  let genreSuggestionsOpen = false;

  // Counts the `genre` field only, not tag_list: genre is one canonical value
  // per track, whereas tags are free-form and numerous, so counting them would
  // mostly surface noise. Tallied case-insensitively (uploaders write "House"
  // and "house") while keeping the most common spelling for display.
  function computeTopGenres(tracks) {
    const counts = new Map();
    for (const t of tracks) {
      const raw = (t.genre || '').trim();
      if (!raw) continue;
      const key = raw.toLowerCase();
      const entry = counts.get(key);
      if (entry) entry.count += 1;
      else counts.set(key, { label: raw, count: 1 });
    }
    return [...counts.values()]
      .sort((a, b) => b.count - a.count)
      .slice(0, TOP_GENRE_COUNT)
      .map((e) => e.label);
  }

  // Appends a genre to the field, comma-separated, and re-dispatches 'input' so
  // it flows through the normal debounced filter path exactly as typing would.
  function addGenreToFilter(genre) {
    const input = overlayEl.querySelector('#sc-filter-genre');
    if (!input) return;
    // Strips any trailing comma/space first, so "house, " + "techno" can't
    // produce "house, , techno".
    const base = input.value.replace(/[\s,]+$/, '');
    input.value = base ? `${base}, ${genre}` : genre;
    input.dispatchEvent(new Event('input', { bubbles: true }));
    input.focus();
    input.setSelectionRange(input.value.length, input.value.length);
    renderGenreSuggestions();
  }

  function renderGenreSuggestions() {
    const box = overlayEl.querySelector('#sc-filter-genre-suggestions');
    const input = overlayEl.querySelector('#sc-filter-genre');
    if (!box || !input) return;

    const hide = () => {
      box.hidden = true;
      box.replaceChildren();
    };
    if (!genreSuggestionsOpen) return hide();

    // Hides an option when it matches a whole word in the field, rather than
    // appearing anywhere in it as a substring -- substring matching hid
    // "Techno" as soon as you typed something like "technoid".
    //
    // Comma-separated segments are treated as tokens too, not just whitespace
    // words: otherwise a multi-word genre ("Indie Dance") would stay in the list
    // after being added, since no single word equals it.
    const value = input.value.toLowerCase();
    const tokens = new Set([
      ...value.split(',').map((s) => s.trim()).filter(Boolean),
      ...value.split(/[\s,]+/).filter(Boolean),
    ]);
    const remaining = pageState.topGenres.filter((g) => !tokens.has(g.toLowerCase()));
    if (!remaining.length) return hide();

    box.replaceChildren(
      ...remaining.map((g) => {
        const btn = el('button', { type: 'button', className: 'sc-filter-genre-suggestion' }, g);
        // mousedown, not click: the field's blur fires first on click and would
        // have closed the list (and removed this button) before click landed.
        btn.addEventListener('mousedown', (e) => {
          e.preventDefault(); // keeps focus in the input
          addGenreToFilter(g);
        });
        return btn;
      })
    );
    box.hidden = false;
  }

  // Delays calling fn until `delay` ms have passed with no further calls --
  // used so free-typing into a filter field (likes/plays/duration/genre)
  // doesn't re-run the filter+render pipeline on every keystroke.
  function debounce(fn, delay) {
    let timer = null;
    return function debounced(...args) {
      clearTimeout(timer);
      timer = setTimeout(() => fn.apply(this, args), delay);
    };
  }

  // ---------------------------------------------------------------------
  // Filter presets
  // ---------------------------------------------------------------------
  // Deliberately just the fields inside the "Filters" section itself --
  // sortBy and continuousPlayback live in the results header, not here, and
  // aren't considered part of a preset.
  const PRESET_FILTER_KEYS = [
    'dateFrom',
    'dateTo',
    'likesMin',
    'likesMax',
    'playsMin',
    'playsMax',
    'durationMin',
    'durationMax',
    'titleQuery',
    'genreQuery',
  ];

  // Maps each preset filter key to the id of the input it's shown/edited in,
  // so a preset's stored values can be written back into the actual DOM
  // fields (not just pageState) when applied.
  const PRESET_FIELD_IDS = {
    dateFrom: 'sc-filter-date-from',
    dateTo: 'sc-filter-date-to',
    likesMin: 'sc-filter-likes-min',
    likesMax: 'sc-filter-likes-max',
    playsMin: 'sc-filter-plays-min',
    playsMax: 'sc-filter-plays-max',
    durationMin: 'sc-filter-duration-min',
    durationMax: 'sc-filter-duration-max',
    titleQuery: 'sc-filter-title',
    genreQuery: 'sc-filter-genre',
  };

  function getEmptyFilterValues() {
    const out = {};
    PRESET_FILTER_KEYS.forEach((key) => {
      out[key] = '';
    });
    return out;
  }

  function currentFilterValues() {
    const out = {};
    PRESET_FILTER_KEYS.forEach((key) => {
      out[key] = pageState.filters[key] || '';
    });
    return out;
  }

  function filterValuesEqual(a, b) {
    return PRESET_FILTER_KEYS.every((key) => (a[key] || '') === (b[key] || ''));
  }

  async function loadPresets() {
    const stored = await storageGet(STORAGE_KEYS.PRESETS);
    pageState.presets = Array.isArray(stored) ? stored : [];
  }

  async function savePresets() {
    await storageSet(STORAGE_KEYS.PRESETS, pageState.presets);
  }

  // Writes filter values into both pageState.filters and the actual input
  // elements, then re-applies -- the same effect as if the user had typed
  // each value in by hand.
  function applyFilterValuesToForm(values) {
    PRESET_FILTER_KEYS.forEach((key) => {
      pageState.filters[key] = values[key] || '';
      const el = overlayEl.querySelector(`#${PRESET_FIELD_IDS[key]}`);
      if (el) el.value = values[key] || '';
    });
    applyFiltersAndRender();
  }

  function applyPresetById(id) {
    if (id === 'clear') {
      applyFilterValuesToForm(getEmptyFilterValues());
      // "Clear" is a one-shot action, not a saved state to stay highlighted
      // on -- unselect immediately after clearing (this also keeps the "-"
      // button correctly disabled, since nothing selectable is selected).
      pageState.selectedPresetId = null;
    } else {
      const preset = pageState.presets.find((p) => p.id === id);
      if (!preset) return;
      applyFilterValuesToForm(preset.filters);
      pageState.selectedPresetId = id;
    }
    renderPresets();
  }

  // One chip in a preset row (filter presets and profile presets alike).
  function presetChip(preset, selectedId, onSelect) {
    const selected = selectedId === preset.id ? ' sc-filter-preset-selected' : '';
    const btn = el(
      'button',
      { type: 'button', className: `sc-filter-preset-chip${selected}`, dataset: { presetId: preset.id } },
      preset.name
    );
    btn.addEventListener('click', () => onSelect(preset.id));
    return btn;
  }

  function renderPresets() {
    const listEl = overlayEl.querySelector('#sc-filter-presets-list');
    if (!listEl) return;
    const chips = [{ id: 'clear', name: 'Clear' }, ...pageState.presets];
    listEl.replaceChildren(...chips.map((p) => presetChip(p, pageState.selectedPresetId, applyPresetById)));
    const removeBtn = overlayEl.querySelector('#sc-filter-preset-remove');
    if (removeBtn) {
      removeBtn.disabled = !pageState.selectedPresetId || pageState.selectedPresetId === 'clear';
    }
  }

  async function handleAddPreset() {
    const current = currentFilterValues();
    // These two refusals report via the status line rather than a dialog --
    // they're rejections, not questions, and the status line is already the
    // channel for that kind of feedback.
    if (filterValuesEqual(current, getEmptyFilterValues())) {
      setStatus('All filter fields are empty -- nothing to save as a preset.', true);
      return;
    }
    const duplicate = pageState.presets.find((p) => filterValuesEqual(p.filters, current));
    if (duplicate) {
      setStatus(`These filter values are identical to your existing preset "${duplicate.name}".`, true);
      return;
    }
    // Prefill with the selected preset's name so the common "tweak a preset,
    // then save it back" flow is one click. Built-ins ("Clear") are skipped --
    // find() returns undefined for them since they're not in the array.
    const selected = pageState.presets.find((p) => p.id === pageState.selectedPresetId);
    const input = await askForText('Name this preset:', selected ? selected.name : '', {
      existingNames: pageState.presets.map((p) => p.name),
    });
    if (input === null) return; // cancelled
    const name = input.trim();
    if (!name) {
      setStatus('Preset name cannot be empty.', true);
      return;
    }
    // Name already taken -> overwrite it (this is the "Update" the dialog's
    // button offered). The typed spelling wins, so casing can be corrected.
    const existing = pageState.presets.find((p) => p.name.trim().toLowerCase() === name.toLowerCase());
    if (existing) {
      existing.name = name;
      existing.filters = current;
      await savePresets();
      pageState.selectedPresetId = existing.id;
      renderPresets();
      return;
    }
    const preset = {
      id: `preset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name,
      filters: current,
    };
    pageState.presets.push(preset);
    await savePresets();
    pageState.selectedPresetId = preset.id;
    renderPresets();
  }

  async function handleRemovePreset() {
    if (!pageState.selectedPresetId || pageState.selectedPresetId === 'clear') return;
    pageState.presets = pageState.presets.filter((p) => p.id !== pageState.selectedPresetId);
    await savePresets();
    pageState.selectedPresetId = null;
    renderPresets();
  }

  // ---------------------------------------------------------------------
  // Profile presets
  // ---------------------------------------------------------------------
  // A profile preset captures the whole "who to fetch from" side of the page:
  // which profiles are ticked, the AND/OR match mode, and the max-tracks cap.
  // "None" and "All" are built in and can't be removed -- they only touch the
  // selection itself, deliberately leaving match mode and max tracks alone,
  // since those aren't part of what those two words describe.
  const PROFILE_PRESET_BUILTIN_IDS = new Set(['none', 'all']);

  function currentProfileSelection() {
    return {
      profileIds: Array.from(pageState.selectedIds),
      mode: pageState.mode,
      maxPerProfile: pageState.maxPerProfile,
    };
  }

  // Order-insensitive comparison -- two presets holding the same profiles in a
  // different order are the same selection.
  function profileSelectionsEqual(a, b) {
    if (!a || !b) return false;
    if (a.mode !== b.mode) return false;
    if (Number(a.maxPerProfile) !== Number(b.maxPerProfile)) return false;
    const setA = new Set(a.profileIds || []);
    const setB = new Set(b.profileIds || []);
    if (setA.size !== setB.size) return false;
    for (const id of setA) if (!setB.has(id)) return false;
    return true;
  }

  async function loadProfilePresets() {
    const stored = await storageGet(STORAGE_KEYS.PROFILE_PRESETS);
    pageState.profilePresets = Array.isArray(stored) ? stored : [];
  }

  async function saveProfilePresets() {
    await storageSet(STORAGE_KEYS.PROFILE_PRESETS, pageState.profilePresets);
  }

  function applyProfileSelection(selection) {
    // Ignores stored ids that are no longer in the followings list (unfollowed
    // since the preset was saved), so a stale preset can't select profiles
    // that have no row to tick.
    pageState.selectedIds = new Set(
      (selection.profileIds || []).filter((id) => pageState.followings.some((u) => u.id === id))
    );
    if (selection.mode) {
      pageState.mode = selection.mode;
      const radio = overlayEl.querySelector(`input[name="sc-filter-mode"][value="${selection.mode}"]`);
      if (radio) radio.checked = true;
    }
    if (selection.maxPerProfile != null) {
      pageState.maxPerProfile = selection.maxPerProfile;
      const maxInput = overlayEl.querySelector('#sc-filter-max-per-profile');
      if (maxInput) maxInput.value = selection.maxPerProfile;
    }
    renderProfileList();
  }

  function applyProfilePresetById(id) {
    if (PROFILE_PRESET_BUILTIN_IDS.has(id)) {
      if (id === 'none') {
        pageState.selectedIds = new Set();
      } else {
        // Everything in the list, including your own pinned profile at the top.
        pageState.selectedIds = new Set(pageState.followings.map((u) => u.id));
      }
      renderProfileList();
      // "None" and "All" are one-shot actions rather than saved states to sit
      // highlighted on (same as "Clear" in the filter presets), so nothing
      // stays selected afterwards -- which also keeps "-" correctly disabled.
      pageState.selectedProfilePresetId = null;
    } else {
      const preset = pageState.profilePresets.find((p) => p.id === id);
      if (!preset) return;
      applyProfileSelection(preset.selection);
      pageState.selectedProfilePresetId = id;
    }
    renderProfilePresets();
  }

  function renderProfilePresets() {
    const listEl = overlayEl.querySelector('#sc-filter-profile-presets-list');
    if (!listEl) return;
    const chips = [
      { id: 'none', name: 'None' },
      // Count comes from the loaded list, i.e. exactly what "All" selects.
      { id: 'all', name: `All (${pageState.followings.length})` },
      ...pageState.profilePresets,
    ];
    listEl.replaceChildren(
      ...chips.map((p) => presetChip(p, pageState.selectedProfilePresetId, applyProfilePresetById))
    );
    const removeBtn = overlayEl.querySelector('#sc-filter-profile-preset-remove');
    if (removeBtn) {
      removeBtn.disabled =
        !pageState.selectedProfilePresetId || PROFILE_PRESET_BUILTIN_IDS.has(pageState.selectedProfilePresetId);
    }
  }

  async function handleAddProfilePreset() {
    const current = currentProfileSelection();
    if (!current.profileIds.length) {
      setStatus('No profiles selected -- nothing to save as a preset.', true);
      return;
    }
    const duplicate = pageState.profilePresets.find((p) => profileSelectionsEqual(p.selection, current));
    if (duplicate) {
      setStatus(`This selection is identical to your existing preset "${duplicate.name}".`, true);
      return;
    }
    // As with filter presets: prefill the selected preset's name for the
    // "adjust, then save back" flow. The built-ins ("None"/"All") aren't in
    // this array, so find() returns undefined and nothing gets prefilled.
    const selected = pageState.profilePresets.find((p) => p.id === pageState.selectedProfilePresetId);
    const input = await askForText('Name this profile preset:', selected ? selected.name : '', {
      existingNames: pageState.profilePresets.map((p) => p.name),
    });
    if (input === null) return; // cancelled
    const name = input.trim();
    if (!name) {
      setStatus('Preset name cannot be empty.', true);
      return;
    }
    const existing = pageState.profilePresets.find((p) => p.name.trim().toLowerCase() === name.toLowerCase());
    if (existing) {
      existing.name = name;
      existing.selection = current;
      await saveProfilePresets();
      pageState.selectedProfilePresetId = existing.id;
      renderProfilePresets();
      return;
    }
    const preset = {
      id: `profile_preset_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      name,
      selection: current,
    };
    pageState.profilePresets.push(preset);
    await saveProfilePresets();
    pageState.selectedProfilePresetId = preset.id;
    renderProfilePresets();
  }

  async function handleRemoveProfilePreset() {
    const id = pageState.selectedProfilePresetId;
    if (!id || PROFILE_PRESET_BUILTIN_IDS.has(id)) return;
    pageState.profilePresets = pageState.profilePresets.filter((p) => p.id !== id);
    await saveProfilePresets();
    pageState.selectedProfilePresetId = null;
    renderProfilePresets();
  }

  // Small builders for the repeated parts of the page markup below.
  function presetsBlock(prefix, addTitle, addLabel, removeTitle, removeLabel) {
    return el(
      'div',
      { className: 'sc-filter-presets' },
      el(
        'div',
        { className: 'sc-filter-presets-header' },
        el('span', { className: 'sc-filter-subfield-label' }, 'Presets'),
        el(
          'div',
          { className: 'sc-filter-presets-actions' },
          el(
            'button',
            { type: 'button', id: `${prefix}-add`, className: 'sc-filter-preset-icon-btn', title: addTitle, 'aria-label': addLabel },
            '+'
          ),
          el(
            'button',
            {
              type: 'button',
              id: `${prefix}-remove`,
              className: 'sc-filter-preset-icon-btn',
              title: removeTitle,
              'aria-label': removeLabel,
              disabled: true,
            },
            '−'
          )
        )
      ),
      el(
        'div',
        { className: 'sc-filter-presets-scroll' },
        el('div', { id: `${prefix}s-list`, className: 'sc-filter-presets-list' })
      )
    );
  }

  function subfield(label, ...content) {
    return el('div', { className: 'sc-filter-subfield' }, el('span', { className: 'sc-filter-subfield-label' }, label), ...content);
  }

  function rangeRow(from, to) {
    return el('div', { className: 'sc-filter-range-row' }, from, el('span', null, '–'), to);
  }

  function sortOption(value, label) {
    return el('option', { value }, label);
  }

  // The whole Custom Feed page: controls on the left, results on the right.
  function buildOverlayBody() {
    const profilesColumn = el(
      'div',
      { className: 'sc-filter-controls-col sc-filter-col-profiles' },
      el(
        'div',
        { className: 'sc-filter-field' },
        el('label', null, 'Feed'),
        presetsBlock(
          'sc-filter-profile-preset',
          'Save current profile selection as a new preset',
          'Add profile preset',
          'Remove selected profile preset',
          'Remove profile preset'
        ),
        el('span', { className: 'sc-filter-subfield-label' }, 'Profiles you follow'),
        el(
          'div',
          { id: 'sc-filter-profile-search-wrap' },
          el('input', { id: 'sc-filter-profile-search', type: 'text', placeholder: 'Search followed profiles...' }),
          el('button', { id: 'sc-filter-refresh-followings', title: 'Refresh followings list' }, '↻')
        ),
        el('div', { id: 'sc-filter-profile-list', className: 'sc-filter-profile-list' })
      ),
      el(
        'div',
        { className: 'sc-filter-field' },
        el('label', null, 'Match mode'),
        el(
          'div',
          { className: 'sc-filter-mode' },
          el(
            'label',
            null,
            el('input', { type: 'radio', name: 'sc-filter-mode', value: 'OR', checked: true }),
            ' Any selected profile liked it (OR)'
          ),
          el(
            'label',
            null,
            el('input', { type: 'radio', name: 'sc-filter-mode', value: 'AND' }),
            ' All selected profiles liked it (AND)'
          )
        )
      ),
      el(
        'div',
        { className: 'sc-filter-field' },
        el('label', null, 'Max tracks fetched per profile'),
        el('input', {
          type: 'number',
          min: '1',
          step: '1',
          id: 'sc-filter-max-per-profile',
          className: 'sc-filter-text-input',
          value: '500',
          placeholder: 'fetching all songs may take a while',
        })
      ),
      el(
        'button',
        { id: 'sc-filter-load', className: 'sc-filter-primary-btn' },
        el('span', { className: 'sc-filter-btn-label' }, 'Load tracks'),
        el('span', { className: 'sc-filter-spinner', hidden: true })
      ),
      el('div', { id: 'sc-filter-status' })
    );

    const filtersColumn = el(
      'div',
      { className: 'sc-filter-controls-col sc-filter-col-filters' },
      el(
        'div',
        { className: 'sc-filter-field sc-filter-filters', id: 'sc-filter-filters' },
        el('label', null, 'Filters (applied to loaded tracks)'),
        presetsBlock(
          'sc-filter-preset',
          'Save current filters as a new preset',
          'Add preset',
          'Remove selected preset',
          'Remove preset'
        ),
        subfield('Posted between', rangeRow(dateField('sc-filter-date-from'), dateField('sc-filter-date-to'))),
        subfield(
          'Likes',
          rangeRow(
            el('input', { type: 'number', min: '0', id: 'sc-filter-likes-min', placeholder: 'min' }),
            el('input', { type: 'number', min: '0', id: 'sc-filter-likes-max', placeholder: 'max' })
          )
        ),
        subfield(
          'Plays',
          rangeRow(
            el('input', { type: 'number', min: '0', id: 'sc-filter-plays-min', placeholder: 'min' }),
            el('input', { type: 'number', min: '0', id: 'sc-filter-plays-max', placeholder: 'max' })
          )
        ),
        subfield(
          'Duration',
          rangeRow(
            el('input', { type: 'text', id: 'sc-filter-duration-min', placeholder: 'e.g. 2[:30]' }),
            el('input', { type: 'text', id: 'sc-filter-duration-max', placeholder: 'e.g. 6[:00]' })
          )
        ),
        subfield(
          'Text search',
          el('input', { type: 'text', id: 'sc-filter-title', placeholder: 'all words must match', className: 'sc-filter-text-input' })
        ),
        subfield(
          'Genre / tag contains',
          el('input', {
            type: 'text',
            id: 'sc-filter-genre',
            placeholder: 'e.g. house, techno',
            className: 'sc-filter-text-input',
            autocomplete: 'off',
          }),
          el('div', { id: 'sc-filter-genre-suggestions', className: 'sc-filter-genre-suggestions', hidden: true })
        )
      )
    );

    const resultsHeader = el(
      'div',
      { id: 'sc-filter-results-header', style: 'display:none;' },
      el(
        'div',
        { className: 'sc-filter-results-count-sort' },
        el('span', { id: 'sc-filter-results-count' }),
        el(
          'div',
          { className: 'sc-filter-results-sort' },
          el('label', { for: 'sc-filter-sort' }, 'Sort by'),
          el(
            'select',
            { id: 'sc-filter-sort' },
            sortOption('newest', 'Newest'),
            sortOption('oldest', 'Oldest'),
            sortOption('recently_liked', 'Recently liked'),
            sortOption('most_likes', 'Most likes'),
            sortOption('most_plays', 'Most plays'),
            sortOption('longest', 'Longest'),
            sortOption('shortest', 'Shortest'),
            sortOption('liked_by', 'Liked by'),
            sortOption('shuffle', 'Shuffle')
          ),
          el('input', {
            type: 'number',
            min: '1',
            step: '1',
            id: 'sc-filter-limit',
            className: 'sc-filter-limit-input',
            placeholder: 'Limit',
            title: 'Show only the top N results',
          }),
          el(
            'div',
            { className: 'sc-filter-skip-controls' },
            el(
              'button',
              { type: 'button', id: 'sc-filter-prev', className: 'sc-filter-skip-btn', title: 'Previous track', 'aria-label': 'Previous track' },
              icon('prev')
            ),
            el(
              'button',
              { type: 'button', id: 'sc-filter-next', className: 'sc-filter-skip-btn', title: 'Next track', 'aria-label': 'Next track' },
              icon('next')
            )
          ),
          el(
            'label',
            { className: 'sc-filter-volume', title: 'Volume: 100%' },
            icon('volume'),
            el('input', {
              type: 'range',
              id: 'sc-filter-volume',
              min: '0',
              max: '100',
              step: '1',
              value: '100',
              'aria-label': 'Volume',
            })
          ),
          el(
            'label',
            { className: 'sc-filter-continuous-row' },
            el('input', { type: 'checkbox', id: 'sc-filter-continuous-playback', checked: true }),
            ' Continuous playback'
          )
        )
      ),
      el(
        'div',
        { className: 'sc-filter-save' },
        el('button', { id: 'sc-filter-save-btn', className: 'sc-filter-primary-btn' }, 'Save as Playlist')
      )
    );

    return el(
      'div',
      { className: 'sc-filter-body' },
      el('div', { className: 'sc-filter-controls' }, profilesColumn, filtersColumn),
      el(
        'div',
        { className: 'sc-filter-results' },
        el('div', { id: 'sc-filter-embedded-player', className: 'sc-filter-embedded-player' }),
        resultsHeader,
        el('div', { id: 'sc-filter-results-list' })
      )
    );
  }

  function buildOverlay() {
    overlayEl = el('div', { id: 'sc-filter-overlay' }, buildOverlayBody());
    document.body.appendChild(overlayEl);

    overlayEl.querySelector('#sc-filter-refresh-followings').addEventListener('click', () => loadFollowings(true));
    overlayEl.querySelector('#sc-filter-profile-search').addEventListener('input', renderProfileList);
    overlayEl.querySelectorAll('input[name="sc-filter-mode"]').forEach((radio) => {
      radio.addEventListener('change', (e) => {
        pageState.mode = e.target.value;
      });
    });
    overlayEl.querySelector('#sc-filter-max-per-profile').addEventListener('input', (e) => {
      const parsed = parseInt(e.target.value, 10);
      pageState.maxPerProfile = Number.isFinite(parsed) && parsed > 0 ? parsed : 500;
    });
    overlayEl.querySelector('#sc-filter-continuous-playback').addEventListener('change', (e) => {
      pageState.continuousPlayback = e.target.checked;
    });
    overlayEl.querySelector('#sc-filter-load').addEventListener('click', loadTracks);
    overlayEl.querySelector('#sc-filter-save-btn').addEventListener('click', saveAsPlaylist);
    overlayEl.querySelector('#sc-filter-prev').addEventListener('click', () => skipTrack(-1));
    overlayEl.querySelector('#sc-filter-next').addEventListener('click', () => skipTrack(1));
    const volumeInput = overlayEl.querySelector('#sc-filter-volume');
    // 'input' fires while dragging, so the change is audible right away;
    // 'change' fires once on release, which is when it is worth saving.
    volumeInput.addEventListener('input', () => setVolume(volumeInput.value));
    volumeInput.addEventListener('change', () => storageSet(STORAGE_KEYS.VOLUME, playerVolume));

    const genreInput = overlayEl.querySelector('#sc-filter-genre');
    genreInput.addEventListener('focus', () => {
      genreSuggestionsOpen = true;
      renderGenreSuggestions();
    });
    genreInput.addEventListener('blur', () => {
      genreSuggestionsOpen = false;
      renderGenreSuggestions();
    });
    // Keeps the list in step while typing, so an option disappears as soon as
    // its genre is present in the field.
    genreInput.addEventListener('input', renderGenreSuggestions);
    genreInput.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      genreSuggestionsOpen = false;
      renderGenreSuggestions();
    });

    // Wire every filter control to re-apply live against already-loaded
    // tracks -- no refetch needed when just narrowing/sorting.
    const filterInputIds = [
      ['sc-filter-date-from', 'dateFrom', 'value'],
      ['sc-filter-date-to', 'dateTo', 'value'],
      ['sc-filter-likes-min', 'likesMin', 'value'],
      ['sc-filter-likes-max', 'likesMax', 'value'],
      ['sc-filter-plays-min', 'playsMin', 'value'],
      ['sc-filter-plays-max', 'playsMax', 'value'],
      ['sc-filter-duration-min', 'durationMin', 'value'],
      ['sc-filter-duration-max', 'durationMax', 'value'],
      ['sc-filter-title', 'titleQuery', 'value'],
      ['sc-filter-genre', 'genreQuery', 'value'],
      ['sc-filter-sort', 'sortBy', 'value'],
      ['sc-filter-limit', 'limit', 'value'],
    ];
    const debouncedApplyFilters = debounce(applyFiltersAndRender, 500);
    filterInputIds.forEach(([id, key, prop]) => {
      const el = overlayEl.querySelector(`#${id}`);
      // Selects only fire 'change' once a value is actually chosen, so those
      // can apply instantly. Free-typing text/number fields (including the
      // dd.mm.yyyy date-range fields, now plain text inputs) fire 'input' on
      // every keystroke, so those get debounced instead.
      const isInstant = el.tagName === 'SELECT';
      const eventName = isInstant ? 'change' : 'input';
      el.addEventListener(eventName, (e) => {
        pageState.filters[key] = prop === 'checked' ? e.target.checked : e.target.value;
        if (isInstant) applyFiltersAndRender();
        else debouncedApplyFilters();
      });
    });

    // Each dd.mm.yyyy text field above is paired with a hidden native
    // <input type="date"> (see dateField()) purely so we can borrow its
    // built-in calendar picker via showPicker(). The native input's own
    // yyyy-mm-dd value is never read directly for filtering -- on 'change'
    // it's converted to dd.mm.yyyy and written into the visible text field,
    // which then flows through the exact same debounced 'input' handling as
    // if the user had typed it, keeping one single code path for filtering.
    ['sc-filter-date-from', 'sc-filter-date-to'].forEach((id) => {
      const textInput = overlayEl.querySelector(`#${id}`);
      const nativeInput = overlayEl.querySelector(`#${id}-native`);
      const btn = overlayEl.querySelector(`.sc-filter-date-picker-btn[data-target="${id}"]`);
      if (!textInput || !nativeInput || !btn) return;
      btn.addEventListener('click', () => {
        try {
          if (typeof nativeInput.showPicker === 'function') nativeInput.showPicker();
          else nativeInput.focus();
        } catch (err) {
          nativeInput.focus();
        }
      });
      nativeInput.addEventListener('change', () => {
        // Empty value covers the picker's own "Clear" button -- without this
        // branch, clearing it left the old dd.mm.yyyy text (and filter)
        // stuck in place since the regex below just wouldn't match.
        if (!nativeInput.value) {
          textInput.value = '';
          textInput.dispatchEvent(new Event('input', { bubbles: true }));
          return;
        }
        const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(nativeInput.value);
        if (!m) return;
        textInput.value = `${m[3]}.${m[2]}.${m[1]}`;
        textInput.dispatchEvent(new Event('input', { bubbles: true }));
      });
    });

    overlayEl.querySelector('#sc-filter-preset-add').addEventListener('click', handleAddPreset);
    overlayEl.querySelector('#sc-filter-preset-remove').addEventListener('click', handleRemovePreset);
    loadPresets().then(renderPresets);
    storageGet(STORAGE_KEYS.VOLUME).then((v) => {
      if (v != null) setVolume(v);
    });

    overlayEl.querySelector('#sc-filter-profile-preset-add').addEventListener('click', handleAddProfilePreset);
    overlayEl.querySelector('#sc-filter-profile-preset-remove').addEventListener('click', handleRemoveProfilePreset);
    // Rendered immediately so "None"/"All" are present before followings
    // finish loading; loadFollowings() re-renders to fill in All's count.
    loadProfilePresets().then(renderProfilePresets);

    // Preset rows only scroll horizontally (overflow-x: auto), but a plain
    // mouse wheel only ever produces vertical delta -- without this, scrolling
    // over the chips with a normal mouse wheel does nothing at all (only
    // shift+wheel or a trackpad's native horizontal swipe would work).
    // Redirect vertical wheel input into horizontal scroll. querySelectorAll
    // so both the profile and filter preset rows get it.
    overlayEl.querySelectorAll('.sc-filter-presets-scroll').forEach((scrollEl) => {
      scrollEl.addEventListener(
        'wheel',
        (e) => {
          if (e.deltaY === 0) return;
          scrollEl.scrollLeft += e.deltaY;
          e.preventDefault();
        },
        { passive: false }
      );
    });
  }

  // Shared status line under the "Load tracks" button -- used for progress
  // ("Fetching likes for X..."), errors, and the save-playlist result. The
  // null guard is kept deliberately so a future markup change can't turn
  // every call site into a crash.
  //
  // `link` ({ href, text }) appends a clickable link after the message. Built
  // with DOM calls, and only for https URLs, so API values never become markup.
  function setStatus(msg, isError, link) {
    const el = overlayEl.querySelector('#sc-filter-status');
    if (!el) return;
    el.textContent = msg;
    el.style.color = isError ? '#ff6666' : '#aaaaaa';
    if (link && /^https:\/\//i.test(String(link.href || ''))) {
      const a = document.createElement('a');
      a.href = link.href;
      a.textContent = link.text || link.href;
      a.target = '_blank';
      a.rel = 'noopener';
      el.appendChild(a);
    }
  }

  async function loadFollowings(forceRefresh) {
    const refreshBtn = overlayEl.querySelector('#sc-filter-refresh-followings');
    const listEl = overlayEl.querySelector('#sc-filter-profile-list');
    refreshBtn.disabled = true;
    listEl.replaceChildren(el('div', { className: 'sc-filter-empty-state' }, 'Loading followed profiles...'));
    setStatus('Loading your followings...');
    try {
      const me = await getMe();
      const followings = await getFollowings(me.id, { forceRefresh: !!forceRefresh });
      pageState.meId = me.id;
      // Always pin your own profile at the top, so you can include your own
      // likes in the filter alongside the people you follow.
      pageState.followings = [me, ...followings.filter((u) => u.id !== me.id)];
      renderProfileList();
      // Re-render so the built-in "All (N)" chip picks up the loaded count.
      renderProfilePresets();
      // Clear the "Loading your followings..." message set above. The profile
      // count is reported by the "All (N)" preset chip instead, so there's no
      // success message here to overwrite it -- without this the stale
      // "Loading..." text would linger after a successful load.
      setStatus('');
    } catch (e) {
      listEl.replaceChildren();
      renderProfilePresets();
      setStatus(`Failed to load followings: ${e.message}`, true);
    } finally {
      refreshBtn.disabled = false;
    }
  }

  function renderProfileList() {
    const listEl = overlayEl.querySelector('#sc-filter-profile-list');
    const query = overlayEl.querySelector('#sc-filter-profile-search').value.trim().toLowerCase();
    listEl.replaceChildren();
    pageState.followings
      .filter((u) => !query || (u.username || '').toLowerCase().includes(query))
      .forEach((u) => {
        const isMe = u.id === pageState.meId;
        const avatar = safeUrl((u.avatar_url || '').replace('-large', '-t50x50'));
        const checkbox = el('input', { type: 'checkbox', dataset: { id: u.id } });
        checkbox.checked = pageState.selectedIds.has(u.id);
        const row = el(
          'label',
          { className: isMe ? 'sc-filter-profile-row sc-filter-profile-row-me' : 'sc-filter-profile-row' },
          checkbox,
          el(
            'span',
            { className: 'sc-filter-profile-avatar' },
            avatar && el('img', { src: avatar, alt: '', loading: 'lazy' })
          ),
          el('span', { className: 'sc-filter-profile-username' }, `${u.username || ''}${isMe ? ' (You)' : ''}`)
        );
        checkbox.addEventListener('change', (e) => {
          if (e.target.checked) pageState.selectedIds.add(u.id);
          else pageState.selectedIds.delete(u.id);
        });
        listEl.appendChild(row);
      });
  }

  function setLoadButtonBusy(busy) {
    const btn = overlayEl.querySelector('#sc-filter-load');
    const label = btn.querySelector('.sc-filter-btn-label');
    const spinner = btn.querySelector('.sc-filter-spinner');
    btn.disabled = busy;
    btn.classList.toggle('sc-filter-btn-busy', busy);
    spinner.hidden = !busy;
    label.textContent = busy ? 'Loading...' : 'Load tracks';
  }

  async function loadTracks() {
    const ids = Array.from(pageState.selectedIds);
    if (ids.length === 0) {
      setStatus('Select at least one profile first.', true);
      return;
    }
    setLoadButtonBusy(true);
    setStatus(`Fetching likes for ${ids.length} profile(s)...`);
    try {
      // Map<trackId, { track, likedAt }> per selected profile -- likedAt is
      // when THAT profile liked the track, not when it was uploaded.
      const perProfileTrackMaps = [];
      for (const id of ids) {
        const profile = pageState.followings.find((u) => u.id === id);
        const likes = await getTrackLikes(id, {
          maxItems: pageState.maxPerProfile,
          onProgress: (count) => setStatus(`Fetching likes for ${(profile && profile.username) || id}... (${count} so far)`),
        });
        const trackMap = new Map();
        likes.forEach((like) => {
          const t = like.track;
          if (t && t.id) trackMap.set(t.id, { track: t, likedAt: like.created_at });
        });
        perProfileTrackMaps.push(trackMap);
      }

      let combinedIds;
      if (pageState.mode === 'AND') {
        const [first, ...rest] = perProfileTrackMaps;
        combinedIds = first ? Array.from(first.keys()).filter((id) => rest.every((m) => m.has(id))) : [];
      } else {
        const idSet = new Set();
        perProfileTrackMaps.forEach((m) => m.forEach((_, id) => idSet.add(id)));
        combinedIds = Array.from(idSet);
      }

      pageState.rawResults = combinedIds.map((id) => {
        // Keep track of WHICH profile each like came from (not just the date)
        // so the results list can show a face pile of likers, not just a date.
        const entries = perProfileTrackMaps
          .map((m, idx) => {
            const entry = m.get(id);
            return entry ? { profileId: ids[idx], likedAt: entry.likedAt } : null;
          })
          .filter(Boolean);
        const track = perProfileTrackMaps.map((m) => m.get(id)).find(Boolean).track;
        return { ...track, _likedBy: entries };
      });
      // Derived from this fetch, so the suggestions describe the tracks actually
      // on hand rather than whatever the previous load contained.
      pageState.topGenres = computeTopGenres(pageState.rawResults);
      renderGenreSuggestions();
      applyFiltersAndRender();
      setStatus(`Found ${pageState.rawResults.length} track(s) total.`);
    } catch (e) {
      setStatus(`Failed loading tracks: ${e.message}`, true);
    } finally {
      setLoadButtonBusy(false);
    }
  }

  function shuffleArray(arr) {
    const a = arr.slice();
    for (let i = a.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      [a[i], a[j]] = [a[j], a[i]];
    }
    return a;
  }

  // Accepts "3:30" (mm:ss) or a bare number ("3" or "3.5") treated as minutes.
  // Returns milliseconds, or null if the input is empty/unparseable.
  function parseDurationToMs(value) {
    const trimmed = (value || '').trim();
    if (!trimmed) return null;
    if (trimmed.includes(':')) {
      const [minPart, secPart] = trimmed.split(':');
      const min = parseFloat(minPart);
      const sec = parseFloat(secPart);
      if (Number.isNaN(min) || Number.isNaN(sec)) return null;
      return (min * 60 + sec) * 1000;
    }
    const minutes = parseFloat(trimmed);
    if (Number.isNaN(minutes)) return null;
    return minutes * 60 * 1000;
  }

  function applyFiltersAndRender() {
    const f = pageState.filters;
    // "From" bounds use the parsed date as-is (midnight = start of that day),
    // but "to" bounds are pushed to the very end of the day -- otherwise a
    // range ending 05.01. would silently exclude everything posted/liked on
    // 05.01. after 00:00:00, i.e. almost the whole final day.
    const dateFrom = parseDateFilter(f.dateFrom);
    const dateTo = endOfDay(parseDateFilter(f.dateTo));
    const likesMin = f.likesMin !== '' ? Number(f.likesMin) : null;
    const likesMax = f.likesMax !== '' ? Number(f.likesMax) : null;
    const playsMin = f.playsMin !== '' ? Number(f.playsMin) : null;
    const playsMax = f.playsMax !== '' ? Number(f.playsMax) : null;
    const durationMinMs = parseDurationToMs(f.durationMin);
    const durationMaxMs = parseDurationToMs(f.durationMax);
    // Both text filters split into words up front rather than per track: every
    // word has to match (AND), so "live remix" finds tracks that are both, in
    // any order. Commas are treated as separators alongside whitespace, since
    // "house, techno" is a natural way to type a couple of tags -- as one
    // substring it could never match, because real tag data looks like
    // `"Indie Dance" House Techno`.
    const splitWords = (raw) =>
      (raw || '')
        .toLowerCase()
        .split(/[\s,]+/)
        .filter(Boolean);
    const titleWords = splitWords(f.titleQuery);
    const genreWords = splitWords(f.genreQuery);

    let filtered = pageState.rawResults.filter((t) => {
      if (dateFrom && new Date(getTrackPostedDate(t)) < dateFrom) return false;
      if (dateTo && new Date(getTrackPostedDate(t)) > dateTo) return false;
      if (likesMin != null && (t.likes_count || 0) < likesMin) return false;
      if (likesMax != null && (t.likes_count || 0) > likesMax) return false;
      if (playsMin != null && (t.playback_count || 0) < playsMin) return false;
      if (playsMax != null && (t.playback_count || 0) > playsMax) return false;
      if (durationMinMs != null && (t.duration || 0) < durationMinMs) return false;
      if (durationMaxMs != null && (t.duration || 0) > durationMaxMs) return false;
      if (titleWords.length) {
        // Searched fields, all confirmed present on the track objects the likes
        // endpoint returns: title (always), the uploader's username, the
        // credited artist from publisher_metadata (often differs from the
        // uploader), and the track's description body.
        const haystack = [
          t.title,
          t.user && t.user.username,
          t.publisher_metadata && t.publisher_metadata.artist,
          t.description,
        ]
          .filter(Boolean)
          .join(' ')
          .toLowerCase();
        if (!titleWords.every((w) => haystack.includes(w))) return false;
      }
      if (genreWords.length) {
        const haystack = `${t.genre || ''} ${t.tag_list || ''}`.toLowerCase();
        if (!genreWords.every((w) => haystack.includes(w))) return false;
      }
      return true;
    });

    switch (f.sortBy) {
      case 'oldest':
        filtered.sort((a, b) => new Date(getTrackPostedDate(a)) - new Date(getTrackPostedDate(b)));
        break;
      case 'most_likes':
        filtered.sort((a, b) => (b.likes_count || 0) - (a.likes_count || 0));
        break;
      case 'most_plays':
        filtered.sort((a, b) => (b.playback_count || 0) - (a.playback_count || 0));
        break;
      case 'longest':
        filtered.sort((a, b) => (b.duration || 0) - (a.duration || 0));
        break;
      case 'shortest':
        filtered.sort((a, b) => (a.duration || 0) - (b.duration || 0));
        break;
      case 'liked_by':
        // Most followed profiles liked it first (relevant in AND mode, or OR
        // mode with several selected profiles all liking the same track).
        filtered.sort((a, b) => (b._likedBy || []).length - (a._likedBy || []).length);
        break;
      case 'recently_liked': {
        // Orders by the most recent like a track received from any of the
        // profiles the results were fetched for -- _likedBy only ever contains
        // entries from those profiles, so "newest of all entries" is exactly
        // that. Works for any number of profiles: with one selected it's simply
        // that profile's like date.
        const newestLikeMs = (t) => {
          let newest = 0;
          for (const entry of t._likedBy || []) {
            const ms = entry && entry.likedAt ? new Date(entry.likedAt).getTime() : NaN;
            if (!Number.isNaN(ms) && ms > newest) newest = ms;
          }
          return newest; // 0 when no usable date, so those sort to the end
        };
        filtered.sort((a, b) => newestLikeMs(b) - newestLikeMs(a));
        break;
      }
      case 'shuffle':
        filtered = shuffleArray(filtered);
        break;
      case 'newest':
      default:
        filtered.sort((a, b) => new Date(getTrackPostedDate(b)) - new Date(getTrackPostedDate(a)));
        break;
    }

    // Recorded before the limit is applied, so the header can distinguish "how
    // many matched the filters" from "how many are being shown".
    pageState.matchedCount = filtered.length;

    // Applied last, after sorting, so it really is the top N of the current
    // order rather than an arbitrary N that then gets sorted.
    const limit = parseInt(pageState.filters.limit, 10);
    if (Number.isFinite(limit) && limit > 0) filtered = filtered.slice(0, limit);

    pageState.results = filtered;
    renderResults();
  }

  function formatDuration(ms) {
    const totalSec = Math.round((ms || 0) / 1000);
    const min = Math.floor(totalSec / 60);
    const sec = totalSec % 60;
    return `${min}:${String(sec).padStart(2, '0')}`;
  }

  // Abbreviates large counts the way SoundCloud does (128568 -> "128K"),
  // while keeping the exact number available via the title attribute.
  function formatCount(n) {
    const num = n || 0;
    if (num >= 1000) {
      return new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 }).format(num);
    }
    return num.toLocaleString('en');
  }

  // [viewBox, path data] for each icon; icon(name) builds a fresh <svg>.
  const ICONS = {
    plays: ['0 0 16 16', ['M12.3 7.58a.5.5 0 0 1 0 .84L5.75 12.5a.5.5 0 0 1-.75-.42v-8.2a.5.5 0 0 1 .75-.42l6.55 4.1Z']],
    likes:
      ['0 0 16 16', ['M8 5c.65-1.3 1.6-2 2.9-2 2 0 3.4 1.66 3 4-.3 1.56-2.3 3.9-5.9 7-3.7-3.1-5.7-5.44-5.9-7-.25-2.34.95-4 3-4 1.3 0 2.3.7 2.9 2Z']],
    reposts:
      ['0 0 16 16', ['M4 3h5.5a2 2 0 0 1 2 2v3.5h-1.5V5a.5.5 0 0 0-.5-.5H4.8l1.35 1.35-1.06 1.06L2 4.8l3.1-3.1L6.15 2.75 4 3Z', 'M12 13H6.5a2 2 0 0 1-2-2V7.5h1.5V11a.5.5 0 0 0 .5.5h5.2l-1.35-1.35 1.06-1.06L14 12.2l-3.1 3.1-1.06-1.06L12 13Z']],
    comments:
      ['0 0 16 16', ['M2 2a1 1 0 0 0-1 1v8a1 1 0 0 0 1 1h2v1.9a.5.5 0 0 0 .78.42L8.3 12H14a1 1 0 0 0 1-1V3a1 1 0 0 0-1-1H2Z']],
    play: ['0 0 24 24', ['M20.3 11.58a.5.5 0 0 1 0 .84L7.8 20.5a.5.5 0 0 1-.8-.42V3.9a.5.5 0 0 1 .8-.42l12.5 8.1Z']],
    pause: ['0 0 24 24', ['M6 4h4v16H6zM14 4h4v16h-4z']],
    // Skip-back / skip-forward: a filled triangle against a bar, the same
    // solid single-color style as the play/pause glyphs above and SC's own
    // transport controls.
    prev: ['0 0 24 24', ['M6 5h2.2v14H6zM19 5.6a.5.5 0 0 0-.78-.42L9.9 11.58a.5.5 0 0 0 0 .84l8.32 6.4a.5.5 0 0 0 .78-.42V5.6Z']],
    next: ['0 0 24 24', ['M15.8 5H18v14h-2.2zM5 5.6a.5.5 0 0 1 .78-.42l8.32 6.4a.5.5 0 0 1 0 .84l-8.32 6.4A.5.5 0 0 1 5 18.4V5.6Z']],
    volume: ['0 0 24 24', ['M4 9.5h3.5L12 5.5v13l-4.5-4H4z', 'M15.5 8.5a5 5 0 0 1 0 7l-1.06-1.06a3.5 3.5 0 0 0 0-4.88zM18 6a8.5 8.5 0 0 1 0 12l-1.06-1.06a7 7 0 0 0 0-9.88z']],
    calendar:
      ['0 0 16 16', ['M5 1.5a.5.5 0 0 1 1 0V2h4v-.5a.5.5 0 0 1 1 0V2H13a1 1 0 0 1 1 1v10a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1h2v-.5ZM3 6v7h10V6H3Z']],
  };

  const SVG_NS = 'http://www.w3.org/2000/svg';

  function icon(name) {
    const [viewBox, paths] = ICONS[name];
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('aria-hidden', 'true');
    for (const d of paths) {
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', d);
      path.setAttribute('fill', 'currentColor');
      svg.appendChild(path);
    }
    return svg;
  }

  // ---------------------------------------------------------------------
  // inline playback -- driven by SoundCloud's own official Widget API
  // (SC.Widget), NOT by resolving/streaming raw media URLs ourselves. This
  // is the documented, supported way third parties are meant to embed a
  // SoundCloud player: https://developers.soundcloud.com/docs/api/html5-widget
  //
  // The widget itself is driven by widget-bridge.js, a content script that
  // runs in the page's MAIN world (see manifest.json): the API is a remote
  // script that can't be bundled, and it needs page globals this isolated
  // world can't see. The two talk purely via window.postMessage.
  // ---------------------------------------------------------------------
  // Must match the constant of the same name in widget-bridge.js.
  const WIDGET_BRIDGE_TARGET = 'sc-filter-widget-bridge';

  let bridgeListening = false;
  let currentPlayingTrackId = null;
  let currentPlayingUrl = null;
  // The visible play button of the current track, or null when its row isn't
  // rendered. Re-found after every render (see syncPlayingRow), because
  // renderResults() replaces every row.
  let currentPlayingBtn = null;
  // 'loading' | 'playing' | 'paused' | null -- what the current track's button
  // should show, kept here so a freshly rendered row can show it too.
  let playbackState = null;
  // Whether the current load came from auto-advance (a track finishing)
  // rather than a click. Decides what a widget error does: skip ahead when
  // nobody clicked, open the track on SoundCloud when someone did.
  let currentLoadIsAuto = false;

  // The play queue is a frozen snapshot of pageState.results taken at the
  // moment a track is manually played -- not a live reference to whatever
  // the filtered/sorted list currently is. This way, if filters change while
  // something is playing, the in-flight queue keeps playing through exactly
  // what was visible when it started, instead of breaking or skipping
  // around based on a list that's since changed shape. Clicking play on any
  // track (including a different one while something's already playing)
  // takes a brand new snapshot starting from that track; auto-advance on
  // finish just walks forward through whichever snapshot is currently
  // active. No wraparound -- reaching the end just stops.
  let playQueue = [];
  let playQueueIndex = -1;

  function ensureBridge() {
    if (bridgeListening) return;
    bridgeListening = true;
    window.addEventListener('message', (event) => {
      if (event.source !== window) return;
      const data = event.data;
      if (!data || data.source !== WIDGET_BRIDGE_TARGET) return;
      if (data.type === 'play') {
        setPlaybackState('playing');
      } else if (data.type === 'pause') {
        setPlaybackState('paused');
      } else if (data.type === 'finish') {
        playNextInQueue();
      } else if (data.type === 'error') {
        handlePlaybackError();
      }
    });
  }

  function handlePlaybackError() {
    if (currentLoadIsAuto) {
      // Nobody clicked, so opening a tab would be unexpected, and without a
      // recent user gesture the browser would block it as a popup anyway.
      // Skip the unplayable track (geo-blocked, removed, ...) and carry on.
      const failed = playQueue[playQueueIndex];
      if (failed) setStatus(`Skipped a track that couldn't be played: ${failed.title || failed.id}`, true);
      if (playQueueIndex >= 0 && playQueueIndex + 1 < playQueue.length) {
        playQueueAt(playQueueIndex + 1, { auto: true });
      } else {
        stopQueue();
      }
      return;
    }
    // Started by a click: fall back to opening the track on SoundCloud rather
    // than failing silently. The click was moments ago, so it isn't blocked.
    if (currentPlayingUrl && /^https:\/\//i.test(currentPlayingUrl)) {
      window.open(currentPlayingUrl, '_blank', 'noopener');
    }
    resetPlayButton();
  }

  function setPlayButtonIcon(btnEl, isPlaying) {
    btnEl.replaceChildren(icon(isPlaying ? 'pause' : 'play'));
    btnEl.classList.toggle('sc-filter-playing', isPlaying);
  }

  function renderPlayButtonState(btnEl) {
    if (playbackState === 'loading') {
      btnEl.replaceChildren(el('span', { className: 'sc-filter-spinner' }));
      btnEl.classList.remove('sc-filter-playing');
    } else {
      setPlayButtonIcon(btnEl, playbackState === 'playing');
    }
  }

  function setPlaybackState(state) {
    playbackState = state;
    if (currentPlayingBtn) renderPlayButtonState(currentPlayingBtn);
  }

  function findPlayButton(trackId) {
    if (trackId == null || !overlayEl) return null;
    return overlayEl.querySelector(
      `.sc-filter-track-item[data-track-id="${CSS.escape(String(trackId))}"] .sc-filter-play-btn`
    );
  }

  // Called after every render: points currentPlayingBtn at the new row of the
  // current track (or null if it's filtered out) and shows its state there.
  function syncPlayingRow() {
    currentPlayingBtn = findPlayButton(currentPlayingTrackId);
    if (currentPlayingBtn) renderPlayButtonState(currentPlayingBtn);
  }

  function resetPlayButton() {
    if (currentPlayingBtn) setPlayButtonIcon(currentPlayingBtn, false);
    currentPlayingBtn = null;
    currentPlayingTrackId = null;
    currentPlayingUrl = null;
    playbackState = null;
  }

  function stopQueue() {
    resetPlayButton();
    playQueue = [];
    playQueueIndex = -1;
  }

  function postToBridge(msg) {
    window.postMessage(Object.assign({ target: WIDGET_BRIDGE_TARGET }, msg), '*');
  }

  // Player volume, 0-100 as SC.Widget's setVolume() takes it. Kept here as
  // well as in the bridge because the widget doesn't exist until the first
  // track plays: every load carries it, and the bridge reapplies it when the
  // widget becomes ready.
  let playerVolume = 100;

  function setVolume(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return;
    playerVolume = Math.min(100, Math.max(0, n));
    const input = overlayEl && overlayEl.querySelector('#sc-filter-volume');
    if (input) {
      input.value = String(playerVolume);
      input.parentElement.title = `Volume: ${playerVolume}%`;
      // Firefox colours the filled part natively (::-moz-range-progress);
      // this custom property does the same for other engines.
      input.style.setProperty('--sc-filter-volume', `${playerVolume}%`);
    }
    postToBridge({ type: 'volume', volume: playerVolume });
  }

  // Loads and plays whatever sits at `index` in the current queue snapshot.
  // Single code path shared by manual play clicks, the prev/next buttons, and
  // auto-advance on finish, so all three behave identically. `auto` marks
  // loads nobody clicked for (see handlePlaybackError).
  function playQueueAt(index, { auto = false } = {}) {
    const track = playQueue[index];
    if (!track) return false;
    playQueueIndex = index;

    if (currentPlayingBtn) setPlayButtonIcon(currentPlayingBtn, false);
    currentPlayingTrackId = track.id;
    currentPlayingUrl = track.permalink_url;
    currentLoadIsAuto = auto;
    // The target track's row may not currently be rendered (e.g. filters
    // changed after this queue started) -- the audio still plays either
    // way, there's just no row left to show a "now playing" icon on.
    currentPlayingBtn = findPlayButton(track.id);
    setPlaybackState('loading');
    postToBridge({ type: 'load', url: track.permalink_url, volume: playerVolume });
    return true;
  }

  // Auto-advance when a track finishes. Respects the continuous-playback
  // toggle, and has no wraparound -- reaching the end of the snapshot (or
  // having continuous playback off) just stops and clears the queue.
  function playNextInQueue() {
    if (!pageState.continuousPlayback || playQueueIndex < 0 || playQueueIndex + 1 >= playQueue.length) {
      stopQueue();
      return;
    }
    playQueueAt(playQueueIndex + 1, { auto: true });
  }

  // The prev/next buttons. Deliberately NOT gated on the continuous-playback
  // checkbox: that setting is about what happens automatically when a track
  // ends, whereas pressing these is an explicit request. Like auto-advance,
  // there's no wraparound -- at either end of the queue the buttons do nothing
  // rather than jumping to the opposite end.
  //
  // With nothing playing yet, "next" starts the currently displayed list from
  // the top (taking a fresh snapshot, exactly as clicking play on the first
  // row would); "previous" has no meaningful target, so it does nothing.
  function skipTrack(delta) {
    ensureBridge();
    if (playQueueIndex < 0 || !playQueue.length) {
      if (delta > 0 && pageState.results.length) {
        playQueue = pageState.results.slice();
        playQueueAt(0);
      }
      return;
    }
    const target = playQueueIndex + delta;
    if (target < 0 || target >= playQueue.length) return;
    playQueueAt(target);
  }

  function togglePlay(track) {
    ensureBridge();

    if (currentPlayingTrackId === track.id) {
      // clicking the currently-playing track again toggles play/pause --
      // keep the existing queue, this isn't a new play action.
      postToBridge({ type: 'toggle' });
      return;
    }

    // A genuinely new play click freezes a fresh queue snapshot from
    // whatever's currently displayed, starting at this track.
    playQueue = pageState.results.slice();
    let index = playQueue.findIndex((t) => t.id === track.id);
    if (index < 0) {
      // Not in the current results (shouldn't normally happen, since the
      // clicked row came from them) -- play it on its own.
      playQueue = [track];
      index = 0;
    }
    playQueueAt(index);
  }

  // Builds a face pile: overlapping circular avatars of every followed
  // profile that liked this track, leftmost on top, each with a hover
  // tooltip showing that profile's name and when they liked it.
  // Face pile of the followed profiles who liked a track, or null if none.
  function buildLikedBy(likedBy, followingsById) {
    if (!likedBy || !likedBy.length) return null;
    return el(
      'div',
      { className: 'sc-filter-liked-by' },
      likedBy.map((entry, idx) => {
        const profile = followingsById.get(entry.profileId);
        const avatarUrl = profile && profile.avatar_url ? safeUrl(profile.avatar_url.replace('-large', '-t50x50')) : '';
        const profileName = profile ? profile.username : 'Unknown';
        const likedDateStr = entry.likedAt ? formatDateDMY(entry.likedAt) : '';
        const avatar = el(
          'span',
          { className: 'sc-filter-liked-by-avatar' },
          avatarUrl
            ? el('img', { src: avatarUrl, alt: '', loading: 'lazy' })
            : el('span', { className: 'sc-filter-liked-by-fallback' }),
          el('span', { className: 'sc-filter-tooltip' }, `${profileName || ''}${likedDateStr ? ` \u00b7 liked ${likedDateStr}` : ''}`)
        );
        avatar.style.zIndex = String(likedBy.length - idx);
        return avatar;
      })
    );
  }

  // One stat in a track row: icon, short count, exact count as the tooltip.
  function trackStat(iconName, count, noun) {
    return el(
      'li',
      { title: `${(count || 0).toLocaleString('en')} ${noun}` },
      icon(iconName),
      el('span', null, formatCount(count))
    );
  }

  function renderResults() {
    const header = overlayEl.querySelector('#sc-filter-results-header');
    const countEl = overlayEl.querySelector('#sc-filter-results-count');
    const listEl = overlayEl.querySelector('#sc-filter-results-list');
    const followingsById = new Map(pageState.followings.map((u) => [u.id, u]));
    const totalLoaded = pageState.rawResults.length;
    // Keyed off how many tracks were LOADED, not how many currently pass the
    // filters -- otherwise filtering down to zero matches hid the whole header
    // and took the sort dropdown and "Save as Playlist" button with it, so
    // there was no way to loosen the filters from here.
    header.style.display = totalLoaded ? 'flex' : 'none';
    // Three distinct numbers can be in play: loaded, matched by the filters,
    // and shown after the limit. Saying "X of Y match filters" while a limit is
    // trimming the list would be untrue, so that case gets its own wording.
    const shown = pageState.results.length;
    const matched = pageState.matchedCount;
    if (shown < matched) {
      countEl.textContent = `Showing ${shown} of ${matched} matching track(s)`;
    } else if (matched === totalLoaded) {
      countEl.textContent = `${shown} track(s)`;
    } else {
      countEl.textContent = `${shown} of ${totalLoaded} track(s) match filters`;
    }
    listEl.replaceChildren();
    if (totalLoaded > 0 && pageState.results.length === 0) {
      listEl.append(el('div', { className: 'sc-filter-empty-state' }, 'No tracks match the current filters.'));
      syncPlayingRow();
      return;
    }

    const ul = document.createElement('ul');
    ul.className = 'sc-list-nostyle sc-filter-track-list';

    pageState.results.forEach((t) => {
      const li = document.createElement('li');
      li.className = 'sc-filter-track-item';
      li.dataset.trackId = t.id;
      const artwork = safeUrl((t.artwork_url || (t.user && t.user.avatar_url) || '').replace('-large', '-t120x120'));
      const userUrl = safeUrl(t.user && t.user.permalink_url) || '#';
      const trackUrl = safeUrl(t.permalink_url) || '#';
      const username = (t.user && t.user.username) || '';
      const title = t.title || 'Untitled';
      const uploadedAt = formatDateDMY(t.created_at);
      const postedAt = formatDateDMY(getTrackPostedDate(t));
      const likedBy = buildLikedBy(t._likedBy, followingsById);
      const playBtn = el('button', { type: 'button', className: 'sc-filter-play-btn', title: 'Play', 'aria-label': 'Play' }, icon('play'));

      li.append(
        el(
          'div',
          { className: 'sc-filter-track-badge' },
          el(
            'span',
            { className: 'sc-filter-track-artwork' },
            artwork && el('img', { src: artwork, alt: '', loading: 'lazy' }),
            playBtn
          ),
          el(
            'div',
            { className: 'sc-filter-track-content' },
            el(
              'div',
              { className: 'sc-filter-track-titleblock' },
              el('a', { href: userUrl, target: '_blank', rel: 'noopener', className: 'sc-filter-track-username' }, username),
              el('a', { href: trackUrl, target: '_blank', rel: 'noopener', className: 'sc-filter-track-title', title }, title)
            ),
            el(
              'div',
              { className: 'sc-filter-track-metaline' },
              el(
                'span',
                null,
                `${formatDuration(t.duration)} \u00b7 posted `,
                el(
                  'span',
                  { className: 'sc-filter-tooltip-wrap' },
                  postedAt,
                  uploadedAt && el('span', { className: 'sc-filter-tooltip' }, `uploaded ${uploadedAt}`)
                )
              ),
              likedBy && [el('span', { className: 'sc-filter-liked-by-label' }, '\u00b7 liked by'), likedBy]
            ),
            el(
              'ul',
              { className: 'sc-filter-track-stats', 'aria-label': 'Track stats' },
              trackStat('plays', t.playback_count, 'plays'),
              trackStat('likes', t.likes_count, 'likes'),
              trackStat('reposts', t.reposts_count, 'reposts'),
              trackStat('comments', t.comment_count, 'comments')
            )
          )
        )
      );

      playBtn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        togglePlay(t);
      });

      ul.appendChild(li);
    });

    listEl.appendChild(ul);
    // Every row was just rebuilt, so the old play button is gone. Point at
    // the new one and show the current track's state on it.
    syncPlayingRow();
  }

  // SoundCloud's documented maximum for a playlist. Not yet checked against
  // what api-v2 actually returns for a longer list.
  const PLAYLIST_MAX_TRACKS = 500;

  async function saveAsPlaylist() {
    // Checked before prompting, so we don't ask for a name only to then refuse
    // to do anything with it.
    if (pageState.results.length === 0) {
      setStatus('No tracks to save.', true);
      return;
    }
    // In-page dialog, matching how preset naming works. The date-stamped
    // default is pre-filled rather than only applied on empty input, so it's
    // visible and editable instead of being a hidden fallback.
    // Cut to the playlist limit up front and say so in the dialog, so the
    // user can cancel and narrow the filters (or set a Limit) instead.
    const total = pageState.results.length;
    const tracks = pageState.results.slice(0, PLAYLIST_MAX_TRACKS);
    const message =
      total > PLAYLIST_MAX_TRACKS
        ? `Playlist name (SoundCloud playlists hold at most ${PLAYLIST_MAX_TRACKS} tracks, so only the first ${PLAYLIST_MAX_TRACKS} of ${total} will be saved):`
        : 'Playlist name:';
    const input = await askForText(message, `Custom Feed - ${formatDateDMY(new Date())}`);
    if (input === null) return; // cancelled
    const name = input.trim();
    if (!name) {
      setStatus('Playlist name cannot be empty.', true);
      return;
    }
    setStatus(`Saving playlist "${name}" with ${tracks.length} tracks...`);
    try {
      const trackIds = tracks.map((t) => t.id);
      // Playlists created from this page are always private.
      const playlist = await createPlaylist(name, trackIds, true);
      if (playlist && playlist.permalink_url) {
        setStatus('Saved! ', false, { href: playlist.permalink_url, text: `Open "${name}"` });
      } else {
        setStatus('Saved!');
      }
    } catch (e) {
      setStatus(`Failed to save playlist: ${e.message}`, true);
    }
  }

  // ---------------------------------------------------------------------
  // URL <-> page sync, and auto-close when the user navigates via SC's own
  // SPA router
  // ---------------------------------------------------------------------
  function hookHistoryForAutoClose() {
    const origPushState = history.pushState;
    history.pushState = function (...args) {
      // Compare path+search across the call: a fragment-only change is either
      // us opening our own page (setPageHash) or something harmless, and must
      // NOT be treated as navigating away. Anything else is real navigation.
      const before = urlWithoutHash();
      origPushState.apply(this, args);
      if (before !== urlWithoutHash() && isPageOpen()) togglePage(false);
    };
    // Both of these are handled by syncFromUrl rather than an unconditional
    // close, so back/forward move between "our page open" and "not open"
    // instead of only ever closing it. A real navigation lands on a URL
    // without our fragment, which syncFromUrl also reads as "close".
    window.addEventListener('popstate', syncFromUrl);
    window.addEventListener('hashchange', syncFromUrl);
  }

  // A window.__scFilterDebug object used to live here, exposing apiRequest,
  // createPlaylist, pageState and friends for live console debugging. Removed
  // for release: it's development scaffolding, and handing out request and
  // playlist-creation helpers is exactly the kind of surface an add-on reviewer
  // looks at. (In Firefox, content-script globals aren't reachable from page
  // JS, so it was never a live vulnerability -- just needless exposure.)
  // To debug again, re-add it temporarily rather than shipping it.

  if (window.top === window.self) {
    // Fire-and-forget: nothing below depends on it, and a load is never in
    // flight this early, so there's no cache to pull out from under.
    clearLikesCache();
    startNavWatcher();
    hookHistoryForAutoClose();
    // The location watcher is NOT started here: togglePage() runs it only while
    // our page is actually open, since closing that page is its only job.
    //
    // Opens our page straight away if this load came from a bookmarked
    // ...#customfeed URL. Runs last so the nav watcher has already had its
    // first attempt at injecting the nav item (which the "selected" styling
    // depends on); if injection hasn't happened yet, injectNavButton() applies
    // the selected state itself once it succeeds.
    syncFromUrl();
  }
})();
