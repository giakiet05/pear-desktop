import { randomInt, randomUUID } from 'node:crypto';

import {
  checkMusicResponse,
  findMusicNodes,
  musicObject,
  parseBrowseResponse,
  type BrowsePage,
  type ContentItem,
  type ParsedBrowse,
} from './browse-model';
import {
  LibraryError,
  type LibraryPlaylist,
  type LibraryTrack,
} from './library';

import type {
  LibraryRequest,
  LibraryResult,
  MusicServicePath,
} from './library-renderer';

/** Supported public read operations; clients never provide a service path. */
export type BrowseResource =
  | 'playlist-library'
  | 'albums'
  | 'artists'
  | 'liked-songs'
  | 'album'
  | 'artist'
  | 'playlist'
  | 'home'
  | 'history'
  | 'search'
  | 'releases';
/** Validated resource/query input, excluding internal continuation tokens. */
export interface BrowseInput {
  id?: string;
  q?: string;
  type?: string;
  cursor?: string;
}
/** Validated play-now request; an album is resolved to its actual playlist context. */
export interface PlaybackInput {
  videoId?: string;
  playlistId?: string;
  albumId?: string;
  index?: number;
  shuffle?: boolean;
}
/** Explicit playlist edits; removal/movement use per-occurrence IDs. */
export type PlaylistEdit =
  | { type: 'rename'; title: string }
  | { type: 'add'; videoIds: string[] }
  | { type: 'remove'; items: { videoId: string; setVideoId: string }[] }
  | { type: 'move'; setVideoId: string; afterSetVideoId: string | null };
/** A write is confirmed only after independent readback matches the requested change. */
export interface MutationResult {
  status: 'confirmed' | 'submitted';
  verified: boolean;
  resource?: BrowsePage;
  id?: string;
}
/** Cursor data is desktop-only and never includes Google credentials. */
interface BrowseCursor {
  scope: string;
  endpoint: MusicServicePath;
  body: Record<string, unknown>;
  token: string;
  offset: number;
  expires: number;
  metadata: BrowsePage;
}

// The same music-search protobuf parameters used by ytmusicapi's category filters.
const searchParams: Record<string, string> = {
  songs: 'EgWKAQIIAWoMEA4QChADEAQQCRAF',
  albums: 'EgWKAQIYAWoMEA4QChADEAQQCRAF',
  artists: 'EgWKAQIgAWoMEA4QChADEAQQCRAF',
  playlists: 'Eg-KAQwIABAAGAAgACgBMABqChAEEAMQCRAFEAo%3D',
};

/** Coordinates scoped account reads, pagination and ordered writes through the player. */
export class MusicBrowseService {
  private readonly cursors = new Map<string, BrowseCursor>();
  private readonly releaseEndpoints = new Map<
    string,
    ParsedBrowse['releases']
  >();
  private readonly artistChannels = new Map<string, string>();
  private readonly artistActions = new Map<
    string,
    { follow: Record<string, unknown>; unfollow: Record<string, unknown> }
  >();
  private readonly mutations = new Map<string, Promise<unknown>>();

  /** Creates the account service using an injectable, credential-free desktop boundary. */
  constructor(
    private readonly request: (
      request: LibraryRequest,
    ) => Promise<LibraryResult>,
    private readonly now: () => number = Date.now,
  ) {}

  /** Calls one fixed service path; raw errors are converted to stable API codes. */
  private async call(
    endpoint: MusicServicePath,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    const result = await this.request({ operation: 'service', endpoint, body });
    if (!result.ok) throw new LibraryError(result.error);
    return checkMusicResponse(result.data);
  }

  /** Resolves a read request to an allowlisted service operation using actual release endpoints. */
  private async source(
    resource: BrowseResource,
    input: BrowseInput,
  ): Promise<{
    endpoint: MusicServicePath;
    body: Record<string, unknown>;
    detail?: { id: string; kind: ContentItem['kind'] };
  }> {
    if (resource === 'search')
      return {
        endpoint: '/search',
        body: {
          query: input.q,
          ...(searchParams[input.type ?? '']
            ? { params: searchParams[input.type ?? ''] }
            : {}),
        },
      };
    if (resource === 'releases') {
      if (!this.releaseEndpoints.has(input.id!))
        await this.read('artist', { id: input.id });
      const sections = this.releaseEndpoints.get(input.id!) ?? [];
      const release = sections.find((section) =>
        input.type === 'singles'
          ? /single|ep\b/i.test(section.title)
          : /album/i.test(section.title),
      );
      if (!release?.endpoint) throw new LibraryError('NOT_FOUND');
      return { endpoint: '/browse', body: { ...release.endpoint } };
    }
    const ids: Partial<Record<BrowseResource, string>> = {
      'playlist-library': 'FEmusic_liked_playlists',
      'albums': 'FEmusic_liked_albums',
      'artists': 'FEmusic_library_corpus_artists',
      'liked-songs': 'VLLM',
      'home': 'FEmusic_home',
      'history': 'FEmusic_history',
    };
    const browseId =
      ids[resource] ?? (resource === 'playlist' ? `VL${input.id}` : input.id);
    const detail = ['album', 'artist', 'playlist'].includes(resource)
      ? { id: input.id!, kind: resource as ContentItem['kind'] }
      : undefined;
    return { endpoint: '/browse', body: { browseId }, detail };
  }

  /** Reads a page without navigation or queue mutation.
   * @param resource Fixed account/catalogue resource.
   * @param input Validated identity, category and opaque cursor.
   * @returns Normalized metadata and a resource-scoped next cursor.
   * @throws LibraryError on expired cursors, unsupported shapes or service failure.
   */
  async read(
    resource: BrowseResource,
    input: BrowseInput = {},
  ): Promise<BrowsePage> {
    const { cursor } = input;
    if (resource === 'releases' && !cursor) {
      await this.read('artist', { id: input.id });
      const release = this.releaseEndpoints
        .get(input.id!)
        ?.find((section) =>
          input.type === 'singles'
            ? /single|ep\b/i.test(section.title)
            : /album/i.test(section.title),
        );
      if (release && !release.endpoint)
        return { items: release.items, nextCursor: null };
    }
    const scope = JSON.stringify({
      resource,
      id: input.id ?? null,
      q: input.q ?? null,
      type: input.type ?? null,
    });
    const previous = cursor ? this.cursors.get(cursor) : undefined;
    if (
      cursor &&
      (!previous || previous.scope !== scope || previous.expires <= this.now())
    )
      throw new LibraryError('INVALID_CURSOR');
    const source = previous
      ? {
          endpoint: previous.endpoint,
          body: previous.body,
          detail:
            previous.metadata.id && previous.metadata.kind
              ? { id: previous.metadata.id, kind: previous.metadata.kind }
              : undefined,
        }
      : await this.source(resource, input);
    const raw = await this.call(source.endpoint, {
      ...source.body,
      ...(previous ? { continuation: previous.token } : {}),
    });
    const parsed = parseBrowseResponse(
      raw,
      source.detail,
      previous?.offset ?? 0,
    );
    const page = previous
      ? {
          ...parsed.page,
          ...previous.metadata,
          items: parsed.page.items,
          sections: parsed.page.sections,
        }
      : parsed.page;
    if (resource === 'artist' && !cursor) {
      this.releaseEndpoints.set(input.id!, parsed.releases);
      const subscription = findMusicNodes(raw, ['subscribeButtonRenderer'])[0];
      const channel = subscription?.channelId;
      if (typeof channel === 'string' && /^UC[\w-]+$/.test(channel))
        this.artistChannels.set(input.id!, channel);
      if (typeof channel === 'string') {
        const payload = (key: 'subscribeEndpoint' | 'unsubscribeEndpoint') => {
          const endpoint = findMusicNodes(subscription, [key])[0];
          const targets = endpoint?.channelIds;
          const target =
            Array.isArray(targets) &&
            targets.length === 1 &&
            typeof targets[0] === 'string' &&
            /^UC[\w-]+$/.test(targets[0])
              ? targets[0]
              : channel;
          return {
            channelIds: [target],
            ...(typeof endpoint?.params === 'string'
              ? { params: endpoint.params }
              : {
                  params: key === 'subscribeEndpoint' ? 'EgIIAhgA' : 'CgIIAhgA',
                }),
            ...(typeof endpoint?.siloName === 'string'
              ? { siloName: endpoint.siloName }
              : {}),
          };
        };
        const follow = payload('subscribeEndpoint');
        this.artistChannels.set(input.id!, follow.channelIds[0]);
        this.artistActions.set(input.id!, {
          follow,
          unfollow: payload('unsubscribeEndpoint'),
        });
      }
    }
    for (const [key, value] of this.cursors)
      if (value.expires <= this.now()) this.cursors.delete(key);
    if (parsed.continuation) {
      if (previous?.token === parsed.continuation)
        throw new LibraryError('UNSUPPORTED_RESPONSE');
      if (this.cursors.size >= 256)
        this.cursors.delete(this.cursors.keys().next().value!);
      const token = randomUUID();
      this.cursors.set(token, {
        scope,
        ...source,
        token: parsed.continuation,
        offset: (previous?.offset ?? 0) + parsed.positions,
        expires: this.now() + 600_000,
        metadata: { ...page, items: [], nextCursor: null, sections: undefined },
      });
      page.nextCursor = token;
    } else page.nextCursor = null;
    return page;
  }

  /** Reads all pages for mutation validation, preserving occurrence ordering and duplicates. */
  private async all(
    resource: BrowseResource,
    input: BrowseInput = {},
  ): Promise<BrowsePage> {
    const first = await this.read(resource, input);
    const result = { ...first, items: [...first.items] };
    let cursor = first.nextCursor;
    const seen = new Set<string>();
    while (cursor) {
      if (seen.has(cursor)) throw new LibraryError('UNSUPPORTED_RESPONSE');
      seen.add(cursor);
      const next = await this.read(resource, { ...input, cursor });
      result.items.push(...next.items);
      cursor = next.nextCursor;
    }
    return { ...result, nextCursor: null };
  }

  /** Serializes writes to one resource; failures never poison the following operation. */
  private async ordered<T>(
    key: string,
    operation: () => Promise<T>,
  ): Promise<T> {
    const previous = this.mutations.get(key) ?? Promise.resolve();
    const running = previous.catch(() => undefined).then(operation);
    this.mutations.set(key, running);
    try {
      return await running;
    } finally {
      if (this.mutations.get(key) === running) this.mutations.delete(key);
    }
  }

  /** Plays a song, playlist or album using actual playlist context; shuffle uses the native queue.
   * @param input Validated content identity and optional selected global position.
   * @returns Nothing after navigation/shuffle submission, or throws a safe failure.
   */
  async play(input: PlaybackInput): Promise<void> {
    let playlistId = input.playlistId;
    let videoId = input.videoId;
    let index = input.index ?? 0;
    if (input.albumId) {
      const album = await this.read('album', { id: input.albumId });
      playlistId =
        album.playlistId ??
        album.items.find((item) => item.playlistId)?.playlistId;
      if (!playlistId) throw new LibraryError('UNSUPPORTED_RESPONSE');
      if (!videoId && !input.shuffle)
        videoId = album.items.find((item) => item.index === index)?.videoId;
    }
    if (input.shuffle) {
      if (!playlistId) throw new LibraryError('CONFLICT');
      const playlist = await this.all('playlist', { id: playlistId });
      const playable = playlist.items.filter(
        (item) => item.playable && item.videoId,
      );
      if (!playable.length) throw new LibraryError('NOT_FOUND');
      if (!videoId) {
        const selected = playable[randomInt(playable.length)];
        videoId = selected.videoId;
        index = selected.index ?? 0;
      }
    }
    const result = await this.request({
      operation: 'play',
      playlistId,
      videoId,
      index,
    });
    if (!result.ok) throw new LibraryError(result.error);
    if (input.shuffle && playlistId && videoId) {
      const deadline = this.now() + 15_000;
      let ready = false;
      while (this.now() < deadline) {
        const state = await this.request({ operation: 'media' });
        const media = state.ok ? musicObject(state.data) : {};
        if (
          media.playlistId === playlistId &&
          media.videoId === videoId &&
          media.queueReady === true &&
          media.pageId !== musicObject(result.data).pageId
        ) {
          ready = true;
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      if (!ready) throw new LibraryError('TIMEOUT');
      const shuffled = await this.request({
        operation: 'shuffle',
        playlistId,
        videoId,
      });
      if (!shuffled.ok) throw new LibraryError(shuffled.error);
    }
  }

  /** Creates a private playlist and verifies the resulting title/privacy by readback. */
  async create(title: string): Promise<MutationResult> {
    const raw = await this.call('/playlist/create', {
      title,
      privacyStatus: 'PRIVATE',
      videoIds: [],
    });
    if (typeof raw.playlistId !== 'string' || !/^[\w-]+$/.test(raw.playlistId))
      throw new LibraryError('UNSUPPORTED_RESPONSE');
    const id = raw.playlistId;
    return {
      id,
      ...(await this.verifyReadback(
        () => this.read('playlist', { id }),
        (resource) =>
          resource.title === title && resource.privacy === 'PRIVATE',
      )),
    };
  }

  /** Polls only readback after a successful write; the mutation itself is never repeated.
   * @param read Fresh account read for the mutated resource.
   * @param matches Predicate describing the requested resulting state.
   * @returns Confirmed metadata, or an explicit unverified submission on delayed visibility.
   */
  private async verifyReadback(
    read: () => Promise<BrowsePage>,
    matches: (resource: BrowsePage) => boolean,
  ): Promise<MutationResult> {
    let resource: BrowsePage | undefined;
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        resource = await read();
        if (matches(resource))
          return { status: 'confirmed', verified: true, resource };
      } catch (error) {
        if (
          !(error instanceof LibraryError) ||
          !['NOT_FOUND', 'UNSUPPORTED_RESPONSE', 'UPSTREAM_ERROR'].includes(
            error.code,
          )
        )
          throw error;
      }
      if (attempt < 4) {
        const multiplier = 2 ** attempt;
        await new Promise((resolve) => setTimeout(resolve, 200 * multiplier));
      }
    }
    return {
      status: 'submitted',
      verified: false,
      ...(resource ? { resource } : {}),
    };
  }

  /** Validates ownership and occurrences, then verifies a serialized playlist edit.
   * @param id Playlist ID; existing foreign/uneditable playlists are rejected.
   * @param edit Validated exact-occurrence operation.
   * @returns Confirmation only when a fresh read matches the requested change.
   */
  async edit(id: string, edit: PlaylistEdit): Promise<MutationResult> {
    return this.ordered(`playlist:${id}`, async () => {
      const before = await this.all('playlist', { id });
      if (!before.editable) throw new LibraryError('FORBIDDEN');
      let actions: Record<string, unknown>[] = [];
      let expectedOrder: (string | undefined)[] | undefined;
      if (edit.type === 'rename')
        actions = [
          { action: 'ACTION_SET_PLAYLIST_NAME', playlistName: edit.title },
        ];
      if (edit.type === 'add')
        actions = edit.videoIds.map((videoId) => ({
          action: 'ACTION_ADD_VIDEO',
          addedVideoId: videoId,
          dedupeOption: 'DEDUPE_OPTION_SKIP',
        }));
      if (edit.type === 'remove') {
        if (
          edit.items.some(
            (item) =>
              !before.items.some(
                (row) =>
                  row.videoId === item.videoId &&
                  row.setVideoId === item.setVideoId,
              ),
          )
        )
          throw new LibraryError('CONFLICT');
        actions = edit.items.map((item) => ({
          action: 'ACTION_REMOVE_VIDEO',
          removedVideoId: item.videoId,
          setVideoId: item.setVideoId,
        }));
      }
      if (edit.type === 'move') {
        const moved = before.items.find(
          (item) => item.setVideoId === edit.setVideoId,
        );
        if (
          !moved ||
          edit.afterSetVideoId === edit.setVideoId ||
          (edit.afterSetVideoId !== null &&
            !before.items.some(
              (item) => item.setVideoId === edit.afterSetVideoId,
            ))
        )
          throw new LibraryError('CONFLICT');
        const remaining = before.items.filter(
          (item) => item.setVideoId !== edit.setVideoId,
        );
        const position =
          edit.afterSetVideoId === null
            ? 0
            : remaining.findIndex(
                (item) => item.setVideoId === edit.afterSetVideoId,
              ) + 1;
        remaining.splice(position, 0, moved);
        expectedOrder = remaining.map((item) => item.setVideoId);
        if (
          edit.afterSetVideoId === null &&
          before.items[0]?.setVideoId !== edit.setVideoId
        ) {
          actions = [
            {
              action: 'ACTION_MOVE_VIDEO_BEFORE',
              setVideoId: edit.setVideoId,
              movedSetVideoIdSuccessor: before.items[0]?.setVideoId,
            },
          ];
        } else if (edit.afterSetVideoId !== null)
          actions = [
            {
              action: 'ACTION_MOVE_VIDEO_AFTER',
              setVideoId: edit.setVideoId,
              movedSetVideoIdPredecessor: edit.afterSetVideoId,
            },
          ];
      }
      if (actions.length)
        await this.call('/browse/edit_playlist', { playlistId: id, actions });
      return this.verifyReadback(
        () => this.all('playlist', { id }),
        (resource) => {
          let verified = false;
          if (edit.type === 'rename') verified = resource.title === edit.title;
          if (edit.type === 'remove')
            verified =
              resource.items.length ===
                before.items.length - edit.items.length &&
              edit.items.every(
                (item) =>
                  !resource.items.some(
                    (row) => row.setVideoId === item.setVideoId,
                  ),
              );
          if (edit.type === 'move')
            verified =
              JSON.stringify(resource.items.map((item) => item.setVideoId)) ===
              JSON.stringify(expectedOrder);
          if (edit.type === 'add')
            verified =
              resource.items.length ===
                before.items.length + edit.videoIds.length &&
              edit.videoIds.every(
                (videoId) =>
                  resource.items.filter((item) => item.videoId === videoId)
                    .length ===
                  before.items.filter((item) => item.videoId === videoId)
                    .length +
                    edit.videoIds.filter((id) => id === videoId).length,
              );
          return verified;
        },
      );
    });
  }

  /** Saves/unsaves an album or playlist and confirms membership in the account library. */
  async save(
    kind: 'album' | 'playlist',
    id: string,
    saved: boolean,
  ): Promise<MutationResult> {
    return this.ordered(`${kind}:${id}`, async () => {
      const detail = await this.read(kind, { id });
      const playlistId = kind === 'playlist' ? id : detail.playlistId;
      if (!playlistId) throw new LibraryError('UNSUPPORTED_RESPONSE');
      await this.call(saved ? '/like/like' : '/like/removelike', {
        target: { playlistId },
      });
      const result = await this.verifyReadback(
        () => this.all(kind === 'album' ? 'albums' : 'playlist-library'),
        (membership) =>
          membership.items.some((item) => item.id === id) === saved,
      );
      return {
        status: result.status,
        verified: result.verified,
        resource: { ...detail, ...(result.verified ? { saved } : {}) },
      };
    });
  }

  /** Follows/unfollows the actual subscription channel exposed by the artist header. */
  async follow(id: string, followed: boolean): Promise<MutationResult> {
    return this.ordered(`artist:${id}`, async () => {
      await this.read('artist', { id });
      const channelId = this.artistChannels.get(id);
      if (!channelId) throw new LibraryError('UNSUPPORTED_RESPONSE');
      await this.call(
        followed ? '/subscription/subscribe' : '/subscription/unsubscribe',
        this.artistActions.get(id)?.[followed ? 'follow' : 'unfollow'] ?? {
          channelIds: [channelId],
        },
      );
      return this.verifyReadback(
        async () => {
          const resource = await this.read('artist', { id });
          const subscriptions = await this.all('artists');
          return {
            ...resource,
            followed: subscriptions.items.some(
              (item) => item.id === id || item.id === channelId,
            ),
          };
        },
        (resource) => resource.followed === followed,
      );
    });
  }
}

/** Preserves the original playlist route's null-video and required-duration contract. */
export class PlaylistRouteAdapter {
  /** Wraps the expanded account service without changing existing playlist clients. */
  constructor(private readonly service: MusicBrowseService) {}
  /** Lists account playlists or one resource-scoped track page. */
  browse(
    id?: undefined,
    cursor?: string,
  ): Promise<{ items: LibraryPlaylist[]; nextCursor: string | null }>;
  /** Reads playlist details with compatible track fields plus additive edit metadata. */
  browse(
    id: string,
    cursor?: string,
  ): Promise<{ id: string; items: LibraryTrack[]; nextCursor: string | null }>;
  async browse(
    id?: string,
    cursor?: string,
  ): Promise<{
    id?: string;
    items: (LibraryPlaylist | LibraryTrack)[];
    nextCursor: string | null;
  }> {
    const page = await this.service.read(id ? 'playlist' : 'playlist-library', {
      ...(id ? { id } : {}),
      ...(cursor ? { cursor } : {}),
    });
    if (!id) return page;
    return {
      ...page,
      id,
      items: page.items.map((item) => ({
        ...item,
        videoId: item.videoId ?? null,
        duration: item.duration ?? '',
        index: item.index ?? 0,
        playable: item.playable ?? false,
      })),
    };
  }
  /** Submits the same selected-song playback request accepted by the original API. */
  async play(id: string, videoId: string, index: number): Promise<void> {
    await this.service.play({ playlistId: id, videoId, index });
  }
}
