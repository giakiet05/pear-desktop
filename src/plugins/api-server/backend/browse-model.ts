import { LibraryError } from './library';

/** Unknown service object, inspected one field at a time. */
export type MusicObject = Record<string, unknown>;
/** A public image reference; no service/session fields are included. */
export interface ContentImage {
  url: string;
  width?: number;
  height?: number;
}
/** A navigable artist name attached to an item. */
export interface ContentArtist {
  id?: string;
  name: string;
}
/** Normalized content shared by library, search, details, history and home. */
export interface ContentItem {
  kind: 'song' | 'album' | 'artist' | 'playlist';
  id: string;
  title: string;
  subtitle: string;
  thumbnails: ContentImage[];
  artists: ContentArtist[];
  videoId?: string;
  playlistId?: string;
  duration?: string;
  durationSeconds?: number;
  index?: number;
  playable?: boolean;
  setVideoId?: string;
  saved?: boolean;
  followed?: boolean;
  editable?: boolean;
}
/** A named row of recommendations or artist releases. */
export interface ContentSection {
  title: string;
  items: ContentItem[];
}
/** Public page/detail result; opaque cursors are supplied by the service. */
export interface BrowsePage {
  items: ContentItem[];
  nextCursor: string | null;
  sections?: ContentSection[];
  id?: string;
  kind?: ContentItem['kind'];
  title?: string;
  subtitle?: string;
  description?: string;
  thumbnails?: ContentImage[];
  artists?: ContentArtist[];
  playlistId?: string;
  saved?: boolean;
  followed?: boolean;
  editable?: boolean;
  privacy?: string;
}
/** Desktop-only endpoint needed to navigate one service-provided release section. */
export interface BrowseEndpoint {
  browseId: string;
  params?: string;
}
/** Parser result; continuation and release endpoints never leave the desktop. */
export interface ParsedBrowse {
  page: BrowsePage;
  continuation?: string;
  positions: number;
  releases: {
    title: string;
    endpoint?: BrowseEndpoint;
    items: ContentItem[];
  }[];
}

/** Returns a plain record for a service value, or an empty record. */
export function musicObject(value: unknown): MusicObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as MusicObject)
    : {};
}
/** Reads an optional service array without coercing objects. */
export function musicArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}
/** Reads text runs or simple text without exposing their navigation fields. */
export function musicText(value: unknown): string {
  if (typeof value === 'string') return value;
  const data = musicObject(value);
  return typeof data.simpleText === 'string'
    ? data.simpleText
    : musicArray(data.runs)
        .map((run) => musicObject(run).text)
        .filter((part) => typeof part === 'string')
        .join('');
}

/** Finds named renderer objects; recursive traversal is bounded and preserves order.
 * @param value Raw service data, retained only on the desktop.
 * @param names Renderer keys to collect.
 * @param depth Internal recursion bound for malformed upstream data.
 * @returns Matching renderer contents without changing the service response.
 */
export function findMusicNodes(
  value: unknown,
  names: string[],
  depth = 0,
): MusicObject[] {
  if (depth > 40 || value === null || typeof value !== 'object') return [];
  if (Array.isArray(value))
    return value.flatMap((entry) => findMusicNodes(entry, names, depth + 1));
  const data = musicObject(value);
  const found = names.flatMap((name) =>
    data[name] ? [musicObject(data[name])] : [],
  );
  if (found.length) return found;
  return Object.entries(data)
    .filter(
      ([key]) =>
        ![
          'trackingParams',
          'responseContext',
          'playbackTracking',
          'streamingData',
        ].includes(key),
    )
    .flatMap(([, child]) => findMusicNodes(child, names, depth + 1));
}

/** Reads bounded image metadata only from a renderer's image containers. */
export function contentImages(value: unknown): ContentImage[] {
  const images = findMusicNodes(value, [
    'musicThumbnailRenderer',
    'croppedSquareThumbnailRenderer',
  ]);
  const direct = musicObject(musicObject(value).thumbnail);
  const raw = images.length
    ? images.flatMap((image) =>
        musicArray(musicObject(image.thumbnail).thumbnails),
      )
    : musicArray(direct.thumbnails);
  return raw.flatMap((entry) => {
    const image = musicObject(entry);
    if (typeof image.url !== 'string' || !/^https:\/\//.test(image.url))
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

/** Reads artist links from text runs; separators and unrelated browse links are ignored. */
function contentArtists(value: unknown): ContentArtist[] {
  const runs = findMusicNodes(value, [
    'musicResponsiveListItemFlexColumnRenderer',
  ]).flatMap((column) => musicArray(musicObject(column.text).runs));
  const data = musicObject(value);
  const direct = ['subtitle', 'straplineTextOne', 'straplineTextTwo'].flatMap(
    (key) => musicArray(musicObject(data[key]).runs),
  );
  return [...runs, ...direct].flatMap((entry) => {
    const run = musicObject(entry);
    const id = musicObject(
      musicObject(run.navigationEndpoint).browseEndpoint,
    ).browseId;
    return typeof id === 'string' &&
      id.startsWith('UC') &&
      typeof run.text === 'string'
      ? [{ id, name: run.text }]
      : [];
  });
}

/** Converts a known item renderer into public metadata; unsupported cards return null. */
function contentItem(card: MusicObject, position: number): ContentItem | null {
  const columns = musicArray(card.flexColumns).map(
    (entry) =>
      musicObject(musicObject(entry).musicResponsiveListItemFlexColumnRenderer)
        .text,
  );
  const nav = musicObject(
    card.navigationEndpoint ??
      card.onTap ??
      musicObject(musicArray(musicObject(columns[0]).runs)[0])
        .navigationEndpoint,
  );
  const browse = musicObject(nav.browseEndpoint);
  const watch = musicObject(
    nav.watchEndpoint ??
      findMusicNodes(card.overlay ?? card.thumbnailOverlay, [
        'watchEndpoint',
      ])[0],
  );
  const playlistData = musicObject(card.playlistItemData);
  const videoId = playlistData.videoId ?? watch.videoId ?? card.videoId;
  const browseId = typeof browse.browseId === 'string' ? browse.browseId : '';
  const title = musicText(card.title ?? columns[0]);
  const subtitle = musicText(
    card.subtitle ?? columns[1] ?? card.longBylineText ?? card.shortBylineText,
  );
  const base = {
    title,
    subtitle,
    thumbnails: contentImages({
      thumbnail: card.thumbnail,
      thumbnailRenderer: card.thumbnailRenderer,
    }),
    artists: contentArtists(card),
  };
  if (browseId.startsWith('VL'))
    return { ...base, kind: 'playlist', id: browseId.slice(2) };
  if (/^MPRE|^MPED/.test(browseId))
    return { ...base, kind: 'album', id: browseId };
  if (browseId.startsWith('UC'))
    return { ...base, kind: 'artist', id: browseId };
  if (typeof videoId !== 'string' && !columns.length) return null;
  const id =
    typeof videoId === 'string' && /^[\w-]{11}$/.test(videoId) ? videoId : '';
  const fixed = musicObject(
    musicObject(musicArray(card.fixedColumns)[0])
      .musicResponsiveListItemFixedColumnRenderer,
  ).text;
  const duration =
    musicText(fixed ?? card.lengthText) ||
    musicArray(musicObject(columns[1]).runs)
      .map((run) => musicText(musicObject(run).text))
      .find((part) => /^\d+(?::[0-5]\d)+$/.test(part)) ||
    '';
  const playlistId =
    typeof watch.playlistId === 'string' ? watch.playlistId : undefined;
  return {
    ...base,
    kind: 'song',
    id,
    ...(id ? { videoId: id } : {}),
    ...(playlistId ? { playlistId } : {}),
    duration,
    ...(/^\d+(?::[0-5]\d)+$/.test(duration)
      ? {
          durationSeconds: duration.split(':').reduce((total, part) => {
            const seconds = total * 60;
            return seconds + Number(part);
          }, 0),
        }
      : {}),
    index:
      typeof watch.index === 'number' &&
      Number.isInteger(watch.index) &&
      watch.index >= 0
        ? watch.index
        : position,
    playable:
      !!id &&
      card.isPlayable !== false &&
      card.musicItemRendererDisplayPolicy !==
        'MUSIC_ITEM_RENDERER_DISPLAY_POLICY_GREY_OUT',
    ...(typeof playlistData.playlistSetVideoId === 'string'
      ? { setVideoId: playlistData.playlistSetVideoId }
      : {}),
  };
}

/** Reads recognized cards in display order, stopping before nested menu recommendations. */
function contentItems(value: unknown, offset: number): ContentItem[] {
  return findMusicNodes(value, [
    'musicResponsiveListItemRenderer',
    'musicTwoRowItemRenderer',
    'musicMultiRowListItemRenderer',
    'playlistPanelVideoRenderer',
  ])
    .map((card, index) => contentItem(card, offset + index))
    .filter((item): item is ContentItem => item !== null);
}

/** Extracts a continuation only from the active content container, excluding menus. */
function contentContinuation(value: unknown): string | undefined {
  const data = musicObject(value);
  const legacy = musicObject(
    musicObject(musicArray(data.continuations)[0]).nextContinuationData,
  ).continuation;
  if (typeof legacy === 'string') return legacy;
  const item = findMusicNodes(
    data.contents ?? data.items ?? data.continuationItems,
    ['continuationItemRenderer'],
  )[0];
  const token = musicObject(
    musicObject(item?.continuationEndpoint).continuationCommand,
  ).token;
  return typeof token === 'string' ? token : undefined;
}

/** Rejects service error envelopes using stable, non-sensitive API failures. */
export function checkMusicResponse(response: unknown): MusicObject {
  const data = musicObject(response);
  const error = musicObject(data.error);
  if (Object.keys(error).length)
    throw new LibraryError(
      error.code === 404
        ? 'NOT_FOUND'
        : error.code === 403
          ? 'FORBIDDEN'
          : 'UPSTREAM_ERROR',
    );
  if (
    data.status &&
    data.status !== 'STATUS_SUCCEEDED' &&
    data.status !== 'STATUS_SUCCESS'
  )
    throw new LibraryError('UPSTREAM_ERROR');
  return data;
}

/** Normalizes one actual service page and keeps navigation tokens desktop-only.
 * @param response Raw response from the signed-in renderer network manager.
 * @param detail Optional resource identity for a detail response.
 * @param offset Number of positions already consumed by this result's cursor.
 * @returns Public metadata plus private continuation and release navigation state.
 * @throws LibraryError for service errors or unsupported response structures.
 */
export function parseBrowseResponse(
  response: unknown,
  detail?: { id: string; kind: ContentItem['kind'] },
  offset = 0,
): ParsedBrowse {
  const raw = checkMusicResponse(response);
  const roots =
    raw.continuationContents ??
    raw.contents ??
    raw.onResponseReceivedActions ??
    raw.onResponseReceivedEndpoints;
  if (!roots) throw new LibraryError('UNSUPPORTED_RESPONSE');
  const containers = findMusicNodes(roots, [
    'musicPlaylistShelfRenderer',
    'musicPlaylistShelfContinuation',
    'musicShelfRenderer',
    'musicShelfContinuation',
    'musicCarouselShelfRenderer',
    'musicCardShelfRenderer',
    'gridRenderer',
    'gridContinuation',
    'appendContinuationItemsAction',
  ]);
  const headers = findMusicNodes(raw, [
    'musicResponsiveHeaderRenderer',
    'musicDetailHeaderRenderer',
    'musicImmersiveHeaderRenderer',
    'musicVisualHeaderRenderer',
    'musicHeaderRenderer',
  ]);
  const header = headers[0] ?? {};
  const editableHeader = findMusicNodes(raw, [
    'musicEditablePlaylistDetailHeaderRenderer',
  ])[0];
  const sections = containers.map((container) => ({
    title: musicText(
      container.title ??
        musicObject(
          findMusicNodes(container.header, [
            'musicCarouselShelfBasicHeaderRenderer',
          ])[0],
        ).title,
    ),
    items: [
      ...(container.onTap && contentItem(container, offset)
        ? [contentItem(container, offset)!]
        : []),
      ...contentItems(
        container.contents ?? container.items ?? container.continuationItems,
        offset,
      ),
    ],
  }));
  // Detail track lists exclude recommendation carousels; artist/home pages keep their sections.
  const trackDetail = detail?.kind === 'album' || detail?.kind === 'playlist';
  const trackShelves = trackDetail
    ? findMusicNodes(
        roots,
        detail?.kind === 'playlist'
          ? ['musicPlaylistShelfRenderer', 'musicPlaylistShelfContinuation']
          : ['musicShelfRenderer', 'musicShelfContinuation'],
      )
    : [];
  const active = trackDetail
    ? (trackShelves.length
        ? trackShelves
        : findMusicNodes(roots, ['appendContinuationItemsAction'])
      ).slice(0, 1)
    : containers;
  const items = active.flatMap((container) => [
    ...(container.onTap && contentItem(container, offset)
      ? [contentItem(container, offset)!]
      : []),
    ...contentItems(
      container.contents ?? container.items ?? container.continuationItems,
      offset,
    ),
  ]);
  const lists = findMusicNodes(roots, [
    'sectionListRenderer',
    'sectionListContinuation',
  ]);
  if (
    !containers.length &&
    !headers.length &&
    !lists.length &&
    !findMusicNodes(roots, ['messageRenderer']).length
  )
    throw new LibraryError('UNSUPPORTED_RESPONSE');
  if (trackDetail) {
    for (const row of musicArray(
      active[0]?.contents ?? active[0]?.continuationItems,
    )) {
      if (
        !findMusicNodes(row, [
          'musicResponsiveListItemRenderer',
          'musicTwoRowItemRenderer',
          'musicMultiRowListItemRenderer',
          'playlistPanelVideoRenderer',
          'continuationItemRenderer',
          'messageRenderer',
        ]).length
      )
        throw new LibraryError('UNSUPPORTED_RESPONSE');
    }
  }
  const continuation =
    contentContinuation(active[0]) ??
    (trackDetail ? undefined : contentContinuation(lists[0]));
  const watch = findMusicNodes(header, [
    'watchEndpoint',
    'watchPlaylistEndpoint',
  ])[0];
  const canonical = musicObject(
    musicObject(raw.microformat).microformatDataRenderer,
  ).urlCanonical;
  const canonicalPlaylist =
    typeof canonical === 'string'
      ? new URL(canonical, 'https://music.youtube.com').searchParams.get('list')
      : null;
  const playlistId =
    typeof watch?.playlistId === 'string'
      ? watch.playlistId
      : (canonicalPlaylist ?? undefined);
  const subscription = findMusicNodes(header, ['subscribeButtonRenderer'])[0];
  const toggles = findMusicNodes(header, [
    'toggleButtonRenderer',
    'toggleMenuServiceItemRenderer',
  ]);
  const savedToggle = toggles.find((toggle) =>
    /LIBRARY|BOOKMARK/.test(
      String(musicObject(toggle.defaultIcon ?? toggle.icon).iconType),
    ),
  );
  const releases = containers.flatMap((container, index) => {
    const endpoint = findMusicNodes(container.header, ['browseEndpoint'])[0];
    if (!endpoint || typeof endpoint.browseId !== 'string')
      return sections[index].items.some((item) => item.kind === 'album')
        ? [{ title: sections[index].title, items: sections[index].items }]
        : [];
    return [
      {
        title: sections[index].title,
        endpoint: {
          browseId: endpoint.browseId,
          ...(typeof endpoint.params === 'string'
            ? { params: endpoint.params }
            : {}),
        },
        items: sections[index].items,
      },
    ];
  });
  const privacy = musicObject(
    musicObject(editableHeader?.editHeader).musicPlaylistEditHeaderRenderer,
  ).privacy;
  return {
    page: {
      items,
      nextCursor: null,
      sections,
      ...(detail
        ? {
            ...detail,
            title: musicText(header.title),
            subtitle: musicText(header.subtitle),
            description:
              musicText(header.description) ||
              musicText(
                musicObject(
                  findMusicNodes(header.description, [
                    'musicDescriptionShelfRenderer',
                  ])[0],
                ).description,
              ),
            thumbnails: contentImages({ thumbnail: header.thumbnail }).length
              ? contentImages({ thumbnail: header.thumbnail })
              : contentImages(header),
            artists: contentArtists(header).length
              ? contentArtists(header)
              : detail.kind === 'artist'
                ? [{ id: detail.id, name: musicText(header.title) }]
                : (items[0]?.artists ?? []),
            ...(playlistId ? { playlistId } : {}),
            ...(detail.kind === 'playlist'
              ? { editable: !!editableHeader }
              : {}),
            ...(typeof privacy === 'string' ? { privacy } : {}),
            ...(typeof subscription?.subscribed === 'boolean'
              ? { followed: subscription.subscribed }
              : {}),
            ...(typeof savedToggle?.isToggled === 'boolean'
              ? { saved: savedToggle.isToggled }
              : {}),
          }
        : {}),
    },
    continuation,
    positions: items.length,
    releases,
  };
}
