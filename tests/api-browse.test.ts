import { OpenAPIHono } from '@hono/zod-openapi';
import { expect, test } from '@playwright/test';
import { jwt } from 'hono/jwt';

import {
  musicObject,
  parseBrowseResponse,
} from '../src/plugins/api-server/backend/browse-model';
import {
  MusicBrowseService,
  PlaylistRouteAdapter,
} from '../src/plugins/api-server/backend/browse-service';
import {
  publicSong,
  readMediaSnapshot,
} from '../src/plugins/api-server/backend/media';
import { registerBrowse } from '../src/plugins/api-server/backend/routes/browse';

import type { MusicObject } from '../src/plugins/api-server/backend/browse-model';
import type {
  LibraryRequest,
  LibraryResult,
} from '../src/plugins/api-server/backend/library-renderer';
import type { SongInfo } from '../src/providers/song-info';

const videoA = 'abcdefghijk';
const videoB = 'zzzzzzzzzzz';
const root = '/api/v1';

/** Builds a raw card with tracking fields that must remain desktop-only. */
function card(
  kind: 'song' | 'album' | 'artist' | 'playlist',
  id: string,
  occurrence = 'one',
  playable = true,
) {
  if (kind !== 'song')
    return {
      musicTwoRowItemRenderer: {
        title: { simpleText: `${kind} title` },
        subtitle: { simpleText: 'Subtitle' },
        navigationEndpoint: {
          browseEndpoint: { browseId: kind === 'playlist' ? `VL${id}` : id },
          clickTrackingParams: 'private-tracking',
        },
        thumbnailRenderer: {
          musicThumbnailRenderer: {
            thumbnail: {
              thumbnails: [
                {
                  url: 'https://example.com/art.jpg',
                  width: 200,
                  private: 'tracking',
                },
              ],
            },
          },
        },
      },
    };
  return {
    musicResponsiveListItemRenderer: {
      playlistItemData: {
        ...(id ? { videoId: id } : {}),
        playlistSetVideoId: occurrence,
      },
      isPlayable: playable,
      flexColumns: [
        {
          musicResponsiveListItemFlexColumnRenderer: {
            text: { simpleText: 'Song title' },
          },
        },
        {
          musicResponsiveListItemFlexColumnRenderer: {
            text: {
              runs: [
                {
                  text: 'Artist',
                  navigationEndpoint: {
                    browseEndpoint: { browseId: 'UC_artist' },
                  },
                },
              ],
            },
          },
        },
      ],
      fixedColumns: [
        {
          musicResponsiveListItemFixedColumnRenderer: {
            text: { simpleText: '3:12' },
          },
        },
      ],
      thumbnail: {
        musicThumbnailRenderer: {
          thumbnail: { thumbnails: [{ url: 'https://example.com/song.jpg' }] },
        },
      },
      menu: { trackingParams: 'private-menu' },
    },
  };
}

/** Builds a realistic library grid and optional legacy continuation. */
function grid(items: unknown[], continuation?: string) {
  return {
    contents: {
      sectionListRenderer: {
        contents: [
          {
            gridRenderer: {
              items,
              ...(continuation
                ? {
                    continuations: [{ nextContinuationData: { continuation } }],
                  }
                : {}),
            },
          },
        ],
      },
    },
  };
}

/** Builds a private editable playlist response with exact occurrence IDs. */
function playlist(
  items: { id: string; set: string }[],
  name = 'Private test',
  editable = true,
) {
  const header = {
    musicResponsiveHeaderRenderer: {
      title: { simpleText: name },
      subtitle: { simpleText: 'Owner' },
      buttons: [
        {
          musicPlayButtonRenderer: {
            playNavigationEndpoint: {
              watchEndpoint: { playlistId: 'PL_test', videoId: items[0]?.id },
            },
          },
        },
      ],
    },
  };
  return {
    contents: {
      twoColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    editable
                      ? {
                          musicEditablePlaylistDetailHeaderRenderer: {
                            playlistId: 'PL_test',
                            header,
                            editHeader: {
                              musicPlaylistEditHeaderRenderer: {
                                privacy: 'PRIVATE',
                              },
                            },
                          },
                        }
                      : header,
                  ],
                },
              },
            },
          },
        ],
        secondaryContents: {
          sectionListRenderer: {
            contents: [
              {
                musicPlaylistShelfRenderer: {
                  contents: items.map((item) =>
                    card('song', item.id, item.set),
                  ),
                },
              },
            ],
          },
        },
      },
    },
  };
}

/** Returns a successful scoped bridge response without account/session data. */
async function success(data: unknown): Promise<LibraryResult> {
  return { ok: true, data };
}

/** Creates an editable in-memory service fixture with actual service action names. */
function accountFixture() {
  let rows = [
    { id: videoA, set: 'first' },
    { id: videoA, set: 'duplicate' },
    { id: videoB, set: 'third' },
  ];
  let name = 'Private test';
  let editable = true;
  let saved = false;
  let followed = false;
  const requests: Extract<LibraryRequest, { operation: 'service' }>[] = [];
  const request = async (request: LibraryRequest): Promise<LibraryResult> => {
    if (request.operation !== 'service') return success(null);
    requests.push(request);
    if (request.endpoint === '/playlist/create') {
      name = String(request.body.title);
      rows = [];
      return success({ playlistId: 'PL_test' });
    }
    if (request.endpoint === '/browse/edit_playlist') {
      for (const action of request.body.actions as MusicObject[]) {
        if (action.action === 'ACTION_SET_PLAYLIST_NAME')
          name = String(action.playlistName);
        if (action.action === 'ACTION_ADD_VIDEO')
          rows.push({
            id: String(action.addedVideoId),
            set: `new_${rows.length}`,
          });
        if (action.action === 'ACTION_REMOVE_VIDEO')
          rows = rows.filter((row) => row.set !== action.setVideoId);
        if (
          action.action === 'ACTION_MOVE_VIDEO_AFTER' ||
          action.action === 'ACTION_MOVE_VIDEO_BEFORE'
        ) {
          const item = rows.find((row) => row.set === action.setVideoId)!;
          rows = rows.filter((row) => row.set !== item.set);
          const index =
            action.action === 'ACTION_MOVE_VIDEO_AFTER'
              ? rows.findIndex(
                  (row) => row.set === action.movedSetVideoIdPredecessor,
                ) + 1
              : rows.findIndex(
                  (row) => row.set === action.movedSetVideoIdSuccessor,
                );
          rows.splice(index, 0, item);
        }
      }
      return success({ status: 'STATUS_SUCCEEDED' });
    }
    if (
      request.endpoint === '/like/like' ||
      request.endpoint === '/like/removelike'
    ) {
      saved = request.endpoint === '/like/like';
      return success({});
    }
    if (request.endpoint.startsWith('/subscription/')) {
      followed = request.endpoint.endsWith('/subscribe');
      return success({});
    }
    if (request.body.browseId === 'FEmusic_liked_playlists')
      return success(grid(saved ? [card('playlist', 'PL_test')] : []));
    if (request.body.browseId === 'FEmusic_liked_albums')
      return success(grid(saved ? [card('album', 'MPRE_test')] : []));
    if (request.body.browseId === 'FEmusic_library_corpus_artists')
      return success(grid(followed ? [card('artist', 'UC_artist')] : []));
    if (request.body.browseId === 'UC_artist')
      return success({
        header: {
          musicImmersiveHeaderRenderer: {
            title: { simpleText: 'Artist' },
            subscriptionButton: {
              subscribeButtonRenderer: {
                channelId: 'UC_actual_channel',
                subscribed: followed,
              },
            },
          },
        },
        contents: { sectionListRenderer: { contents: [] } },
      });
    if (request.body.browseId === 'MPRE_test')
      return success({
        header: {
          musicResponsiveHeaderRenderer: {
            title: { simpleText: 'Album' },
            buttons: [
              {
                musicPlayButtonRenderer: {
                  playNavigationEndpoint: {
                    watchEndpoint: { playlistId: 'PL_test' },
                  },
                },
              },
            ],
          },
        },
        contents: {
          musicShelfRenderer: {
            contents: rows.map((row) => card('song', row.id, row.set)),
          },
        },
      });
    return success(playlist(rows, name, editable));
  };
  return {
    service: new MusicBrowseService(request),
    request,
    requests,
    setEditable: (value: boolean) => {
      editable = value;
    },
    getRows: () => rows,
  };
}

test('normalizes mixed private content without leaking raw navigation or tracking', () => {
  const parsed = parseBrowseResponse(
    grid([
      card('song', videoA),
      card('album', 'MPRE_test'),
      card('artist', 'UC_artist'),
      card('playlist', 'PL_test'),
    ]),
  );
  expect(parsed.page.items.map((item) => item.kind)).toEqual([
    'song',
    'album',
    'artist',
    'playlist',
  ]);
  expect(parsed.page.items[0]).toMatchObject({
    videoId: videoA,
    durationSeconds: 192,
    setVideoId: 'one',
    artists: [{ id: 'UC_artist', name: 'Artist' }],
  });
  expect(JSON.stringify(parsed.page)).not.toContain('private-');
  expect(JSON.stringify(parsed.page)).not.toContain('browseEndpoint');
});

test('playlist details retain exact duplicate/unavailable positions and private ownership', () => {
  const raw = playlist([
    { id: videoA, set: 'one' },
    { id: '', set: 'unavailable' },
    { id: videoA, set: 'two' },
  ]);
  const parsed = parseBrowseResponse(
    raw,
    { id: 'PL_test', kind: 'playlist' },
    100,
  );
  expect(parsed.page).toMatchObject({
    title: 'Private test',
    editable: true,
    privacy: 'PRIVATE',
  });
  expect(parsed.page.items).toHaveLength(3);
  expect(parsed.page.items.map((item) => item.index)).toEqual([100, 101, 102]);
  expect(parsed.page.items[1]).toMatchObject({
    id: '',
    playable: false,
    setVideoId: 'unavailable',
  });
});

test('home sections preserve order and do not flatten away mixes or releases', () => {
  const raw = {
    contents: {
      sectionListRenderer: {
        contents: [
          {
            musicCarouselShelfRenderer: {
              header: {
                musicCarouselShelfBasicHeaderRenderer: {
                  title: { simpleText: 'Your mixes' },
                },
              },
              contents: [card('playlist', 'RD_mix')],
            },
          },
          {
            musicCarouselShelfRenderer: {
              header: {
                musicCarouselShelfBasicHeaderRenderer: {
                  title: { simpleText: 'Albums' },
                  moreContentButton: {
                    buttonRenderer: {
                      navigationEndpoint: {
                        browseEndpoint: {
                          browseId: 'UC_artist',
                          params: 'private-release-token',
                        },
                      },
                    },
                  },
                },
              },
              contents: [card('album', 'MPRE_test')],
            },
          },
        ],
      },
    },
  };
  const parsed = parseBrowseResponse(raw);
  expect(parsed.page.sections?.map((section) => section.title)).toEqual([
    'Your mixes',
    'Albums',
  ]);
  expect(parsed.releases[0].endpoint?.params).toBe('private-release-token');
  expect(JSON.stringify(parsed.page)).not.toContain('private-release-token');
});

test('opaque cursors scope search category/query and preserve global pagination offsets', async () => {
  const requests: LibraryRequest[] = [];
  const service = new MusicBrowseService(async (request) => {
    requests.push(request);
    return success(
      request.operation === 'service' && request.body.continuation
        ? {
            continuationContents: {
              musicShelfContinuation: { contents: [card('song', videoB)] },
            },
          }
        : grid(
            [card('song', videoA), card('song', videoA)],
            'private-next-token',
          ),
    );
  });
  const first = await service.read('search', { q: 'query', type: 'songs' });
  const second = await service.read('search', {
    q: 'query',
    type: 'songs',
    cursor: first.nextCursor!,
  });
  expect(second.items[0].index).toBe(2);
  expect(JSON.stringify(first)).not.toContain('private-next-token');
  await expect(
    service.read('search', {
      q: 'other',
      type: 'songs',
      cursor: first.nextCursor!,
    }),
  ).rejects.toThrow('INVALID_CURSOR');
  await expect(
    service.read('search', {
      q: 'query',
      type: 'albums',
      cursor: first.nextCursor!,
    }),
  ).rejects.toThrow('INVALID_CURSOR');
  expect(requests[0]).toMatchObject({
    operation: 'service',
    endpoint: '/search',
    body: { query: 'query', params: 'EgWKAQIIAWoMEA4QChADEAQQCRAF' },
  });
});

test('expired cursors and repeated raw continuation tokens fail explicitly', async () => {
  let now = 0;
  const service = new MusicBrowseService(
    () => success(grid([], 'same')),
    () => now,
  );
  const page = await service.read('albums');
  await expect(
    service.read('albums', { cursor: page.nextCursor! }),
  ).rejects.toThrow('UNSUPPORTED_RESPONSE');
  now = 600_001;
  await expect(
    service.read('albums', { cursor: page.nextCursor! }),
  ).rejects.toThrow('INVALID_CURSOR');
});

test('subscribed artists use the subscriptions resource, not artists inferred from saved songs', async () => {
  const calls: LibraryRequest[] = [];
  const service = new MusicBrowseService(async (request) => {
    calls.push(request);
    return success(grid([]));
  });
  await service.read('artists');
  expect(calls[0]).toMatchObject({
    body: { browseId: 'FEmusic_library_corpus_artists' },
  });
});

test('create requires private service privacy and confirms independent readback', async () => {
  const fixture = accountFixture();
  const result = await fixture.service.create('Private task test');
  expect(fixture.requests[0]).toMatchObject({
    endpoint: '/playlist/create',
    body: { privacyStatus: 'PRIVATE', title: 'Private task test' },
  });
  expect(result).toMatchObject({
    verified: true,
    status: 'confirmed',
    resource: {
      privacy: 'PRIVATE',
      title: 'Private task test',
      editable: true,
    },
  });
});

test('remove targets one duplicate occurrence while leaving the other intact', async () => {
  const fixture = accountFixture();
  const result = await fixture.service.edit('PL_test', {
    type: 'remove',
    items: [{ videoId: videoA, setVideoId: 'duplicate' }],
  });
  expect(result.verified).toBe(true);
  expect(fixture.getRows()).toEqual([
    { id: videoA, set: 'first' },
    { id: videoB, set: 'third' },
  ]);
  await expect(
    fixture.service.edit('PL_test', {
      type: 'remove',
      items: [{ videoId: videoB, setVideoId: 'first' }],
    }),
  ).rejects.toThrow('CONFLICT');
});

test('reordering supports first position and move-after with exact occurrence readback', async () => {
  const fixture = accountFixture();
  expect(
    (
      await fixture.service.edit('PL_test', {
        type: 'move',
        setVideoId: 'third',
        afterSetVideoId: null,
      })
    ).verified,
  ).toBe(true);
  expect(fixture.getRows().map((row) => row.set)).toEqual([
    'third',
    'first',
    'duplicate',
  ]);
  expect(
    (
      await fixture.service.edit('PL_test', {
        type: 'move',
        setVideoId: 'third',
        afterSetVideoId: 'duplicate',
      })
    ).verified,
  ).toBe(true);
  expect(fixture.getRows().map((row) => row.set)).toEqual([
    'first',
    'duplicate',
    'third',
  ]);
});

test('concurrent edits serialize and additions preserve duplicate multiplicity', async () => {
  const fixture = accountFixture();
  const result = await Promise.all([
    fixture.service.edit('PL_test', {
      type: 'add',
      videoIds: [videoA, videoA],
    }),
    fixture.service.edit('PL_test', {
      type: 'rename',
      title: 'Renamed task test',
    }),
  ]);
  expect(result.every((value) => value.verified)).toBe(true);
  expect(fixture.getRows().filter((row) => row.id === videoA)).toHaveLength(4);
  expect(
    fixture.requests
      .filter((request) => request.endpoint === '/browse/edit_playlist')
      .map((request) => (request.body.actions as MusicObject[])[0].action),
  ).toEqual(['ACTION_ADD_VIDEO', 'ACTION_SET_PLAYLIST_NAME']);
});

test('uneditable playlists and stale/self move IDs never issue a write', async () => {
  const fixture = accountFixture();
  fixture.setEditable(false);
  await expect(
    fixture.service.edit('PL_test', { type: 'rename', title: 'Not allowed' }),
  ).rejects.toThrow('FORBIDDEN');
  fixture.setEditable(true);
  await expect(
    fixture.service.edit('PL_test', {
      type: 'move',
      setVideoId: 'first',
      afterSetVideoId: 'first',
    }),
  ).rejects.toThrow('CONFLICT');
  await expect(
    fixture.service.edit('PL_test', {
      type: 'move',
      setVideoId: 'missing',
      afterSetVideoId: null,
    }),
  ).rejects.toThrow('CONFLICT');
  expect(
    fixture.requests.some(
      (request) => request.endpoint === '/browse/edit_playlist',
    ),
  ).toBe(false);
});

test('save and follow use confirmed library membership and the actual subscription channel', async () => {
  const fixture = accountFixture();
  expect(
    (await fixture.service.save('album', 'MPRE_test', true)).verified,
  ).toBe(true);
  expect(
    (await fixture.service.save('album', 'MPRE_test', false)).verified,
  ).toBe(true);
  expect(
    (await fixture.service.save('playlist', 'PL_test', true)).verified,
  ).toBe(true);
  expect((await fixture.service.follow('UC_artist', true)).verified).toBe(true);
  expect(
    fixture.requests.find(
      (request) => request.endpoint === '/subscription/subscribe',
    )?.body,
  ).toEqual({ channelIds: ['UC_actual_channel'], params: 'EgIIAhgA' });
  expect((await fixture.service.follow('UC_artist', false)).verified).toBe(
    true,
  );
});

test('service acknowledgements without matching readback are never reported confirmed', async () => {
  const fixture = accountFixture();
  const service = new MusicBrowseService(async (request) =>
    request.operation === 'service' &&
    request.endpoint === '/browse/edit_playlist'
      ? success({ status: 'STATUS_SUCCEEDED' })
      : fixture.request(request),
  );
  expect(
    await service.edit('PL_test', {
      type: 'rename',
      title: 'Not really renamed',
    }),
  ).toMatchObject({ status: 'submitted', verified: false });
});

test('legacy playlist adapter preserves null IDs and required track fields with additive edit metadata', async () => {
  const adapter = new PlaylistRouteAdapter(accountFixture().service);
  const page = await adapter.browse('PL_test');
  expect(page.items[0]).toMatchObject({
    videoId: videoA,
    duration: '3:12',
    index: 0,
    playable: true,
  });
  expect(page).toMatchObject({ editable: true, privacy: 'PRIVATE' });
});

test('playback resolves album context before navigation and read-only operations never play', async () => {
  const fixture = accountFixture();
  const calls: LibraryRequest[] = [];
  const service = new MusicBrowseService(async (request) => {
    calls.push(request);
    return request.operation === 'play'
      ? success(null)
      : fixture.request(request);
  });
  await service.read('album', { id: 'MPRE_test' });
  expect(
    calls.some(
      (request) =>
        request.operation === 'play' || request.operation === 'shuffle',
    ),
  ).toBe(false);
  await service.play({ albumId: 'MPRE_test', videoId: videoB, index: 2 });
  expect(calls.at(-1)).toEqual({
    operation: 'play',
    playlistId: 'PL_test',
    videoId: videoB,
    index: 2,
  });
});

test('shuffle waits for the replacement document and its loaded queue even when the selected song is unchanged', async () => {
  const fixture = accountFixture();
  const calls: LibraryRequest[] = [];
  let samples = 0;
  const service = new MusicBrowseService(async (request) => {
    calls.push(request);
    if (request.operation === 'play') return success({ pageId: 1 });
    if (request.operation === 'media') {
      samples++;
      return success({
        playlistId: 'PL_test',
        videoId: videoA,
        pageId: samples === 1 ? 1 : 2,
        queueReady: samples !== 2,
      });
    }
    if (request.operation === 'shuffle') return success(null);
    return fixture.request(request);
  });
  await service.play({ playlistId: 'PL_test', videoId: videoA, shuffle: true });
  expect(samples).toBe(3);
  expect(calls.at(-1)).toEqual({
    operation: 'shuffle',
    playlistId: 'PL_test',
    videoId: videoA,
  });
  expect(calls.filter((call) => call.operation === 'play')).toHaveLength(1);
  expect(calls.filter((call) => call.operation === 'shuffle')).toHaveLength(1);
});

test('route schemas reject invalid resources, public creation, repeated occurrences and arbitrary service execution', async () => {
  const app = new OpenAPIHono();
  const fixture = accountFixture();
  registerBrowse(
    app,
    fixture.service,
    () => {
      throw new Error('Unexpected queue action');
    },
    async () => null,
  );
  for (const path of [
    '/albums/not-an-album',
    '/artists/not-an-artist',
    '/search?q=',
    '/search?q=valid&type=unknown',
    '/home?cursor=invalid',
  ])
    expect((await app.request(root + path)).status).toBe(400);
  for (const [method, path, body] of [
    ['POST', '/library/playlists', { title: 'Test', privacy: 'PUBLIC' }],
    ['POST', '/library/playlists', { title: '<invalid>' }],
    ['POST', '/playback', { endpoint: '/arbitrary' }],
    ['POST', '/playback', { videoId: 'invalid' }],
    [
      'DELETE',
      '/library/playlists/PL_test/tracks',
      {
        items: [
          { videoId: videoA, setVideoId: 'first' },
          { videoId: videoA, setVideoId: 'first' },
        ],
      },
    ],
  ] as const)
    expect(
      (
        await app.request(root + path, {
          method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(400);
  expect(fixture.requests).toHaveLength(0);
});

test('all expanded API families remain behind the same authorization middleware', async () => {
  const app = new OpenAPIHono();
  app.use('/api/*', jwt({ secret: 'test-only-browse-key', alg: 'HS256' }));
  registerBrowse(
    app,
    accountFixture().service,
    () => undefined,
    async () => null,
  );
  for (const [method, path] of [
    ['GET', '/home'],
    ['GET', '/library/albums'],
    ['GET', '/artists/UC_artist'],
    ['GET', '/player'],
    ['POST', '/playback'],
    ['PUT', '/artists/UC_artist/followed'],
    ['POST', '/library/playlists'],
  ] as const)
    expect((await app.request(root + path, { method })).status).toBe(401);
});

test('media snapshot replaces stale progress/metadata and omits native image bytes', async () => {
  const cached = {
    videoId: videoA,
    title: 'Old title',
    artist: 'Old artist',
    image: { privateBytes: 'must-not-export' },
    songDuration: 184,
    elapsedSeconds: 513,
    isPaused: true,
    views: 1,
    mediaType: 'AUDIO',
  } as unknown as SongInfo;
  expect(publicSong(cached)).toMatchObject({ elapsedSeconds: 184 });
  expect(JSON.stringify(publicSong(cached))).not.toContain('privateBytes');
  const snapshot = await readMediaSnapshot(
    () =>
      success({
        videoId: videoB,
        title: 'Current title',
        artist: 'Current artist',
        imageSrc: 'https://example.com/new.jpg',
        songDuration: 200,
        elapsedSeconds: 0,
        isPaused: true,
        playlistId: 'PL_current',
        volume: 35,
        muted: false,
        sampledAt: 123,
      }),
    cached,
  );
  expect(snapshot).toMatchObject({
    isPlaying: false,
    position: 0,
    volume: 35,
    song: {
      videoId: videoB,
      title: 'Current title',
      imageSrc: 'https://example.com/new.jpg',
      elapsedSeconds: 0,
    },
  });
  expect(JSON.stringify(snapshot)).not.toContain('Old title');
  expect(
    await readMediaSnapshot(
      async () => ({ ok: false, error: 'PLAYER_UNAVAILABLE' }),
      cached,
    ),
  ).toBeNull();
});

test('standalone media accepts a native null playlist without inventing or retaining context', async () => {
  const cached = {
    videoId: videoA,
    title: 'Same song',
    artist: 'Artist',
    playlistId: 'PL_previous',
    songDuration: 200,
    elapsedSeconds: 0,
    views: 1,
    mediaType: 'AUDIO',
  } as SongInfo;
  const snapshot = await readMediaSnapshot(
    () =>
      success({
        videoId: videoA,
        title: 'Same song',
        artist: 'Artist',
        imageSrc: null,
        playlistId: null,
        songDuration: 200,
        elapsedSeconds: 12,
        isPaused: false,
        volume: 100,
        muted: false,
        sampledAt: 123,
      }),
    cached,
  );
  expect(snapshot).toMatchObject({ isPlaying: true, position: 12 });
  expect(snapshot?.song?.playlistId).toBeUndefined();
  expect(JSON.stringify(snapshot)).not.toContain('PL_previous');
});

test('OpenAPI includes all browsing, management, playback and media snapshot families', () => {
  const app = new OpenAPIHono();
  registerBrowse(
    app,
    accountFixture().service,
    () => undefined,
    async () => null,
  );
  const doc = app.getOpenAPI31Document({
    openapi: '3.1.0',
    info: { title: 'Test', version: '1' },
  });
  for (const path of [
    '/player',
    '/library/albums',
    '/library/artists',
    '/library/liked-songs',
    '/search',
    '/albums/{id}',
    '/artists/{id}',
    '/artists/{id}/releases',
    '/home',
    '/history',
    '/playback',
    '/queue/actions',
    '/library/playlists',
    '/library/playlists/{id}',
    '/library/playlists/{id}/tracks',
    '/library/playlists/{id}/tracks/order',
    '/library/playlists/{id}/saved',
    '/albums/{id}/saved',
    '/artists/{id}/followed',
  ])
    expect(doc.paths).toHaveProperty(root + path);
});

test('Home continuation content takes precedence over a simultaneous empty selected tab', () => {
  const response = {
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [{ tabRenderer: { selected: true, content: null } }],
      },
    },
    continuationContents: {
      sectionListContinuation: {
        contents: [
          {
            musicCarouselShelfRenderer: {
              header: {
                musicCarouselShelfBasicHeaderRenderer: {
                  title: { simpleText: 'More mixes' },
                },
              },
              contents: [card('playlist', 'RD_next')],
            },
          },
        ],
        continuations: [
          { nextContinuationData: { continuation: 'next-home' } },
        ],
      },
    },
  };
  expect(parseBrowseResponse(response)).toMatchObject({
    continuation: 'next-home',
    page: {
      items: [{ kind: 'playlist', id: 'RD_next' }],
      sections: [{ title: 'More mixes' }],
    },
  });
});

test('playlist track shelves may have headers and never paginate into recommendation sections', () => {
  const response = playlist([
    { id: videoA, set: 'one' },
    { id: videoB, set: 'two' },
  ]);
  const section =
    response.contents.twoColumnBrowseResultsRenderer.secondaryContents
      .sectionListRenderer;
  Object.assign(section.contents[0].musicPlaylistShelfRenderer, {
    header: { title: { simpleText: 'Songs' } },
  });
  Object.assign(section, {
    continuations: [
      { nextContinuationData: { continuation: 'recommendation-token' } },
    ],
  });
  (section.contents as unknown[]).push({
    musicShelfRenderer: {
      contents: [card('song', videoB, 'not-a-playlist-occurrence')],
    },
  });
  const parsed = parseBrowseResponse(response, {
    id: 'PL_test',
    kind: 'playlist',
  });
  expect(parsed.page.items.map((item) => item.setVideoId)).toEqual([
    'one',
    'two',
  ]);
  expect(parsed.continuation).toBeUndefined();
});

test('all-category search includes the service hero result and its song rows', () => {
  const parsed = parseBrowseResponse({
    contents: {
      musicCardShelfRenderer: {
        title: { simpleText: 'Featured artist' },
        onTap: { browseEndpoint: { browseId: 'UC_featured' } },
        contents: [card('song', videoA)],
      },
    },
  });
  expect(parsed.page.items.map((item) => item.kind)).toEqual([
    'artist',
    'song',
  ]);
  expect(parsed.page.items[0]).toMatchObject({
    id: 'UC_featured',
    title: 'Featured artist',
  });
});

test('creation waits for delayed readback without issuing the create mutation twice', async () => {
  let creates = 0;
  let reads = 0;
  const service = new MusicBrowseService(async (request) => {
    if (
      request.operation === 'service' &&
      request.endpoint === '/playlist/create'
    ) {
      creates++;
      return success({ playlistId: 'PL_test' });
    }
    reads++;
    return success(reads < 3 ? {} : playlist([], 'Delayed private test'));
  });
  expect(await service.create('Delayed private test')).toMatchObject({
    status: 'confirmed',
    verified: true,
    id: 'PL_test',
  });
  expect(creates).toBe(1);
  expect(reads).toBe(3);
});

test('short artist release sections remain browsable without a more-content endpoint', async () => {
  let calls = 0;
  const service = new MusicBrowseService(async () => {
    calls++;
    return success({
      header: {
        musicImmersiveHeaderRenderer: { title: { simpleText: 'Artist' } },
      },
      contents: {
        sectionListRenderer: {
          contents: [
            {
              musicCarouselShelfRenderer: {
                header: {
                  musicCarouselShelfBasicHeaderRenderer: {
                    title: { simpleText: 'Albums' },
                  },
                },
                contents: [card('album', 'MPRE_only_album')],
              },
            },
          ],
        },
      },
    });
  });
  expect(
    await service.read('releases', { id: 'UC_artist', type: 'albums' }),
  ).toMatchObject({ items: [{ id: 'MPRE_only_album' }], nextCursor: null });
  expect(calls).toBe(1);
});

test('follow forwards only the actual native action target/parameters and verifies subscriptions', async () => {
  const fixture = accountFixture();
  const service = new MusicBrowseService(async (request) => {
    const result = await fixture.request(request);
    if (
      result.ok &&
      request.operation === 'service' &&
      request.body.browseId === 'UC_artist'
    ) {
      const header = musicObject(musicObject(result.data).header);
      const subscription = musicObject(
        musicObject(
          musicObject(header.musicImmersiveHeaderRenderer).subscriptionButton,
        ).subscribeButtonRenderer,
      );
      Object.assign(subscription, {
        onSubscribeEndpoints: [
          {
            subscribeEndpoint: {
              channelIds: ['UC_native_target'],
              params: 'native-follow-params',
              clickTracking: 'private',
            },
          },
        ],
        onUnsubscribeEndpoints: [
          {
            unsubscribeEndpoint: {
              channelIds: ['UC_native_target'],
              params: 'native-unfollow-params',
            },
          },
        ],
      });
    }
    return result;
  });
  expect((await service.follow('UC_artist', true)).verified).toBe(true);
  expect(
    fixture.requests.find(
      (request) => request.endpoint === '/subscription/subscribe',
    )?.body,
  ).toEqual({
    channelIds: ['UC_native_target'],
    params: 'native-follow-params',
  });
  expect((await service.follow('UC_artist', false)).verified).toBe(true);
  expect(
    fixture.requests.find(
      (request) => request.endpoint === '/subscription/unsubscribe',
    )?.body,
  ).toEqual({
    channelIds: ['UC_native_target'],
    params: 'native-unfollow-params',
  });
});
