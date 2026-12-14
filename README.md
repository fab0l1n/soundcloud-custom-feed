# SoundCloud Custom Feed

A Firefox extension that adds a **Custom Feed** page to soundcloud.com. It builds
a feed from the tracks liked by the profiles you follow, and you decide which
profiles to draw from and which tracks make the cut.

**AI disclosure:** This extension was built with the help of AI tools, which
wrote most of the code, tests and documentation under the maintainer's
direction. It may contain mistakes; please report problems as an
[issue](https://github.com/fab0l1n/soundcloud-custom-feed/issues).

## Features

- **Combine profiles:** in *OR* mode a track qualifies if any selected profile
  liked it; in *AND* mode, only if all of them did. Your own profile is pinned at
  the top. The **fetch cap** (default 500 likes per profile) sets how far back
  the extension reads.
- **Filter instantly:** filters work on the tracks already loaded, so changing
  one never triggers a new fetch.
  - **Posted between:** a date (`31.07.2026`) or a number of days ago (`7`).
  - **Likes, Plays:** minimum and maximum counts.
  - **Duration:** `2:30`, or plain minutes.
  - **Text search** (title, artist, description) and **genre/tag**: every word
    you type must match, in any order.
- **Sort and trim:** sort by date, likes, plays, length, *Liked by* (how many
  selected profiles liked it), *Recently liked*, or shuffle. **Limit** keeps the
  top N, which also limits what is played and saved.
- **Presets:** save named profile sets and filter sets. A date saved as a number
  of days stays relative, so `7` always means the last week.
- **Play and save:** play tracks in SoundCloud's embedded player, optionally
  continuing through the list. The queue is a snapshot, so changing filters
  doesn't disturb what's playing. **Save as Playlist** stores the shown tracks
  as a private playlist.
- **Bookmarkable:** the page lives at `#customfeed`, and Back/Forward work as
  expected.

## Install

Requires Firefox 142 or newer.

- **Signed build:** download
  [`soundcloud-custom-feed.xpi`](https://github.com/fab0l1n/soundcloud-custom-feed/releases/latest/download/soundcloud-custom-feed.xpi)
  from the latest release and open it in Firefox. It is signed through AMO's
  unlisted channel (no public listing) and updates itself from this repo's
  releases.
- **Development:** open `about:debugging` → *This Firefox* → *Load Temporary
  Add-on…* and pick `src/manifest.json`.

## Privacy

Everything runs locally in your browser, using the SoundCloud session you're
signed in to. Nothing is collected or sent anywhere except SoundCloud's own API.
Followings are cached for an hour and liked tracks only until the next page
load. Presets stay in local storage until you delete them.

## Development

`src/` is the whole add-on. It ships as written, with no build step.
Implementation notes (SoundCloud's private API, the embedded player, release
steps) are in [CLAUDE.md](CLAUDE.md).

This is a personal project, written with substantial help from an AI assistant
and tested against the live SoundCloud API. It has not been professionally
audited.
