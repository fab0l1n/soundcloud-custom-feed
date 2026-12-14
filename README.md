# SoundCloud Custom Feed

> **How this was built:** this extension was written with substantial help from
> an AI assistant. Its behaviour has been tested against the live SoundCloud API
> rather than assumed, but it remains a personal project, not professionally
> audited software. Worth knowing, since it runs against your signed-in
> SoundCloud session.

## Short version (for the AMO description field)

Adds a "Custom Feed" page to SoundCloud that builds a listening feed out of the
tracks liked by the people you follow.

Pick which profiles to draw from, decide whether a track qualifies if *any* of
them liked it or only if *all* of them did, then narrow the result with filters
for post date, play and like counts, duration, genre and free text. Sort it,
cap it to the top N, play it inline, and save the result as a private playlist.
Profile selections and filter combinations can be saved as named presets.

Everything runs locally in your browser against your own SoundCloud session.
No data is collected, and nothing is sent anywhere.

Built with substantial help from an AI assistant.

---

## What problem it solves

SoundCloud's own feed shows you everything the people you follow do, in one
undifferentiated stream, with no way to say "only tracks that both of these two
DJs liked" or "only things liked in the last week that are longer than six
minutes".

This extension inverts that: you choose the people, you choose the rules, and
you get a list you can actually play or keep.

## How it works

The page has two halves. The left half decides **which tracks get loaded**; the
right half decides **which of those you end up seeing**. That distinction
matters, because the two behave differently.

### Loading (left side)

Choose the profiles to draw from. Your own profile is pinned at the top of the
list, so you can include your own likes alongside everyone else's.

**Match mode** decides how multiple profiles combine:

- **OR** — a track qualifies if *any* selected profile liked it. Use this to
  widen your feed.
- **AND** — a track qualifies only if *every* selected profile liked it. Use
  this to find overlap between people whose taste you trust.

**Max tracks fetched per profile** caps how far back the extension reads into
each profile's likes, most recent first. It defaults to 500. Raising it finds
older material at the cost of a slower load; leaving the field empty falls back
to the default.

Pressing **Load tracks** fetches the likes for each selected profile and
combines them according to the match mode. This is the only step that talks to
SoundCloud's servers, so it's the only slow one.

### Filtering (right side)

Filters apply instantly to the tracks already loaded — they never trigger a new
fetch. Changing a filter re-renders the list immediately, so you can explore
freely without waiting.

- **Posted between** — accepts either a date (`31.07.2026`) or a plain number
  meaning "that many days ago", so `7` means the last week. The calendar button
  opens a date picker. Both ends are inclusive, whole days.
- **Likes**, **Plays** — minimum and maximum counts.
- **Duration** — `2:30` style, or a bare number meaning minutes.
- **Text search** — every word you type must appear somewhere in the track
  title, the artist name, or the track description. Order doesn't matter, so
  `live remix` finds tracks that are both.
- **Genre / tag contains** — same all-words rule, matched against the track's
  genre and tags. After loading, clicking into this field suggests the three
  most common genres in your current results; clicking a suggestion adds it.

### Sorting and trimming

Above the results you can sort by newest, oldest, most likes, most plays,
longest, shortest, **Liked by** (how many of your selected profiles liked it),
**Recently liked** (the most recent like a track got from any selected profile),
or shuffle.

**Limit** caps the list to the top N of whatever order you've chosen. Note that
this affects what gets played and saved as well as what's displayed — a limit of
20 saves 20 tracks.

## Presets

Both halves of the page have their own presets, because they answer different
questions.

**Profile presets** remember a set of profiles together with the match mode and
the fetch cap. `None` and `All` are built in and can't be deleted.

**Filter presets** remember every field in the filters section. `Clear` is built
in and empties them all.

To save one, set things up the way you want and press **+**. If a preset is
currently selected, its name is pre-filled, and the button reads **Update**
instead of **OK** when the name you type already exists — so refining an
existing preset is a two-click operation. **−** deletes the selected preset.

One nicety: a date filter saved as a number stays relative. A preset saved with
`7` always means "the last seven days", not the specific week you created it in.

## Playing and saving

Press play on any row and the track opens in SoundCloud's embedded player above
the list. With **Continuous playback** ticked, the rest of the list plays after
it; the skip buttons move through the same queue.

The queue is a snapshot taken when you press play. If you change filters
mid-listen, whatever is already playing keeps playing through the list as it was
— it won't skip around or break underneath you.

**Save as Playlist** creates a private playlist from the tracks currently shown,
asking for a name first.

## Bookmarking

Opening the page adds `#customfeed` to the URL, so you can bookmark it and land
straight back in the Custom Feed. Back and forward move in and out of it as
you'd expect. Without the extension installed the link still resolves to a
normal, working SoundCloud page.

## Data and privacy

Everything happens locally in your browser, using the SoundCloud session you're
already signed in to. Nothing is collected, and nothing is transmitted anywhere
outside SoundCloud's own API.

Followings are cached for an hour and liked-track data only for the current
browsing session — it's cleared every time a SoundCloud page loads, so the
extension doesn't accumulate data over time. Your presets are stored locally
and kept until you delete them.
