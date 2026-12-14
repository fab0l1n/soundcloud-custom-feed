# SoundCloud Custom Feed — notes for working on this code

Firefox MV3 extension that adds a "Custom Feed" page to soundcloud.com. See
`README.md` for what it does (it also holds the AMO listing text). This file
covers *why* it is built the way it is. Most of it was learned the hard way, so
read it before "cleaning up" anything that looks odd.

Status: v1.0.0, signed via AMO's **unlisted** channel ("On your own"). It has
no public listing, on purpose.

## Layout

```
extension/            ← the add-on itself; ships as-is, no build step
  manifest.json
  content.js          ← everything on soundcloud.com (~2300 lines)
  styles.css          ← the Custom Feed page
  widget-auth.js      ← runs INSIDE the w.soundcloud.com iframe
  widget-theme.css    ← dark theme for that iframe
README.md             ← user-facing description / AMO text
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

Playback uses the official Widget API (`SC.Widget`), not raw stream URLs. MV3
content scripts can't load remote scripts, so `content.js` injects a small
bridge into the page's **main world**, which owns the iframe and the widget. The
content script talks to it via `postMessage`.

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

- Add-on ID `soundcloud-custom-feed@fabianheck` is needed for signing and update
  matching.
- `browser_specific_settings.gecko.data_collection_permissions:
  {required: ["none"]}` is mandatory for new extensions.
- `strict_min_version` is 140.0. Firefox for Android only supports that key from
  142, which causes the one compatibility warning.
- Last validation: 0 errors, 10 warnings (9 × `UNSAFE_VAR_ASSIGNMENT` for
  `innerHTML`, plus the Android one). Escaping does **not** silence the
  `innerHTML` warnings; only `createElement`/`textContent` does.
- Lint: `npx web-ext lint --source-dir extension`
- Package from **inside** `extension/` so the manifest sits at the archive root:
  `zip -r -X ../soundcloud-custom-feed-<version>.zip .`

## Open items (none blocking)

1. `permalink_url`, `artwork_url` and `avatar_url` are interpolated **unescaped**
   into `href`/`src` inside `innerHTML`, while the text next to them is escaped.
   The values come from SoundCloud's API, so this isn't a live exploit, but it is
   inconsistent.
2. Raising `strict_min_version` to 142 would clear the Android warning.
3. `widget-auth.js` (~line 107) assigns a static SVG constant to `innerHTML`.
   Building it with DOM calls would drop one lint warning.
4. The reconnect button also likes the current track. Accepted deliberately (see
   above).
5. The nav watcher polls every 2 s for the life of the tab. This is
   **necessary**, because it injects the entry point. It costs about 0.0085 ms
   per tick (about 15 ms CPU per hour). Don't optimise it away. The location
   watcher is already limited to while the page is open.

## Working practices

- **Verify against live data, don't assume.** Several confident hypotheses
  turned out wrong: empty request body, missing auth header, service-worker
  interception, silent widget reconnect.
- **Screenshot visual changes.** A numeric width check once passed while the
  text was visibly clipped, because the test styles were missing a rule that the
  real CSS had.
- Never commit HAR captures unredacted: they contain the live
  `Authorization: OAuth` token and session cookies.
