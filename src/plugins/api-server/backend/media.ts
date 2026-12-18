import { z } from 'zod';

import type { LibraryRequest, LibraryResult } from './library-renderer';
import type { SongInfo } from '@/providers/song-info';

/** JSON-safe laptop metadata, excluding Electron's in-memory image object. */
export type PublicSong = Omit<SongInfo, 'image'>;

/** Authoritative player snapshot used on reconnect and by remote media sessions. */
export interface MediaSnapshot {
  song?: PublicSong;
  isPlaying: boolean;
  position: number;
  volume: number;
  muted: boolean;
  sampledAt: number;
}

const NativeMediaSchema = z.object({
  videoId: z.string(),
  title: z.string(),
  artist: z.string(),
  imageSrc: z.string().nullable(),
  songDuration: z.number().finite().nonnegative(),
  elapsedSeconds: z.number().finite().nonnegative(),
  isPaused: z.boolean(),
  // Standalone native playback has no playlist; never retain cached context.
  playlistId: z
    .string()
    .nullish()
    .transform((value) => value ?? undefined),
  volume: z.number().min(0).max(100),
  muted: z.boolean(),
  sampledAt: z.number(),
});

/** Removes desktop-only objects and invalid progress from a metadata event.
 * @param song Latest laptop provider metadata.
 * @returns JSON-safe metadata, with progress bounded by a finite duration.
 */
export function publicSong(song: SongInfo): PublicSong {
  const result = { ...song };
  delete result.image;
  const duration = Number.isFinite(result.songDuration)
    ? Math.max(0, result.songDuration)
    : 0;
  const position = Number.isFinite(result.elapsedSeconds)
    ? Math.max(0, result.elapsedSeconds ?? 0)
    : 0;
  return {
    ...result,
    songDuration: duration,
    elapsedSeconds: duration ? Math.min(position, duration) : position,
  };
}

/** Reads actual media-element state rather than extrapolating a cached progress bar.
 * @param request Scoped player bridge.
 * @param cached Latest metadata, used only when its video ID matches the live player.
 * @returns A current remote media snapshot, or null while the player is unavailable.
 */
export async function readMediaSnapshot(
  request: (request: LibraryRequest) => Promise<LibraryResult>,
  cached?: SongInfo,
): Promise<MediaSnapshot | null> {
  const result = await request({ operation: 'media' });
  if (!result.ok) return null;
  const parsed = NativeMediaSchema.safeParse(result.data);
  if (!parsed.success) return null;
  const live = parsed.data;
  const song = live.videoId
    ? publicSong({
        ...(cached?.videoId === live.videoId
          ? cached
          : {
              views: 0,
              mediaType: 'OTHER_VIDEO' as SongInfo['mediaType'],
              url: `https://music.youtube.com/watch?v=${encodeURIComponent(live.videoId)}`,
            }),
        videoId: live.videoId,
        title: live.title,
        artist: live.artist,
        imageSrc: live.imageSrc,
        songDuration: live.songDuration,
        elapsedSeconds: live.elapsedSeconds,
        isPaused: live.isPaused,
        playlistId: live.playlistId,
      })
    : undefined;
  return {
    song,
    position: live.elapsedSeconds,
    isPlaying: !!song && !live.isPaused,
    volume: live.volume,
    muted: live.muted,
    sampledAt: live.sampledAt,
  };
}
