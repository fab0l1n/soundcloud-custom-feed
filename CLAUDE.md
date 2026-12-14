# SoundCloud Custom Feed — notes for working on this code

Firefox MV3 extension that adds a "Custom Feed" page to soundcloud.com. See
`README.md` for what it does (it also holds the AMO listing text). This file
covers *why* it is built the way it is. Most of it was learned the hard way, so
read it before "cleaning up" anything that looks odd.

Status: v1.0.3. Signed via AMO's **unlisted** channel ("On your own") and released on GitHub by a workflow (see Release). It has
no public listing, on purpose.

## Layout

```
src/                  ← the add-on itself; ships as-is, no build step
  manifest.json
  content.js          ← everything on soundcloud.com (~2300 lines)
  widget-bridge.js    ← MAIN-world script on soundcloud.com that drives the player
  styles.css          ← the Custom Feed page
  widget-auth.js      ← runs INSIDE the w.soundcloud.com iframe
  widget-theme.css    ← dark theme for that iframe
README.md             ← user-facing description
.github/workflows/release.yml  ← signs and releases on a version bump (see Release)
scripts/updates-json.mjs       ← writes updates.json for that workflow; not shipped
.output/              ← local test packages (git-ignored)
```

**No build tooling, keep it that way.** Because the files ship exactly as
written, AMO's "minifiers/bundlers?" question is answered *No* and no source
upload is needed. Adding a bundler would mean submitting sources on every
release.

## SoundCloud api-v2

`api-v2` is private and undocumented. The public docs at
developers.soundcloud.com describe a *different* API (`api.soundcloud.com`) and
have actively misled us. **Method that works:** do the action in SoundCloud's
own UI with the Network panel open, export the HAR, and replicate the request
exactly. Capture the real request before theorising.

- **`Authorization: OAuth <token>` is mandatory** for account-scoped endpoints.
  Cookies + `client_id` alone give 401 on `/me` (while `/users/{id}` and
  `/users/{id}/followings` still return 200). The token comes from the
  `oauth_token` cookie (not httpOnly, not in localStorage). `apiRequest()` reads
  it on every request because it rotates. (It once worked without us setting the
  header — something unidentified attached it. Don't rely on that.)
- **Playlist creation: `tracks` must be bare numeric IDs**:
  `{"playlist": {"title": "...", "sharing": "private", "tracks": [2272280573]}}`.
  Both `[{id: 123}]` and `[{urn: "soundcloud:tracks:123"}]` fail with
  `400 {"errors":["Unable to parse JSON"]}`. The message is misleading: the body
  is valid JSON, but the API expects an array of longs. The public docs show the
  `urn` form, which is wrong here.
- **`client_id`** is scraped from SoundCloud's JS bundles on `a-v2.sndcdn.com`
  (fetch homepage HTML, regex the script URLs). **That is why the
  `a-v2.sndcdn.com` host permission exists.** The host never appears as a
  literal, so it looks unused. It isn't. Cached with a 7-day TTL; a 401/403
  triggers at most one re-scrape per page load (it downloads several MB).
- **DataDome** (`geo.captcha-delivery.com`) can 403 mutating endpoints when the
  session looks suspicious. Browsing soundcloud.com normally clears it. Don't
  script around it.
- Track objects from `/users/{id}/track_likes` carry `title`, `description`,
  `genre`, `tag_list`, `user.username` and `publisher_metadata.artist`. The text
  search and genre filters use all of them.

## Embedded player (w.soundcloud.com)

Playback uses the official Widget API (`SC.Widget`), not raw stream URLs. The
API is a remote script and needs page globals, so `widget-bridge.js` runs in the
page's **main world** (`"world": "MAIN"` in the manifest, Firefox 128+). It owns
the iframe and the widget, and `content.js` talks to it only via `postMessage`.
(It used to be injected as an inline `<script>`, which depended on SoundCloud's
content security policy allowing that.) The message names and the
`sc-filter-widget-bridge` target string must match in both files.

- **Playback errors:** if a track fails during auto-advance, it is skipped with a
  status message. If it fails after a click, the track opens on SoundCloud
  instead. Opening a tab without a recent click would be blocked as a popup.

- **`widget.load(url, options)` does not inherit display settings** from the
  embed URL; unspecified options reset to defaults. Always pass
  `WIDGET_DISPLAY_OPTS` on every load (otherwise track 1 looks different from
  the rest).
- The widget is a **separate OAuth app** (`client_id`
  `gqKBMSuBw5rbN9rDRYPqKNvF17ovlObu`), independent of the site session and of our
  api-v2 access.
- Its token is in `localStorage["WIDGET::local::auth"]` on w.soundcloud.com as
  `{oauth_token, me}`. It is a JWT with `exp − iat` = exactly 3600 s. No refresh
  token is stored, and refreshing needs a client secret, so **it cannot renew
  silently**.
- **Signed out = empty object `{}`**, not a missing key. `widget-auth.js` treats
  `{}` as disconnected, but an unrecognised shape as "unknown" and leaves the UI
  alone. This fail-open is deliberate, so a format change can't hide working
  buttons.
- Reloading the iframe does **not** silently reconnect (tested, despite the
  `fast-connect` scope).
- An API call **cannot** raise the auth prompt; only a user action inside the
  widget can. Every such action has a side effect. The "disconnected" button
  therefore reconnects by forwarding a click to the Like button, which **also
  likes the current track**. The user chose this deliberately after trying the
  alternatives. Don't "fix" it.

- **Our embed is marked** with the `sc_filter_embed=1` URL parameter (added in `widget-bridge.js`'s
  `buildSrc`). The manifest injects `widget-auth.js` and `widget-theme.css` into
  *every* w.soundcloud.com frame, including players embedded on other websites.
  So `widget-auth.js` exits unless the parameter is present, and otherwise sets
  `html.sc-filter-themed`. Every rule in `widget-theme.css` must be scoped to
  that class.

### Dark theme for the widget (`widget-theme.css`)

The widget has no dark mode. The overrides target its *real* classes, read from
its stylesheet source, not guessed:

- Backgrounds: `.g-background-default`, `.sc-background-light`,
  `.sc-background-white`.
- The "white border" is `.g-shadow-inset` (white inset ring) plus `.widget`'s
  `#e5e5e5` border.
- `.g-text-shadow` is a white emboss that reads as a halo on dark.
- Title `a.title__h2`, artist `a.title__h1`. Both need an explicit `font-family`
  (the widget uses Inter).
- Like/Buy icons are monochrome dark-grey PNGs on `::before`, hence
  `filter: invert(1)`. Selected/active states are excluded so the orange
  "liked" heart isn't hue-shifted.
- In the disconnected state, hide **every child** of `.soundHeader__buttons`,
  not `.sc-button-like`, because the Like button only exists when signed in.

**Testing caveat:** a browser's forced/auto dark mode repaints pages *and* skews
`getComputedStyle`. Verify authored colours from the raw stylesheet text.

## Building HTML

Track titles, genres, tags and descriptions are written by any uploader, so
treat them as hostile. **No HTML strings anywhere:** every element is built with
`el(tag, attrs, ...children)` and SVG icons with `icon(name)` (both in
`content.js`). Children given as strings become text nodes and attributes go
through `setAttribute`, so uploader text can only ever be text. URLs for
`href`/`src` still go through `safeUrl()` (https only; anything else becomes
`''` or `'#'`).

Don't reintroduce `innerHTML`, `insertAdjacentHTML` or
`createContextualFragment` (the linter flags them). `DOMParser` is *not* flagged
but is the same thing in other clothes, so don't use it either.

## Browser / CSS gotchas

- `scrollbar-width` is **not inherited** (`scrollbar-color` is). Declare it on
  each scrolling element.
- Native `alert`/`prompt` are tab-modal and freeze JS in every frame, including
  the widget. HLS/MSE playback needs the main thread, so a native dialog
  **stalls playback**. Use the in-page `askForText()` instead.
- Firefox's `<input type="date">` display format can't be forced to dd.mm.yyyy
  from the page. Hence custom text inputs, plus a hidden native input used only
  for `showPicker()`.
- Hiding individual `<option>` elements is inconsistent across browsers. Add or
  remove the node instead.
- `content_scripts` run in the top frame only by default. The widget scripts need
  `all_frames: true`.
- **A stale temporary add-on** caused two long detours. If a change seems not to
  apply at all, fully remove and re-add the add-on before suspecting the code.

## Release (AMO)

**Releases are automatic.** Bump `version` in `src/manifest.json` in a PR and
merge it to `main`. `.github/workflows/release.yml` then:

1. reads the version and stops if tag `v<version>` exists (merges without a
   bump release nothing). It fails on a four-part test version.
2. lints, then runs `web-ext sign --channel unlisted --source-dir src`, waiting
   up to 30 minutes for AMO.
3. creates tag and GitHub release `v<version>` with
   `soundcloud-custom-feed-<version>.xpi`, a fixed-name
   `soundcloud-custom-feed.xpi` (stable `…/releases/latest/download/` link for
   first installs) and `updates.json`.

Installed copies check `gecko.update_url`
(`…/releases/latest/download/updates.json`) daily and update from it. 1.0.0 has
no `update_url`, so a copy of it must install one newer release by hand once.

- Secrets `AMO_JWT_ISSUER` / `AMO_JWT_SECRET` (AMO → Developer Hub → Tools →
  Manage API Keys) are set per repo; the same key pair is used by
  `find-steam-games-in-common`. Regenerating it on AMO invalidates the old pair
  in **both** repos.
- Signing fails until AMO's current developer agreements are accepted in the
  Developer Hub.
- No `--upload-source-code`: nothing is minified or bundled.
- `update_url` is only allowed for self-distributed (unlisted) add-ons. Lint with
  `--self-hosted`, or the default listed mode reports it as an error. Going
  listed would mean removing it.
- Version history: 1.0.0 signed by hand; 1.0.1 and 1.0.2 were never signed;
  1.0.3 is the first workflow release.

- Add-on ID `soundcloud-custom-feed@fabianheck` is needed for signing and update
  matching.
- `browser_specific_settings.gecko.data_collection_permissions:
  {required: ["none"]}` is mandatory for new extensions.
- `strict_min_version` is 142.0. `data_collection_permissions` needs 140 on
  desktop but 142 on Firefox for Android; at 140 the linter warned
  (`KEY_FIREFOX_ANDROID_UNSUPPORTED_BY_MIN_VERSION`). Raised in 1.0.3 because
  140/141 are old enough not to matter.
- Last validation: 0 errors, 0 warnings. The 9
  `UNSAFE_VAR_ASSIGNMENT` warnings for `innerHTML` are gone since the switch to
  DOM building (escaping alone had not silenced them).
- Lint: `npx web-ext lint --self-hosted --source-dir src`
- Package: `npx web-ext build --source-dir src --artifacts-dir .output/firefox_mv3 --overwrite-dest`
  writes `.output/firefox_mv3/soundcloud_custom_feed-<version>.zip` with the manifest at the
  archive root. (This machine has no `zip` command; web-ext only zips, it doesn't
  bundle, so the "no build tooling" rule still holds.)

## Local test builds

- For day-to-day testing no package is needed: `about:debugging` → *This
  Firefox* → *Load Temporary Add-on…* → `src/manifest.json`. It stays loaded
  until Firefox restarts; click *Reload* there after changing files. It uses the
  same add-on ID as the signed release, so it replaces an installed copy for
  that session.
- Packages for testing go to `.output/firefox_mv3/` (git-ignored; one folder,
  overwritten each build), built with the
  `web-ext build` command above.
- **Is the new build really loaded?** Give test builds a fourth version part
  (`1.0.0.1`, `.2`, …) so `about:debugging` shows which one runs. Set the final
  version only for the release commit. Release versions must keep increasing.

## Open items (none blocking)

1. The reconnect button also likes the current track. Accepted deliberately (see
   above).
2. The nav watcher polls every 2 s for the life of the tab. This is
   **necessary**, because it injects the entry point. It costs about 0.0085 ms
   per tick (about 15 ms CPU per hour). Don't optimise it away. The location
   watcher is already limited to while the page is open.

Decided against, don't raise again: verifying the 500-track playlist cap
(`PLAYLIST_MAX_TRACKS`) against api-v2.

## Working practices

- **Verify against live data, don't assume.** Several confident hypotheses
  turned out wrong: empty request body, missing auth header, service-worker
  interception, silent widget reconnect.
- **Screenshot visual changes.** A numeric width check once passed while the
  text was visibly clipped, because the test styles were missing a rule that the
  real CSS had.
- Never commit HAR captures unredacted: they contain the live
  `Authorization: OAuth` token and session cookies.
