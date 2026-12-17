import type { MusicPlayerAppElement } from '@/types/music-player-app-element';

/** An allowlisted operation executed in the existing signed-in player page. */
export type LibraryRequest =
  | { operation: 'browse'; browseId: string; continuation?: string }
  | { operation: 'play'; playlistId: string; videoId: string; index: number };

/** Safe bridge failures; upstream exception messages never cross the API. */
export type LibraryFailure =
  | 'PLAYER_UNAVAILABLE'
  | 'SIGN_IN_REQUIRED'
  | 'UPSTREAM_ERROR'
  | 'NOT_FOUND'
  | 'TIMEOUT';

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
  if (config.get('LOGGED_IN') !== true) {
    return { ok: false, error: 'SIGN_IN_REQUIRED' };
  }
  if (Date.now() >= deadline) return { ok: false, error: 'TIMEOUT' };

  try {
    if (request.operation === 'play') {
      // YouTube watch URLs use one-based positions; API indices are zero-based.
      const query = new URLSearchParams({
        v: request.videoId,
        list: request.playlistId,
        index: String(request.index + 1),
      });
      // app.navigate accepts browse IDs, not watch URLs. A same-origin navigation
      // lets YouTube initialize both the selected video and its playlist queue.
      location.assign(`/watch?${query.toString()}`);
      return { ok: true, data: null };
    }
    if (!app.networkManager?.fetch) {
      return { ok: false, error: 'PLAYER_UNAVAILABLE' };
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
