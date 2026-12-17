import { createRoute, z } from '@hono/zod-openapi';
import { bodyLimit } from 'hono/body-limit';

import { API_VERSION } from '../api-version';
import { LibraryError, type PlaylistLibrary } from '../library';

import type { HonoApp } from '../types';
import type { Context } from 'hono';

const base = `/api/${API_VERSION}/library/playlists`;
const params = z.object({
  id: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9_-]+$/),
});
const query = z.object({ cursor: z.uuid().optional() });
const image = z.object({
  url: z.string(),
  width: z.number().optional(),
  height: z.number().optional(),
});
const playlist = z.object({
  id: z.string(),
  title: z.string(),
  subtitle: z.string(),
  thumbnails: z.array(image),
});
const track = z.object({
  videoId: z.string().nullable(),
  title: z.string(),
  subtitle: z.string(),
  duration: z.string(),
  index: z.number().int().nonnegative(),
  playable: z.boolean(),
  thumbnails: z.array(image),
});
const page = z.object({
  items: z.array(playlist),
  nextCursor: z.string().nullable(),
});
const trackPage = page.extend({ id: z.string(), items: z.array(track) });
const selection = z
  .object({
    videoId: z.string().regex(/^[A-Za-z0-9_-]{11}$/),
    index: z.number().int().min(0).max(1_000_000),
  })
  .strict();
const failure = {
  description: 'Safe error code; no upstream payload or credentials',
  content: { 'application/json': { schema: z.object({ error: z.string() }) } },
};
const errors = {
  400: failure,
  404: failure,
  409: failure,
  502: failure,
  503: failure,
  504: failure,
};
const success = {
  description: 'One metadata page; nextCursor is null at the end',
  content: { 'application/json': { schema: page } },
};
const list = createRoute({
  method: 'get',
  path: base,
  summary: 'List signed-in library playlists',
  request: { query },
  responses: { 200: success, ...errors },
});
const details = createRoute({
  method: 'get',
  path: `${base}/{id}`,
  summary: 'Browse playlist songs without changing playback',
  request: { params, query },
  responses: {
    200: { ...success, content: { 'application/json': { schema: trackPage } } },
    ...errors,
  },
});
const play = createRoute({
  method: 'post',
  path: `${base}/{id}/play`,
  summary: 'Submit playlist playback at a selected song',
  request: {
    params,
    body: {
      required: true,
      content: { 'application/json': { schema: selection } },
    },
  },
  responses: {
    202: {
      description:
        'Player navigation submitted; observe /song and /queue for playback',
      content: {
        'application/json': {
          schema: z.object({ status: z.literal('accepted') }),
        },
      },
    },
    ...errors,
    413: { description: 'Request body exceeds 1024 bytes' },
  },
});

/** Maps desktop/parser failures to stable HTTP codes without exposing raw errors. */
function fail(ctx: Context, error: unknown) {
  const code = error instanceof LibraryError ? error.code : 'UPSTREAM_ERROR';
  const status = {
    INVALID_CURSOR: 400,
    NOT_FOUND: 404,
    SIGN_IN_REQUIRED: 409,
    UPSTREAM_ERROR: 502,
    UNSUPPORTED_RESPONSE: 502,
    PLAYER_UNAVAILABLE: 503,
    TIMEOUT: 504,
  } as const;
  return ctx.json({ error: code }, status[code]);
}

/** Registers library routes behind the API server's existing authorization middleware.
 * @param app Existing OpenAPI application.
 * @param library Desktop session service, injected for HTTP integration tests.
 * @returns Nothing; requests receive metadata, submission acknowledgement or safe errors.
 */
export function registerLibrary(app: HonoApp, library: PlaylistLibrary): void {
  app.use(`${base}/*/play`, bodyLimit({ maxSize: 1024 }));
  app.openapi(
    list,
    async (ctx) => {
      try {
        return ctx.json(
          await library.browse(undefined, ctx.req.valid('query').cursor),
          200,
        );
      } catch (error) {
        return fail(ctx, error);
      }
    },
    (result, ctx) => {
      if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
      return undefined;
    },
  );
  app.openapi(
    details,
    async (ctx) => {
      try {
        return ctx.json(
          await library.browse(
            ctx.req.valid('param').id,
            ctx.req.valid('query').cursor,
          ),
          200,
        );
      } catch (error) {
        return fail(ctx, error);
      }
    },
    (result, ctx) => {
      if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
      return undefined;
    },
  );
  app.openapi(
    play,
    async (ctx) => {
      try {
        const { videoId, index } = ctx.req.valid('json');
        await library.play(ctx.req.valid('param').id, videoId, index);
        return ctx.json({ status: 'accepted' as const }, 202);
      } catch (error) {
        return fail(ctx, error);
      }
    },
    (result, ctx) => {
      if (!result.success) return ctx.json({ error: 'INVALID_REQUEST' }, 400);
      return undefined;
    },
  );
}
