import { randomUUID } from 'node:crypto';

import type {
  LibraryFailure,
  LibraryRequest,
  LibraryResult,
} from './library-renderer';

/** A JSON object received from YouTube Music; every field is checked before use. */
type JsonObject = Record<string, unknown>;

/** Converts unknown data to a safely inspectable object, or an empty object. */
function object(value: unknown): JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as JsonObject)
    : {};
}

/** Returns array contents, or an empty array when a field is absent. */
function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/** Reads plain text or joined runs without returning navigation/tracking fields. */
function text(value: unknown): string {
  const data = object(value);
  return typeof data.simpleText === 'string'
    ? data.simpleText
    : array(data.runs)
        .map((run) => object(run).text)
        .filter((part) => typeof part === 'string')
        .join('');
}

/** Finds renderer nodes only through content containers, excluding menus/headers. */
function findContents(value: unknown, names: string[]): JsonObject[] {
  const data = object(value);
  const found = names.flatMap((name) =>
    data[name] ? [object(data[name])] : [],
  );
  if (found.length) return found;
  return Object.entries(data).flatMap(([key, child]) => {
    if (
      ![
        'contents',
        'content',
        'tabs',
        'tabRenderer',
        'singleColumnBrowseResultsRenderer',
        'twoColumnBrowseResultsRenderer',
        'sectionListRenderer',
        'sectionListContinuation',
        'secondaryContents',
        'continuationContents',
        'onResponseReceivedActions',
        'onResponseReceivedEndpoints',
        'appendContinuationItemsAction',
      ].includes(key)
    )
      return [];
    return (Array.isArray(child) ? child : [child]).flatMap((entry) =>
      findContents(entry, names),
    );
  });
}

/** Reads a shelf's legacy or continuation-item token without following menus. */
function continuation(shelf: JsonObject): string | null {
  const legacy = object(
    object(array(shelf.continuations)[0]).nextContinuationData,
  ).continuation;
  if (typeof legacy === 'string') return legacy;
  for (const item of array(
    shelf.contents ?? shelf.items ?? shelf.continuationItems,
  )) {
    const endpoint = object(
      object(object(item).continuationItemRenderer).continuationEndpoint,
    );
    const token = object(endpoint.continuationCommand).token;
    if (typeof token === 'string') return token;
  }
  return null;
}

/** Reads only HTTP(S) image URLs, omitting arbitrary upstream fields. */
function thumbnails(
  value: unknown,
): { url: string; width?: number; height?: number }[] {
  const data = object(value);
  const thumbnail =
    object(object(data.thumbnailRenderer).musicThumbnailRenderer).thumbnail ??
    object(data.thumbnail).musicThumbnailRenderer;
  const images =
    object(thumbnail).thumbnail ?? thumbnail ?? object(data.thumbnail);
  return array(object(images).thumbnails).flatMap((item) => {
    const image = object(item);
    if (typeof image.url !== 'string' || !/^https?:\/\//.test(image.url))
      return [];
    return [
      {
        url: image.url,
        ...(typeof image.width === 'number' ? { width: image.width } : {}),
        ...(typeof image.height === 'number' ? { height: image.height } : {}),
      },
    ];
  });
}

/** Public playlist metadata; localized subtitles are kept as text, not parsed counts. */
export interface LibraryPlaylist {
  id: string;
  title: string;
  subtitle: string;
  thumbnails: ReturnType<typeof thumbnails>;
}

/** One playlist position, including unavailable rows so later indices stay correct. */
export interface LibraryTrack {
  videoId: string | null;
  title: string;
  subtitle: string;
  duration: string;
  index: number;
  playable: boolean;
  thumbnails: ReturnType<typeof thumbnails>;
}

/** A normalized page and its desktop-only continuation state. */
interface ParsedPage<T> {
  items: T[];
  continuation: string | null;
  positions: number;
}

/** Signals expected API failures without disclosing an upstream payload. */
export class LibraryError extends Error {
  /** Constructs a stable error code; the API maps it to a safe HTTP response. */
  constructor(
    public readonly code:
      | LibraryFailure
      | 'INVALID_CURSOR'
      | 'UNSUPPORTED_RESPONSE',
  ) {
    super(code);
  }
}

/** Rejects upstream error envelopes before interpreting their content. */
function checkResponse(response: unknown): void {
  const error = object(object(response).error);
  if (!Object.keys(error).length) return;
  throw new LibraryError(error.code === 404 ? 'NOT_FOUND' : 'UPSTREAM_ERROR');
}

/** Parses one library/playlist page; throws on unrecognized shapes instead of faking an empty library.
 * @param response Raw desktop-only browse response.
 * @param playlist Whether playlist track rows rather than library cards are expected.
 * @param offset Number of playlist positions on earlier pages.
 * @returns Allowlisted items, a private continuation token and consumed positions.
 */
export function parseLibraryPage(
  response: unknown,
  playlist: boolean,
  offset = 0,
): ParsedPage<LibraryPlaylist | LibraryTrack> {
  checkResponse(response);
  const shelves = findContents(
    response,
    playlist
      ? [
          'musicPlaylistShelfRenderer',
          'musicPlaylistShelfContinuation',
          'appendContinuationItemsAction',
        ]
      : [
          'gridRenderer',
          'gridContinuation',
          'musicShelfRenderer',
          'musicShelfContinuation',
          'appendContinuationItemsAction',
        ],
  );
  const shelf = shelves[0];
  if (!shelf) throw new LibraryError('UNSUPPORTED_RESPONSE');
  const rows = array(shelf.contents ?? shelf.items ?? shelf.continuationItems);
  const items: (LibraryPlaylist | LibraryTrack)[] = [];
  let positions = 0;
  for (const row of rows) {
    const card = object(
      object(row).musicTwoRowItemRenderer ??
        object(row).musicResponsiveListItemRenderer,
    );
    if (!Object.keys(card).length) {
      if (playlist && !object(row).continuationItemRenderer) {
        // Skipping an unknown track row would shift every following play index.
        throw new LibraryError('UNSUPPORTED_RESPONSE');
      }
      continue;
    }
    const columns = array(card.flexColumns).map(
      (column) =>
        object(object(column).musicResponsiveListItemFlexColumnRenderer).text,
    );
    const title = text(card.title ?? columns[0]);
    const subtitle = text(card.subtitle ?? columns[1]);
    if (!playlist) {
      const browseId = object(
        object(card.navigationEndpoint).browseEndpoint,
      ).browseId;
      if (typeof browseId !== 'string' || !/^VL[A-Za-z0-9_-]+$/.test(browseId))
        continue;
      items.push({
        id: browseId.slice(2),
        title,
        subtitle,
        thumbnails: thumbnails(card),
      });
      continue;
    }
    const watch = object(object(card.navigationEndpoint).watchEndpoint);
    const rawId = object(card.playlistItemData).videoId ?? watch.videoId;
    const videoId =
      typeof rawId === 'string' && /^[A-Za-z0-9_-]{11}$/.test(rawId)
        ? rawId
        : null;
    const fixed = object(
      object(array(card.fixedColumns)[0])
        .musicResponsiveListItemFixedColumnRenderer,
    ).text;
    const index = offset + positions++;
    items.push({
      videoId,
      title,
      subtitle,
      duration: text(fixed),
      index,
      playable:
        videoId !== null &&
        card.isPlayable !== false &&
        card.musicItemRendererDisplayPolicy !==
          'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT',
      thumbnails: thumbnails(card),
    });
  }
  return { items, continuation: continuation(shelf), positions };
}

/** Private, expiring pagination state; opaque UUIDs are the only cursors returned. */
interface PageCursor {
  scope: string;
  token: string;
  offset: number;
  expires: number;
}

/** Browses through an injected player bridge and keeps raw continuations on desktop. */
export class PlaylistLibrary {
  private readonly cursors = new Map<string, PageCursor>();

  /** Creates a service; request executes in the signed-in page, now supports expiry tests. */
  constructor(
    private readonly request: (
      request: LibraryRequest,
    ) => Promise<LibraryResult>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Lists one page without navigation; throws safe bridge/parser/cursor errors.
   * @param id Playlist ID, or undefined for the account library.
   * @param cursor An opaque cursor previously returned for this exact resource.
   * @returns Metadata, global zero-based track positions and the next opaque cursor.
   */
  browse(
    id?: undefined,
    cursor?: string,
  ): Promise<{ items: LibraryPlaylist[]; nextCursor: string | null }>;
  /** Returns a track page for the requested playlist, preserving global positions. */
  browse(
    id: string,
    cursor?: string,
  ): Promise<{ id: string; items: LibraryTrack[]; nextCursor: string | null }>;
  async browse(id?: string, cursor?: string) {
    const scope = id ?? ':library';
    const previous = cursor ? this.cursors.get(cursor) : undefined;
    if (
      cursor &&
      (!previous || previous.scope !== scope || previous.expires <= this.now())
    ) {
      throw new LibraryError('INVALID_CURSOR');
    }
    const result = await this.request({
      operation: 'browse',
      browseId: id ? `VL${id}` : 'FEmusic_liked_playlists',
      ...(previous ? { continuation: previous.token } : {}),
    });
    if (!result.ok) throw new LibraryError(result.error);
    const page = parseLibraryPage(
      result.data,
      id !== undefined,
      previous?.offset ?? 0,
    );
    let nextCursor: string | null = null;
    for (const [key, value] of this.cursors) {
      if (value.expires <= this.now()) this.cursors.delete(key);
    }
    if (page.continuation) {
      if (this.cursors.size >= 256)
        this.cursors.delete(this.cursors.keys().next().value!);
      nextCursor = randomUUID();
      this.cursors.set(nextCursor, {
        scope,
        token: page.continuation,
        offset: (previous?.offset ?? 0) + page.positions,
        expires: this.now() + 600_000,
      });
    }
    return { ...(id ? { id } : {}), items: page.items, nextCursor };
  }

  /** Submits a selected position with its playlist; success means navigation was requested.
   * @param id Playlist ID from library metadata.
   * @param videoId Selected playable video's ID.
   * @param index Zero-based global position returned by browse.
   * @throws LibraryError when the player cannot accept the request.
   */
  async play(id: string, videoId: string, index: number): Promise<void> {
    const result = await this.request({
      operation: 'play',
      playlistId: id,
      videoId,
      index,
    });
    if (!result.ok) throw new LibraryError(result.error);
  }
}
