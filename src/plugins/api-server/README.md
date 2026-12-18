# Playlist library API proof of concept

## Phone integration contract: expanded browsing milestone

The browsing, management and player snapshot routes below extend the existing
playlist API. The existing routes remain compatible. All HTTP routes use the existing Bearer authorization and all
WebSocket connections use `/api/v1/ws?token=...`.

### Lock-screen and notification controls (existing)

`GET /api/v1/player` returns the authoritative reconnect snapshot:
`{song?,isPlaying,position,volume,muted,sampledAt}`. `position` and song duration
are seconds; `sampledAt` is Unix epoch milliseconds. The snapshot reads the
current laptop media element, rather than extrapolating cached progress. It
returns 503 while the player page is unavailable. `song` is omitted with no
current track; native Electron image objects are never serialized. Standalone
songs omit `song.playlistId`; the native player's null context is not an
unavailable-player error and never retains a previous playlist.

`GET /api/v1/song` returns `204` when no song is known, otherwise a metadata object:
`videoId`, `title`, `artist`, `album?`, `imageSrc?` (artwork URL), `songDuration`
(seconds), `elapsedSeconds?` (seconds), `isPaused?`, `playlistId?`, and `mediaType`.
The phone must display metadata from the laptop and must never play/proxy audio.

| Command | Request | Success |
| --- | --- | --- |
| Pause/resume | `POST /api/v1/pause`, `POST /api/v1/play` | 204 |
| Previous/next | `POST /api/v1/previous`, `POST /api/v1/next` | 204 |
| Seek | `POST /api/v1/seek-to` with `{"seconds":45}` | 204 |
| Remote volume | `POST /api/v1/volume` with `{"volume":40}` (0–100) | 204 |
| Volume snapshot | `GET /api/v1/volume` | `{"state":40,"isMuted":false}` |

WebSocket messages are partial state updates. Merge them into the last snapshot:

| `type` | Fields |
| --- | --- |
| `PLAYER_INFO` | `song?`, `isPlaying`, `position`, `volume`, `muted`, `sampledAt`, `repeat`, `shuffle` |
| `VIDEO_CHANGED` | `song`, `position` |
| `PLAYER_STATE_CHANGED` | `isPlaying`, `position` |
| `POSITION_CHANGED` | `position` |
| `VOLUME_CHANGED` | `volume`, `muted` |
| `REPEAT_CHANGED` | `repeat` |
| `SHUFFLE_CHANGED` | `shuffle` |

Progress and duration use seconds, volume uses 0–100. On reconnect, use the new
`PLAYER_INFO` and refresh `/player`; do not keep stale artwork or
extrapolate progress while paused/disconnected. Command acknowledgement is not
proof of a state change: consume the following authoritative event/snapshot.
Unauthorized WebSockets close with code 1008. No artwork proxy is required.

### Expanded browsing schemas and routes

`ContentItem` has `kind` (`song`, `album`, `artist`, `playlist`), `id`, `title`,
`subtitle`, `thumbnails: [{url,width?,height?}]`, `artists: [{id?,name}]`, and
optional `videoId`, `playlistId`, `duration`, `durationSeconds`, `index`,
`playable`, `setVideoId`, `saved`, `followed`, `editable`. `setVideoId` identifies
one playlist occurrence; duplicate video IDs must not be used as occurrence IDs.

`BrowsePage` is `{"items":ContentItem[],"nextCursor":string|null}` with optional
`sections:[{"title":string,"items":ContentItem[]}]`. Detail responses also include
`id`, `kind`, `title`, `subtitle`, `description`, `thumbnails`, `artists`, optional
`playlistId`, `saved`, `followed`, `editable`. Cursors are opaque, resource/query
scoped and expiring (10 minutes), and reset when the desktop API restarts.
Follow `nextCursor` until null; a service result may fit on a single page.
Preserve duplicates/unavailable rows and global indices. Legacy playlist detail
rows retain nullable `videoId`; unavailable rows cannot be played or edited by
video ID alone. Artist subscriptions are account follows, not artists inferred
from saved songs or albums.

| Method | Path/input | Result |
| --- | --- | --- |
| GET | `/api/v1/library/albums?cursor=` | Saved albums page |
| GET | `/api/v1/library/artists?cursor=` | Subscribed/followed artists page |
| GET | `/api/v1/library/liked-songs?cursor=` | Liked songs page |
| GET | `/api/v1/search?q=...&type=all|songs|albums|artists|playlists&cursor=` | Normalized search page; existing POST search stays compatible |
| GET | `/api/v1/albums/{id}?cursor=` | Album metadata and ordered tracks |
| GET | `/api/v1/artists/{id}?cursor=` | Artist metadata, popular songs and release sections |
| GET | `/api/v1/artists/{id}/releases?type=albums|singles&cursor=` | Navigable release page |
| GET | `/api/v1/home?cursor=` | Actual signed-in recommendations/mixes, grouped into sections |
| GET | `/api/v1/history?cursor=` | Actual listening history, preserving service order |
| POST | `/api/v1/playback` with `{videoId?,playlistId?,albumId?,index?:0,shuffle?:false}` | 202; play now with context; at least one ID is required |
| POST | `/api/v1/queue/actions` with `{videoId,mode:"next"|"queue"}` | 204; queue the song using the current laptop queue |
| POST | `/api/v1/library/playlists` with `{title,privacy:"PRIVATE"}` | Mutation result with top-level `id` and optional `resource` metadata |
| PATCH | `/api/v1/library/playlists/{id}` with `{title}` | Mutation result |
| POST | `/api/v1/library/playlists/{id}/tracks` with `{videoIds:string[]}` | Add songs; duplicates are preserved |
| DELETE | `/api/v1/library/playlists/{id}/tracks` with `{items:[{videoId,setVideoId}]}` | Remove exact occurrences |
| PATCH | `/api/v1/library/playlists/{id}/tracks/order` with `{setVideoId,afterSetVideoId:string|null}` | Move exact occurrence; null means first |
| PUT | `/api/v1/library/playlists/{id}/saved` with `{saved:boolean}` | Save/unsave playlist |
| PUT | `/api/v1/albums/{id}/saved` with `{saved:boolean}` | Save/unsave album |
| PUT | `/api/v1/artists/{id}/followed` with `{followed:boolean}` | Follow/unfollow artist |

Mutation responses contain `status:"confirmed"|"submitted"`, optional resource
metadata, and `verified:boolean`. Creation also returns a top-level `id`, even
when the service has not made the new resource readable yet. Only confirmed
fresh readback sets `verified:true`. Readback retries never repeat a write.
`submitted` means accepted but not yet independently confirmed; refresh the
resource before deciding whether another action is necessary. Do not retry an
accepted create/add/move automatically. Play/queue acknowledgements likewise
require checking `/player` and the current queue for completion.
Uneditable resources return 403; stale occurrence IDs return 409; unsupported
service shapes return 502 with `UNSUPPORTED_RESPONSE`. Other existing error
semantics remain. No arbitrary browse URL, raw endpoint or renderer code is
accepted from clients. Playlist deletion is outside this milestone.

This extension adds library browsing to the existing API Server plugin. The
desktop player performs `/browse` requests through its own
`ytmusic-app.networkManager`, just as the existing search API does. Google session
material stays in that player. API responses contain allowlisted metadata and
opaque pagination cursors, rather than raw YouTube responses.

## Endpoints

All routes use the API server's existing JWT and authorized-client middleware.
`AuthStrategy.NONE` also works as before. The plugin's `/swagger` and `/doc`
endpoints include these operations.

| Method | Path | Result |
| --- | --- | --- |
| GET | `/api/v1/library/playlists?cursor=...` | Account playlist metadata page |
| GET | `/api/v1/library/playlists/{id}?cursor=...` | Playlist track page; does not navigate or change the queue |
| POST | `/api/v1/library/playlists/{id}/play` | Submits selected-song playback with playlist context |

The library response is:

```json
{
  "items": [{
    "id": "PL_example",
    "title": "Saved playlist",
    "subtitle": "Creator • 25 songs",
    "thumbnails": [{ "url": "https://example.com/cover.jpg", "width": 120 }]
  }],
  "nextCursor": null
}
```

The track response includes the playlist `id`, plus `items` with `videoId`,
`title`, `subtitle`, `duration` (display text), `index` (zero-based position across
all pages), `playable`, and `thumbnails`. Unavailable rows remain in the list with
`playable: false` and possibly `videoId: null`; duplicates remain separate rows.
Counts and artist text stay in the localized subtitle: this proof of concept does
not guess numeric counts from translated strings.

Omit `cursor` for the first page. Pass `nextCursor` back to the same resource for
each subsequent page until it is null. Cursors expire after ten minutes, are
limited to 256 in memory, and do not survive API plugin restarts. On expiry,
eviction or account switching, restart browsing from the first page. Page sizes
are selected by YouTube Music. Playlists can change between pages; refresh before
selecting a song if the list has been edited.

Send the selected playable row's `videoId` and global `index` together:

```http
POST /api/v1/library/playlists/PL_example/play
Content-Type: application/json
Authorization: Bearer YOUR_EXISTING_API_ACCESS_TOKEN

{"videoId":"abcdefghijk","index":4}
```

The response is `202 {"status":"accepted"}`. The desktop receives
`/watch?v=abcdefghijk&list=PL_example&index=5`; the playlist is retained for
subsequent playback. Playback uses a same-origin page navigation, which reloads
the player using its existing session. This acknowledges navigation submission, not audible playback
or a confirmed queue replacement. Check the existing `/api/v1/song` and
`/api/v1/queue` endpoints to observe the resulting state. Matching the video and
index to the chosen playlist is the caller's responsibility; the endpoint does
not fetch every preceding page to revalidate membership. Shuffle and queue-append
modes are outside this proof of concept.

IDs accept ASCII letters, digits, `_` and `-` (maximum 256 characters). Video IDs
have 11 characters. Indices must be integers from zero through 1,000,000. The
required JSON body accepts only `videoId` and `index`, with a 1024-byte body limit.

| HTTP | Error code / meaning |
| --- | --- |
| 400 | `INVALID_REQUEST`, `INVALID_CURSOR`, or the framework's malformed-JSON error |
| 401 | Existing API authorization failed |
| 404 | `NOT_FOUND`, if YouTube returns an explicit 404 error envelope |
| 409 | `SIGN_IN_REQUIRED` in the desktop YouTube Music page |
| 413 | Play request body too large |
| 502 | `UPSTREAM_ERROR` or `UNSUPPORTED_RESPONSE` after a YouTube response change |
| 503 | `PLAYER_UNAVAILABLE` while the desktop page is absent, loading or redirected |
| 504 | `TIMEOUT` after 15 seconds waiting for the renderer |

YouTube's internal API can change. A request timeout does not cancel an already
running browse request; browsing does not modify playback. Expired play requests
are checked inside the page before navigation.

## Run an isolated build on Linux

From the checkout:

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm exec electron tools/playlist-api-dev.mjs
```

The launcher sets a separate Electron user/session-data directory **before**
loading the app. Its default directory is `/tmp/pear-desktop-playlist-api-dev`;
override it with `PEAR_PLAYLIST_PROFILE=/absolute/path`. The launcher does not read
an existing profile. On first creation, it enables the API
on **127.0.0.1:26539** with normal authorization, and disables automatic updates
and playback resume. The installed player and its port 26538 remain separate.
The launcher also disables URL-handler registration and autostart changes for
this development process.
The profile contains normal local session data after sign-in; keep it private.
The `/tmp` profile may be removed by the operating system on reboot.

To let a phone on the same Tailnet reach this isolated API, first check
`tailscale ip -4`, then launch with that address:

```bash
PEAR_PLAYLIST_HOST=100.105.25.6 pnpm exec electron tools/playlist-api-dev.mjs
```

Use the laptop's current Tailscale IPv4 address, rather than copying the example
for another host. The optional hostname accepts only `127.0.0.1` or IPv4 addresses
in Tailscale's `100.64.0.0/10` range. It updates only the development API's hostname,
port 26539 and normal authorization strategy through Pear's existing settings
IPC. Authorized clients, API secrets and the signed-in session are preserved.
The setting persists in that development profile. Use
`PEAR_PLAYLIST_HOST=127.0.0.1` to return it to loopback. New profiles still default
to loopback when the option is omitted. No wildcard/public binding or Funnel is
configured. On the phone, use that hostname and port and approve its first API
authorization request in the development player.

Sign in directly in the isolated player's Google UI. Request an API token with
the existing `POST /auth/{client-id}` flow and approve the prompt in that isolated
window. No cookie export is needed. Use `/swagger` on port 26539 to browse the
API. Use loopback for local testing, or the explicit Tailscale binding above for
the phone.

## Validation

```bash
pnpm exec playwright test tests/api-library.test.ts tests/api-browse.test.ts --reporter=line
pnpm typecheck
pnpm exec tsc -p tsconfig.test.json --noEmit
pnpm build
PEAR_PLAYLIST_ELECTRON_TEST=1 pnpm exec playwright test tests/api-library-electron.test.ts --reporter=line
```

The focused tests use synthetic response fixtures derived from the raw renderer
contracts in the already-declared `youtubei.js` dependency. Library discovery's
browse ID is also used by
[ytmusicapi](https://github.com/sigma67/ytmusicapi/blob/main/ytmusicapi/mixins/library.py).
The opt-in Electron test uses a new test profile and does not sign in or play
audio. It checks built-route authorization and all three API operations against a
controlled Chromium page, including synthetic signed-out behavior and captured
navigation. It requires an available desktop and free port 26539.
The signed-in development checks on 2026-12-17 verified:

- Account playlists, 54 liked songs, saved albums (initially empty), and 52
  subscriptions across pages of 25 and 27 without overlap.
- All five search categories, search continuation, album metadata/tracks, artist
  popular songs and navigable albums/singles, Home sections and continuation,
  and listening history. Browsing while playing preserved the video, playing
  state and queue, with progress continuing to advance.
- A selected second album track, its actual next queued track, album play-all,
  native shuffle with changed queue order, personalized mix playback, play-next
  and queue append. Checks read actual player/queue state after acknowledgements.
- Standalone search-song playback, advancing progress/artwork, and switching
  from an album to a standalone song with cleared HTTP/WebSocket playlist
  context. A native null playlist ID is normalized to absent context.
- Private playlist create/rename/add, duplicate occurrences, move-first,
  move-after and exact-occurrence removal. Two clearly named private test
  playlists remain empty; no existing personal playlist was edited or deleted.
- Album save/unsave and artist unfollow/follow with confirmed membership
  readback and restored initial state. Playlist save readback was confirmed in
  one check but can lag subsequent requests; such responses truthfully remain
  `submitted`. Final unsave/absence was confirmed.
- HTTP 401 and WebSocket 1008 for missing authorization, authorized reconnect
  metadata/artwork, live progress and pause/resume/volume events, seeking at
  zero, and native MPRIS playing/paused/position agreement. Original playback
  was restored after checks.

Large playlist continuation and unavailable rows remain fixture-tested: the
account playlists used in these checks did not offer a track continuation.
Service response shapes can change independently of Pear. Unsupported shapes
fail explicitly instead of returning invented or empty metadata.
