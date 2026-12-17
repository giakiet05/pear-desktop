# Playlist library API proof of concept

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
pnpm exec playwright test tests/api-library.test.ts --reporter=line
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
The signed-in development smoke check on 2026-12-17 verified library listing,
track browsing during active playback without changing the video or queue, and
starting a non-first track with the correct playlist context and following queue
item. Playback progress advanced through both the HTTP/WebSocket APIs and the
desktop's native MPRIS player state. The library and all account playlists in that
check fit on single pages, so continuation behavior remains covered by synthetic
tests rather than a live large-playlist check.
