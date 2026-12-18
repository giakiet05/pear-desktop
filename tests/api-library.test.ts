import { runInNewContext } from 'node:vm';

import { OpenAPIHono } from '@hono/zod-openapi';
import { expect, test } from '@playwright/test';
import { jwt, sign } from 'hono/jwt';

import {
  LibraryError,
  parseLibraryPage,
  PlaylistLibrary,
} from '../src/plugins/api-server/backend/library';
import {
  createPlayerRequest,
  requestInPlayer,
  type LibraryRequest,
  type LibraryResult,
} from '../src/plugins/api-server/backend/library-renderer';
import { registerLibrary } from '../src/plugins/api-server/backend/routes/library';
import { JWTPayloadSchema } from '../src/plugins/api-server/backend/scheme/auth';

const videoId = 'abcdefghijk';
const base = '/api/v1/library/playlists';

/** Builds a synthetic grid matching the raw Music library renderer contract. */
function libraryPage(token?: string) {
  return {
    contents: {
      singleColumnBrowseResultsRenderer: {
        tabs: [
          {
            tabRenderer: {
              content: {
                sectionListRenderer: {
                  contents: [
                    {
                      gridRenderer: {
                        items: [
                          {
                            musicTwoRowItemRenderer: {
                              title: { runs: [{ text: 'Create playlist' }] },
                            },
                          },
                          {
                            musicTwoRowItemRenderer: {
                              navigationEndpoint: {
                                browseEndpoint: { browseId: 'VLPL_example' },
                              },
                              title: { runs: [{ text: 'Saved playlist' }] },
                              subtitle: { simpleText: 'Creator • 25 songs' },
                              thumbnailRenderer: {
                                musicThumbnailRenderer: {
                                  thumbnail: {
                                    thumbnails: [
                                      {
                                        url: 'https://example.com/cover.jpg',
                                        width: 120,
                                        tracking: 'private',
                                      },
                                    ],
                                  },
                                },
                              },
                              trackingParams: 'private',
                              menu: { secret: 'private' },
                            },
                          },
                        ],
                        ...(token
                          ? {
                              continuations: [
                                {
                                  nextContinuationData: { continuation: token },
                                },
                              ],
                            }
                          : {}),
                      },
                    },
                  ],
                },
              },
            },
          },
        ],
      },
    },
  };
}

/** Builds a synthetic playlist row; unavailable rows deliberately omit a video ID. */
function song(id: string | null = videoId) {
  return {
    musicResponsiveListItemRenderer: {
      ...(id ? { playlistItemData: { videoId: id } } : { isPlayable: false }),
      flexColumns: [
        {
          musicResponsiveListItemFlexColumnRenderer: {
            text: { runs: [{ text: 'Song' }] },
          },
        },
        {
          musicResponsiveListItemFlexColumnRenderer: {
            text: { runs: [{ text: 'Artist' }] },
          },
        },
      ],
      fixedColumns: [
        {
          musicResponsiveListItemFixedColumnRenderer: {
            text: { simpleText: '3:45' },
          },
        },
      ],
      thumbnail: {
        musicThumbnailRenderer: {
          thumbnail: { thumbnails: [{ url: 'https://example.com/song.jpg' }] },
        },
      },
    },
  };
}

/** Builds a synthetic playlist shelf without putting recommended songs into it. */
function songsPage(token?: string) {
  return {
    contents: {
      twoColumnBrowseResultsRenderer: {
        secondaryContents: {
          sectionListRenderer: {
            contents: [
              {
                musicPlaylistShelfRenderer: {
                  contents: [song(), song(null), song()],
                  ...(token
                    ? {
                        continuations: [
                          { nextContinuationData: { continuation: token } },
                        ],
                      }
                    : {}),
                },
              },
              {
                musicCarouselShelfRenderer: { contents: [song('zzzzzzzzzzz')] },
              },
            ],
          },
        },
      },
    },
  };
}

/** Produces a successful injectable desktop response without a Google session. */
async function respond(data: unknown): Promise<LibraryResult> {
  return { ok: true, data };
}

test('library cards expose metadata only and skip the create-playlist tile', () => {
  const page = parseLibraryPage(libraryPage('private-token'), false);
  expect(page.items).toEqual([
    {
      id: 'PL_example',
      title: 'Saved playlist',
      subtitle: 'Creator • 25 songs',
      thumbnails: [{ url: 'https://example.com/cover.jpg', width: 120 }],
    },
  ]);
  expect(page.continuation).toBe('private-token');
  expect(JSON.stringify(page.items)).not.toContain('private');
});

test('track rows preserve duplicates, unavailable positions, duration and thumbnails', () => {
  const page = parseLibraryPage(songsPage(), true, 27);
  expect(page.items).toHaveLength(3);
  expect(page.positions).toBe(3);
  expect(page.items[0]).toMatchObject({
    videoId,
    index: 27,
    playable: true,
    duration: '3:45',
    thumbnails: [{ url: 'https://example.com/song.jpg' }],
  });
  expect(page.items[1]).toMatchObject({
    videoId: null,
    index: 28,
    playable: false,
  });
  expect(page.items[2]).toMatchObject({ videoId, index: 29 });
});

test('grid and shelf continuations, and append actions retain their next token', () => {
  const item = {
    continuationItemRenderer: {
      continuationEndpoint: { continuationCommand: { token: 'next' } },
    },
  };
  for (const response of [
    {
      continuationContents: {
        musicPlaylistShelfContinuation: { contents: [song(), item] },
      },
    },
    {
      onResponseReceivedActions: [
        {
          appendContinuationItemsAction: { continuationItems: [song(), item] },
        },
      ],
    },
    {
      onResponseReceivedEndpoints: [
        {
          appendContinuationItemsAction: { continuationItems: [song(), item] },
        },
      ],
    },
  ]) {
    expect(parseLibraryPage(response, true, 100)).toMatchObject({
      continuation: 'next',
      positions: 1,
    });
  }
  expect(
    parseLibraryPage(
      { continuationContents: { gridContinuation: { items: [] } } },
      false,
    ).items,
  ).toEqual([]);
});

test('unknown response shapes and upstream failures do not become empty successful pages', () => {
  expect(() => parseLibraryPage({ changed: true }, false)).toThrow(
    'UNSUPPORTED_RESPONSE',
  );
  expect(() =>
    parseLibraryPage(
      { error: { code: 404, message: 'private details' } },
      true,
    ),
  ).toThrow('NOT_FOUND');
  expect(() =>
    parseLibraryPage(
      { error: { code: 403, message: 'private details' } },
      true,
    ),
  ).toThrow('UPSTREAM_ERROR');
  expect(() =>
    parseLibraryPage(
      {
        contents: {
          musicPlaylistShelfRenderer: {
            contents: [{ changedTrackRenderer: {} }],
          },
        },
      },
      true,
    ),
  ).toThrow('UNSUPPORTED_RESPONSE');
});

test('opaque pagination keeps raw tokens private and carries global positions', async () => {
  const requests: LibraryRequest[] = [];
  const library = new PlaylistLibrary(async (request) => {
    requests.push(request);
    return respond(
      songsPage(requests.length === 1 ? 'private-token' : undefined),
    );
  });
  const first = await library.browse('PL_example');
  expect(first.nextCursor).toMatch(/^[0-9a-f-]{36}$/);
  expect(JSON.stringify(first)).not.toContain('private-token');
  const next = await library.browse('PL_example', first.nextCursor!);
  expect(next.items[0]).toMatchObject({ index: 3 });
  expect(next.nextCursor).toBeNull();
  expect(requests[1]).toEqual({
    operation: 'browse',
    browseId: 'VLPL_example',
    continuation: 'private-token',
  });
  await expect(library.browse('PL_other', first.nextCursor!)).rejects.toThrow(
    'INVALID_CURSOR',
  );
});

test('cursors reject expiry, unknown values and cache eviction', async () => {
  let now = 0;
  const library = new PlaylistLibrary(
    () => respond(libraryPage('next')),
    () => now,
  );
  const first = await library.browse();
  await expect(library.browse(undefined, 'unknown')).rejects.toThrow(
    'INVALID_CURSOR',
  );
  now = 600_001;
  await expect(library.browse(undefined, first.nextCursor!)).rejects.toThrow(
    'INVALID_CURSOR',
  );
  const oldest = await library.browse();
  for (let i = 0; i < 256; i++) await library.browse();
  await expect(library.browse(undefined, oldest.nextCursor!)).rejects.toThrow(
    'INVALID_CURSOR',
  );
});

test('HTTP routes validate input and return safe errors', async () => {
  const calls: LibraryRequest[] = [];
  const app = new OpenAPIHono();
  registerLibrary(
    app,
    new PlaylistLibrary(async (request) => {
      calls.push(request);
      return respond(request.operation === 'play' ? null : libraryPage());
    }),
  );
  expect((await app.request(`${base}?cursor=bad`)).status).toBe(400);
  expect((await app.request(`${base}/bad%27id`)).status).toBe(400);
  for (const body of [
    { videoId, index: -1 },
    { videoId, index: 0.5 },
    { videoId: 'bad', index: 0 },
    { videoId, index: 0, extra: true },
    {},
  ]) {
    expect(
      (
        await app.request(`${base}/PL_example/play`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
        })
      ).status,
    ).toBe(400);
  }
  expect(calls).toHaveLength(0);
  const result = await app.request(`${base}/PL_example/play`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ videoId, index: 42 }),
  });
  expect(result.status).toBe(202);
  expect(await result.json()).toEqual({ status: 'accepted' });
  expect(calls).toEqual([
    { operation: 'play', playlistId: 'PL_example', videoId, index: 42 },
  ]);
  expect((await app.request(base)).status).toBe(200);
});

test('oversized play bodies are rejected before the player is called', async () => {
  const app = new OpenAPIHono();
  registerLibrary(
    app,
    new PlaylistLibrary(() => {
      throw new Error('must not execute');
    }),
  );
  expect(
    (
      await app.request(`${base}/PL_example/play`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ videoId, index: 0, extra: 'x'.repeat(2000) }),
      })
    ).status,
  ).toBe(413);
});

for (const [code, status] of [
  ['SIGN_IN_REQUIRED', 409],
  ['PLAYER_UNAVAILABLE', 503],
  ['UPSTREAM_ERROR', 502],
  ['TIMEOUT', 504],
  ['NOT_FOUND', 404],
] as const) {
  test(`HTTP maps ${code} to ${status}`, async () => {
    const app = new OpenAPIHono();
    registerLibrary(
      app,
      new PlaylistLibrary(async () => ({ ok: false, error: code })),
    );
    const response = await app.request(base);
    expect(response.status).toBe(status);
    expect(await response.json()).toEqual({ error: code });
  });
}

test('unexpected exceptions never leak to API clients', async () => {
  const app = new OpenAPIHono();
  registerLibrary(
    app,
    new PlaylistLibrary(() => {
      throw new Error('secret session data');
    }),
  );
  expect(await (await app.request(base)).json()).toEqual({
    error: 'UPSTREAM_ERROR',
  });
});

test('the new routes respect JWT and authorized-client middleware and also work in NONE mode', async () => {
  const app = new OpenAPIHono();
  const secret = 'test-only-signing-key-for-library-tests';
  app.use('/api/*', jwt({ secret, alg: 'HS256' }));
  app.use('/api/*', async (ctx, next) => {
    const payload = JWTPayloadSchema.safeParse(ctx.get('jwtPayload'));
    if (!payload.success || payload.data.id !== 'allowed')
      return ctx.text('Unauthorized', 401);
    await next();
    return undefined;
  });
  registerLibrary(app, new PlaylistLibrary(() => respond(libraryPage())));
  for (const suffix of ['', '/PL_example', '/PL_example/play']) {
    expect(
      (
        await app.request(`${base}${suffix}`, {
          method: suffix.endsWith('/play') ? 'POST' : 'GET',
        })
      ).status,
    ).toBe(401);
  }
  for (const [id, status] of [
    ['other', 401],
    ['allowed', 200],
  ] as const) {
    const token = await sign(
      {
        id,
        iat: Math.floor(Date.now() / 1000),
        exp: Math.floor(Date.now() / 1000) + 60,
      },
      secret,
      'HS256',
    );
    expect(
      (
        await app.request(base, {
          headers: { authorization: `Bearer ${token}` },
        })
      ).status,
    ).toBe(status);
  }
});

test('OpenAPI documents page cursors, required play body and accepted semantics', () => {
  const app = new OpenAPIHono();
  registerLibrary(app, new PlaylistLibrary(() => respond(libraryPage())));
  const doc = app.getOpenAPI31Document({
    openapi: '3.1.0',
    info: { title: 'Test', version: '1' },
  });
  expect(doc.paths?.[base]?.get?.parameters).toEqual(
    expect.arrayContaining([expect.objectContaining({ name: 'cursor' })]),
  );
  expect(doc.paths?.[`${base}/{id}/play`]?.post?.responses).toHaveProperty(
    '202',
  );
  expect(doc.paths?.[`${base}/{id}/play`]?.post?.requestBody).toMatchObject({
    required: true,
  });
});

/** Runs the exact serialized renderer function in a fake page, without Electron or cookies. */
async function inPage(
  request: LibraryRequest,
  options: {
    signedIn?: boolean;
    origin?: string;
    deadline?: number;
    fail?: boolean;
  } = {},
) {
  const navigations: string[] = [];
  const fetches: unknown[] = [];
  const result = (await runInNewContext(
    `(${requestInPlayer.toString()})(${JSON.stringify(request)}, ${options.deadline ?? Date.now() + 10_000})`,
    {
      URLSearchParams,
      document: {
        querySelector: () => ({
          navigate: () => {
            throw new Error('Browse navigation cannot start a watch URL');
          },
          networkManager: {
            fetch: (url: string, body: unknown) => {
              fetches.push({ url, body });
              if (options.fail) throw new Error('private failure');
              return Promise.resolve(libraryPage());
            },
          },
        }),
      },
      window: { ytcfg: { get: () => options.signedIn ?? true } },
      performance: { timeOrigin: 123 },
      location: {
        origin: options.origin ?? 'https://music.youtube.com',
        assign: (url: string) => navigations.push(url),
      },
    },
  )) as LibraryResult;
  return { result, navigations, fetches };
}

test('renderer browsing uses existing network manager and never navigates', async () => {
  const page = await inPage({
    operation: 'browse',
    browseId: 'FEmusic_liked_playlists',
  });
  expect(page.result.ok).toBe(true);
  expect(page.navigations).toEqual([]);
  expect(page.fetches).toEqual([
    { url: '/browse', body: { browseId: 'FEmusic_liked_playlists' } },
  ]);
});

test('renderer playback preserves video, playlist and one-based watch position', async () => {
  const page = await inPage({
    operation: 'play',
    playlistId: 'PL_example',
    videoId,
    index: 42,
  });
  expect(page.result).toEqual({ ok: true, data: { pageId: 123 } });
  const url = new URL(page.navigations[0], 'https://music.youtube.com');
  expect(Object.fromEntries(url.searchParams)).toEqual({
    v: videoId,
    list: 'PL_example',
    index: '43',
  });
  expect(page.fetches).toEqual([]);
});

test('renderer refuses signed-out, wrong-origin, expired and failed requests safely', async () => {
  const request: LibraryRequest = {
    operation: 'browse',
    browseId: 'VLPL_example',
  };
  expect((await inPage(request, { signedIn: false })).result).toEqual({
    ok: false,
    error: 'SIGN_IN_REQUIRED',
  });
  expect(
    (await inPage(request, { origin: 'https://accounts.google.com' })).result,
  ).toEqual({ ok: false, error: 'PLAYER_UNAVAILABLE' });
  expect((await inPage(request, { fail: true })).result).toEqual({
    ok: false,
    error: 'UPSTREAM_ERROR',
  });
  const expired = await inPage(
    { operation: 'play', playlistId: 'PL_example', videoId, index: 0 },
    { deadline: 0 },
  );
  expect(expired.result).toEqual({ ok: false, error: 'TIMEOUT' });
  expect(expired.navigations).toEqual([]);
});

test('bridge handles renderer teardown and timeout without hanging', async () => {
  const unavailable = createPlayerRequest({
    executeJavaScript: () => Promise.reject(new Error('private')),
  });
  expect(await unavailable({ operation: 'browse', browseId: 'x' })).toEqual({
    ok: false,
    error: 'PLAYER_UNAVAILABLE',
  });
  const timeout = createPlayerRequest(
    { executeJavaScript: () => new Promise(() => {}) },
    5,
  );
  expect(await timeout({ operation: 'browse', browseId: 'x' })).toEqual({
    ok: false,
    error: 'TIMEOUT',
  });
});

test('concurrent bridge calls cannot consume another request response', async () => {
  const pending: ((result: LibraryResult) => void)[] = [];
  const request = createPlayerRequest({
    executeJavaScript: () => new Promise((resolve) => pending.push(resolve)),
  });
  const first = request({ operation: 'browse', browseId: 'first' });
  const second = request({ operation: 'browse', browseId: 'second' });
  pending[1]({ ok: true, data: 'second' });
  pending[0]({ ok: true, data: 'first' });
  expect(await first).toEqual({ ok: true, data: 'first' });
  expect(await second).toEqual({ ok: true, data: 'second' });
});

test('service play surfaces safe errors', async () => {
  const library = new PlaylistLibrary(async () => ({
    ok: false,
    error: 'SIGN_IN_REQUIRED',
  }));
  await expect(library.play('PL_example', videoId, 0)).rejects.toBeInstanceOf(
    LibraryError,
  );
});
