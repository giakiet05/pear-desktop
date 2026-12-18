import type { MusicPlayer } from '@/types/music-player';
import type { MusicPlayerAppElement } from '@/types/music-player-app-element';
import type { QueueElement } from '@/types/queue';

/** Fixed service paths available to desktop-side browsing/mutation builders only. */
export type MusicServicePath =
  | '/browse'
  | '/search'
  | '/playlist/create'
  | '/browse/edit_playlist'
  | '/like/like'
  | '/like/removelike'
  | '/subscription/subscribe'
  | '/subscription/unsubscribe';

/** An allowlisted operation executed in the existing signed-in player page. */
export type LibraryRequest =
  | { operation: 'browse'; browseId: string; continuation?: string }
  | { operation: 'play'; playlistId?: string; videoId?: string; index: number }
  | {
      operation: 'service';
      endpoint: MusicServicePath;
      body: Record<string, unknown>;
    }
  | { operation: 'media' }
  | { operation: 'shuffle'; playlistId: string; videoId: string };

/** Safe bridge failures; upstream exception messages never cross the API. */
export type LibraryFailure =
  | 'PLAYER_UNAVAILABLE'
  | 'SIGN_IN_REQUIRED'
  | 'UPSTREAM_ERROR'
  | 'NOT_FOUND'
  | 'TIMEOUT'
  | 'FORBIDDEN'
  | 'CONFLICT';

/** A renderer result; raw browse data stays on the desktop for normalization. */
export type LibraryResult =
  | { ok: true; data: unknown }
  | { ok: false; error: LibraryFailure };

/** Executes a request in the player page without reading or exporting credentials.
 * @param request Allowlisted browse or playlist playback operation.
 * @param deadline Latest permitted execution time in milliseconds since epoch.
 * @returns A browse response or navigation acknowledgement, or a safe failure.
 */
export async function requestInPlayer(
  request: LibraryRequest,
  deadline: number,
): Promise<LibraryResult> {
  // Keep this function self-contained: its source runs in the page's JS world.
  const app = document.querySelector<MusicPlayerAppElement>('ytmusic-app');
  const config = (
    window as Window & {
      ytcfg?: { get: (key: string) => unknown };
    }
  ).ytcfg;
  if (location.origin !== 'https://music.youtube.com' || !app || !config) {
    return { ok: false, error: 'PLAYER_UNAVAILABLE' };
  }
  if (Date.now() >= deadline) return { ok: false, error: 'TIMEOUT' };

  try {
    if (request.operation === 'media') {
      const video = document.querySelector<HTMLVideoElement>('video');
      const player = document.querySelector<Element & MusicPlayer>(
        '#movie_player',
      );
      if (!video || !player) return { ok: false, error: 'PLAYER_UNAVAILABLE' };
      const details = player.getPlayerResponse()?.videoDetails;
      const current = player.getVideoData();
      const duration = Number.isFinite(video.duration)
        ? video.duration
        : Number(details?.lengthSeconds ?? 0);
      return {
        ok: true,
        data: {
          videoId: current.video_id,
          title: current.title,
          artist: current.author,
          imageSrc: details?.thumbnail?.thumbnails?.at(-1)?.url ?? null,
          songDuration: duration,
          elapsedSeconds: Math.max(
            0,
            Math.min(video.currentTime, duration || video.currentTime),
          ),
          isPaused: video.paused || video.ended,
          playlistId: player.getPlaylistId(),
          volume: player.getVolume(),
          muted: player.isMuted(),
          sampledAt: Date.now(),
          pageId: performance.timeOrigin,
          queueReady: !!document
            .querySelector<QueueElement>('#queue')
            ?.queue.getItems().length,
        },
      };
    }
    if (config.get('LOGGED_IN') !== true)
      return { ok: false, error: 'SIGN_IN_REQUIRED' };
    if (request.operation === 'shuffle') {
      const player = document.querySelector<Element & MusicPlayer>(
        '#movie_player',
      );
      const bar = document.querySelector<
        HTMLElement & { queue?: { shuffle: () => void } }
      >('ytmusic-player-bar');
      if (
        player?.getPlaylistId() !== request.playlistId ||
        player.getVideoData().video_id !== request.videoId ||
        !bar?.queue?.shuffle
      ) {
        return { ok: false, error: 'PLAYER_UNAVAILABLE' };
      }
      if (!bar.hasAttribute('shuffle-on')) bar.queue.shuffle();
      return { ok: true, data: null };
    }
    if (request.operation === 'play') {
      // YouTube watch URLs use one-based positions; API indices are zero-based.
      const query = new URLSearchParams({
        ...(request.videoId ? { v: request.videoId } : {}),
        ...(request.playlistId ? { list: request.playlistId } : {}),
        index: String(request.index + 1),
      });
      // app.navigate accepts browse IDs, not watch URLs. A same-origin navigation
      // lets YouTube initialize both the selected video and its playlist queue.
      location.assign(`/watch?${query.toString()}`);
      return { ok: true, data: { pageId: performance.timeOrigin } };
    }
    if (!app.networkManager?.fetch) {
      return { ok: false, error: 'PLAYER_UNAVAILABLE' };
    }
    if (request.operation === 'service') {
      if (
        ![
          '/browse',
          '/search',
          '/playlist/create',
          '/browse/edit_playlist',
          '/like/like',
          '/like/removelike',
          '/subscription/subscribe',
          '/subscription/unsubscribe',
        ].includes(request.endpoint)
      ) {
        return { ok: false, error: 'FORBIDDEN' };
      }
      return {
        ok: true,
        data: await app.networkManager.fetch<unknown, object>(
          request.endpoint,
          request.body,
        ),
      };
    }
    const data = await app.networkManager.fetch<unknown, object>('/browse', {
      browseId: request.browseId,
      ...(request.continuation ? { continuation: request.continuation } : {}),
    });
    return { ok: true, data };
  } catch {
    return { ok: false, error: 'UPSTREAM_ERROR' };
  }
}

/** Minimal desktop execution boundary, injectable without an Electron process. */
export interface PlayerExecutor {
  /** Executes source in the existing player and resolves its serialized result. */
  executeJavaScript: (source: string) => Promise<unknown>;
}

/** Creates a bounded, per-call bridge without shared IPC response channels.
 * @param player Existing window web contents; no new session is created.
 * @param timeoutMs Maximum wait for a page response.
 * @returns A request function that resolves safe errors, including page teardown.
 */
export function createPlayerRequest(
  player: PlayerExecutor,
  timeoutMs = 15_000,
) {
  return async (request: LibraryRequest): Promise<LibraryResult> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        player.executeJavaScript(
          `(${requestInPlayer.toString()})(${JSON.stringify(request)}, ${Date.now() + timeoutMs})`,
        ) as Promise<LibraryResult>,
        new Promise<LibraryResult>((resolve) => {
          timer = setTimeout(
            () => resolve({ ok: false, error: 'TIMEOUT' }),
            timeoutMs,
          );
        }),
      ]);
    } catch {
      return { ok: false, error: 'PLAYER_UNAVAILABLE' };
    } finally {
      clearTimeout(timer);
    }
  };
}
