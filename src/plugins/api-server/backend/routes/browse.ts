import { createRoute, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';

import { API_VERSION } from '../api-version';
import { LibraryError } from '../library';

import type { BrowseResource, MusicBrowseService } from '../browse-service';
import type { MediaSnapshot } from '../media';
import type { HonoApp } from '../types';
import type { Context } from 'hono';

const root = `/api/${API_VERSION}`;
const resourceId = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/);
const videoId = z.string().regex(/^[A-Za-z0-9_-]{11}$/);
const occurrenceId = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[A-Za-z0-9_=-]+$/);
const title = z
  .string()
  .trim()
  .min(1)
  .max(150)
  .regex(/^[^<>]+$/);
const cursorQuery = z.object({ cursor: z.uuid().optional() });
const genericParams = z.object({ id: resourceId });
const albumParams = z.object({ id: resourceId.regex(/^MPRE[A-Za-z0-9_-]+$/) });
const artistParams = z.object({ id: resourceId.regex(/^UC[A-Za-z0-9_-]+$/) });
const image = z.object({
  url: z.string(),
  width: z.number().optional(),
  height: z.number().optional(),
});
const artist = z.object({ id: z.string().optional(), name: z.string() });
const item = z.object({
  kind: z.enum(['song', 'album', 'artist', 'playlist']),
  id: z.string(),
  title: z.string(),
  subtitle: z.string(),
  thumbnails: z.array(image),
  artists: z.array(artist),
  videoId: z.string().optional(),
  playlistId: z.string().optional(),
  duration: z.string().optional(),
  durationSeconds: z.number().optional(),
  index: z.number().int().optional(),
  playable: z.boolean().optional(),
  setVideoId: z.string().optional(),
  saved: z.boolean().optional(),
  followed: z.boolean().optional(),
  editable: z.boolean().optional(),
});
const page = z.object({
  items: z.array(item),
  nextCursor: z.string().nullable(),
  sections: z
    .array(z.object({ title: z.string(), items: z.array(item) }))
    .optional(),
  id: z.string().optional(),
  kind: z.enum(['song', 'album', 'artist', 'playlist']).optional(),
  title: z.string().optional(),
  subtitle: z.string().optional(),
  description: z.string().optional(),
  thumbnails: z.array(image).optional(),
  artists: z.array(artist).optional(),
  playlistId: z.string().optional(),
  saved: z.boolean().optional(),
  followed: z.boolean().optional(),
  editable: z.boolean().optional(),
  privacy: z.string().optional(),
});
const mutation = z.object({
  id: z.string().optional(),
  status: z.enum(['confirmed', 'submitted']),
  verified: z.boolean(),
  resource: page.optional(),
});
/** Shared public content schemas, including metadata added to the compatible playlist routes. */
export const ContentItemSchema = item;
/** Public page/detail schema used consistently by every browsing family. */
export const BrowsePageSchema = page;
const error = {
  description: 'Stable error code; no raw service response',
  content: { 'application/json': { schema: z.object({ error: z.string() }) } },
};
const errors = {
  400: error,
  403: error,
  404: error,
  409: error,
  502: error,
  503: error,
  504: error,
};
const pageResponse = {
  description: 'Normalized signed-in account content',
  content: { 'application/json': { schema: page } },
};
const mutationResponse = {
  description: 'Service submission and independent readback result',
  content: { 'application/json': { schema: mutation } },
};

/** Maps only known failures to the public error contract, never returning exception text. */
function failure(ctx: Context, value: unknown) {
  const code = value instanceof LibraryError ? value.code : 'UPSTREAM_ERROR';
  const statuses = {
    INVALID_CURSOR: 400,
    FORBIDDEN: 403,
    NOT_FOUND: 404,
    CONFLICT: 409,
    SIGN_IN_REQUIRED: 409,
    UNSUPPORTED_RESPONSE: 502,
    UPSTREAM_ERROR: 502,
    PLAYER_UNAVAILABLE: 503,
    TIMEOUT: 504,
  } as const;
  return ctx.json({ error: code }, statuses[code]);
}

/** Registers normalized content browsing and private, validated account mutations.
 * @param app Existing authenticated OpenAPI application.
 * @param service Account service; no arbitrary URL or renderer expression is accepted.
 * @param enqueue Existing desktop queue control, supplied by the plugin owner.
 * @param media Authoritative current player snapshot getter.
 * @returns Nothing; all handlers validate input and return safe metadata/errors.
 */
export function registerBrowse(
  app: HonoApp,
  service: MusicBrowseService,
  enqueue: (videoId: string, mode: 'next' | 'queue') => void,
  media: () => Promise<MediaSnapshot | null>,
): void {
  app.openapi(
    createRoute({
      method: 'get',
      path: `${root}/player`,
      summary: 'Authoritative laptop media-element snapshot',
      responses: {
        200: {
          description:
            'Current laptop metadata and playback state, sampled in the player',
          content: {
            'application/json': {
              schema: z.object({
                song: z
                  .object({
                    videoId: z.string(),
                    title: z.string(),
                    artist: z.string(),
                    songDuration: z.number(),
                    elapsedSeconds: z.number().optional(),
                    imageSrc: z.string().nullable().optional(),
                    album: z.string().nullable().optional(),
                    playlistId: z.string().optional(),
                    isPaused: z.boolean().optional(),
                    mediaType: z.string(),
                    views: z.number(),
                  })
                  .optional(),
                isPlaying: z.boolean(),
                position: z.number(),
                volume: z.number(),
                muted: z.boolean(),
                sampledAt: z.number(),
              }),
            },
          },
        },
        ...errors,
      },
    }),
    async (ctx) => {
      try {
        const snapshot = await media();
        if (!snapshot) throw new LibraryError('PLAYER_UNAVAILABLE');
        return ctx.json(snapshot, 200);
      } catch (error) {
        return failure(ctx, error);
      }
    },
  );
  const definitions: {
    path: string;
    resource: BrowseResource;
    params?: typeof genericParams;
    query?: typeof cursorQuery;
  }[] = [
    { path: '/library/albums', resource: 'albums' },
    { path: '/library/artists', resource: 'artists' },
    { path: '/library/liked-songs', resource: 'liked-songs' },
    { path: '/home', resource: 'home' },
    { path: '/history', resource: 'history' },
    { path: '/albums/{id}', resource: 'album', params: albumParams },
    { path: '/artists/{id}', resource: 'artist', params: artistParams },
  ];
  for (const definition of definitions) {
    app.openapi(
      createRoute({
        method: 'get',
        path: root + definition.path,
        summary: `Browse ${definition.resource}`,
        request: {
          query: cursorQuery,
          ...(definition.params ? { params: definition.params } : {}),
        },
        responses: { 200: pageResponse, ...errors },
      }),
      async (ctx) => {
        try {
          return ctx.json(
            await service.read(definition.resource, {
              ...(definition.params ? { id: ctx.req.param('id') } : {}),
              ...ctx.req.valid('query'),
            }),
            200,
          );
        } catch (error) {
          return failure(ctx, error);
        }
      },
      (result, ctx) => {
        if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
        return undefined;
      },
    );
  }
  app.openapi(
    createRoute({
      method: 'get',
      path: `${root}/search`,
      summary: 'Search songs, albums, artists and playlists',
      request: {
        query: cursorQuery.extend({
          q: z.string().trim().min(1).max(200),
          type: z
            .enum(['all', 'songs', 'albums', 'artists', 'playlists'])
            .default('all'),
        }),
      },
      responses: { 200: pageResponse, ...errors },
    }),
    async (ctx) => {
      try {
        return ctx.json(
          await service.read('search', ctx.req.valid('query')),
          200,
        );
      } catch (error) {
        return failure(ctx, error);
      }
    },
    (result, ctx) => {
      if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
      return undefined;
    },
  );
  app.openapi(
    createRoute({
      method: 'get',
      path: `${root}/artists/{id}/releases`,
      summary: 'Browse artist albums or singles',
      request: {
        params: artistParams,
        query: cursorQuery.extend({ type: z.enum(['albums', 'singles']) }),
      },
      responses: { 200: pageResponse, ...errors },
    }),
    async (ctx) => {
      try {
        return ctx.json(
          await service.read('releases', {
            ...ctx.req.valid('param'),
            ...ctx.req.valid('query'),
          }),
          200,
        );
      } catch (error) {
        return failure(ctx, error);
      }
    },
    (result, ctx) => {
      if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
      return undefined;
    },
  );

  const playback = z
    .object({
      videoId: videoId.optional(),
      playlistId: resourceId.optional(),
      albumId: albumParams.shape.id.optional(),
      index: z.number().int().min(0).max(1_000_000).optional(),
      shuffle: z.boolean().optional(),
    })
    .strict()
    .refine(
      (input) =>
        !!(input.videoId || input.playlistId || input.albumId) &&
        !(input.playlistId && input.albumId),
    );
  app.openapi(
    createRoute({
      method: 'post',
      path: `${root}/playback`,
      summary: 'Play now with album/playlist context or shuffle',
      request: {
        body: {
          required: true,
          content: { 'application/json': { schema: playback } },
        },
      },
      responses: {
        202: {
          description: 'Navigation/shuffle submitted; observe player state',
          content: {
            'application/json': {
              schema: z.object({ status: z.literal('accepted') }),
            },
          },
        },
        ...errors,
      },
    }),
    async (ctx) => {
      try {
        await service.play(ctx.req.valid('json'));
        return ctx.json({ status: 'accepted' as const }, 202);
      } catch (error) {
        return failure(ctx, error);
      }
    },
    (result, ctx) => {
      if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
      return undefined;
    },
  );
  app.openapi(
    createRoute({
      method: 'post',
      path: `${root}/queue/actions`,
      summary: 'Play next or append to the laptop queue',
      request: {
        body: {
          required: true,
          content: {
            'application/json': {
              schema: z
                .object({ videoId, mode: z.enum(['next', 'queue']) })
                .strict(),
            },
          },
        },
      },
      responses: { 204: { description: 'Queue action submitted' }, ...errors },
    }),
    async (ctx) => {
      try {
        if (!(await media())) throw new LibraryError('PLAYER_UNAVAILABLE');
        const body = ctx.req.valid('json');
        enqueue(body.videoId, body.mode);
        return ctx.body(null, 204);
      } catch (error) {
        return failure(ctx, error);
      }
    },
    (result, ctx) => {
      if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
      return undefined;
    },
  );

  const writes = [
    {
      method: 'post',
      path: '/library/playlists',
      schema: z
        .object({ title, privacy: z.literal('PRIVATE').default('PRIVATE') })
        .strict(),
      operation: 'create',
    },
    {
      method: 'patch',
      path: '/library/playlists/{id}',
      schema: z.object({ title }).strict(),
      operation: 'rename',
    },
    {
      method: 'post',
      path: '/library/playlists/{id}/tracks',
      schema: z.object({ videoIds: z.array(videoId).min(1).max(100) }).strict(),
      operation: 'add',
    },
    {
      method: 'delete',
      path: '/library/playlists/{id}/tracks',
      schema: z
        .object({
          items: z
            .array(z.object({ videoId, setVideoId: occurrenceId }).strict())
            .min(1)
            .max(100)
            .refine(
              (items) =>
                new Set(items.map((item) => item.setVideoId)).size ===
                items.length,
            ),
        })
        .strict(),
      operation: 'remove',
    },
    {
      method: 'patch',
      path: '/library/playlists/{id}/tracks/order',
      schema: z
        .object({
          setVideoId: occurrenceId,
          afterSetVideoId: occurrenceId.nullable(),
        })
        .strict(),
      operation: 'move',
    },
    {
      method: 'put',
      path: '/library/playlists/{id}/saved',
      schema: z.object({ saved: z.boolean() }).strict(),
      operation: 'save-playlist',
    },
    {
      method: 'put',
      path: '/albums/{id}/saved',
      schema: z.object({ saved: z.boolean() }).strict(),
      operation: 'save-album',
    },
    {
      method: 'put',
      path: '/artists/{id}/followed',
      schema: z.object({ followed: z.boolean() }).strict(),
      operation: 'follow',
    },
  ] as const;
  for (const write of writes) {
    app.use(
      root + write.path.replace('{id}', '*'),
      bodyLimit({ maxSize: 32_768 }),
    );
    app.openapi(
      createRoute({
        method: write.method,
        path: root + write.path,
        summary: `Account action: ${write.operation}`,
        request: {
          ...(write.operation !== 'create'
            ? {
                params:
                  write.operation === 'save-album'
                    ? albumParams
                    : write.operation === 'follow'
                      ? artistParams
                      : genericParams,
              }
            : {}),
          body: {
            required: true,
            content: { 'application/json': { schema: write.schema } },
          },
        },
        responses: {
          200: mutationResponse,
          ...errors,
          413: { description: 'Body exceeds 32768 bytes' },
        },
      }),
      async (ctx) => {
        try {
          const body = ctx.req.valid('json');
          const id = ctx.req.param('id')!;
          if (write.operation === 'create' && 'title' in body)
            return ctx.json(await service.create(body.title), 200);
          if (write.operation === 'rename' && 'title' in body)
            return ctx.json(
              await service.edit(id, { type: 'rename', title: body.title }),
              200,
            );
          if (write.operation === 'add' && 'videoIds' in body)
            return ctx.json(
              await service.edit(id, { type: 'add', videoIds: body.videoIds }),
              200,
            );
          if (write.operation === 'remove' && 'items' in body)
            return ctx.json(
              await service.edit(id, { type: 'remove', items: body.items }),
              200,
            );
          if (write.operation === 'move' && 'setVideoId' in body)
            return ctx.json(
              await service.edit(id, {
                type: 'move',
                setVideoId: body.setVideoId,
                afterSetVideoId: body.afterSetVideoId,
              }),
              200,
            );
          if ('saved' in body)
            return ctx.json(
              await service.save(
                write.operation === 'save-album' ? 'album' : 'playlist',
                id,
                body.saved,
              ),
              200,
            );
          if ('followed' in body)
            return ctx.json(await service.follow(id, body.followed), 200);
          throw new LibraryError('CONFLICT');
        } catch (error) {
          return failure(ctx, error);
        }
      },
      (result, ctx) => {
        if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
        return undefined;
      },
    );
  }
}
