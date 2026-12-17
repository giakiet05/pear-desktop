import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

import { expect, test, _electron as electron } from '@playwright/test';

for (const hostname of ['0.0.0.0', '192.168.1.2', '100.128.1.1', 'not-an-ip']) {
  test(`development launcher rejects unsafe hostname ${hostname} before opening a profile`, async ({}, testInfo) => {
    test.skip(
      process.env.PEAR_PLAYLIST_ELECTRON_TEST !== '1',
      'Opt in to run the Electron launcher',
    );
    const root = resolve(import.meta.dirname, '..');
    const profile = testInfo.outputPath('unused-profile');
    const executable = createRequire(import.meta.url)('electron') as string;
    const result = spawnSync(
      executable,
      [resolve(root, 'tools/playlist-api-dev.mjs')],
      {
        cwd: root,
        env: {
          ...process.env,
          PEAR_PLAYLIST_PROFILE: profile,
          PEAR_PLAYLIST_HOST: hostname,
        },
        encoding: 'utf8',
        timeout: 10_000,
      },
    );
    expect(result.status).toBe(1);
    expect(result.stderr).toContain(
      'PEAR_PLAYLIST_HOST must be 127.0.0.1 or a Tailscale IPv4 address',
    );
    expect(existsSync(profile)).toBe(false);
  });
}

test('isolated built API enforces authorization and executes its bridge in a controlled Chromium page', async ({}, testInfo) => {
  test.skip(
    process.env.PEAR_PLAYLIST_ELECTRON_TEST !== '1',
    'Opt in after pnpm build; launches an isolated desktop window',
  );
  const root = resolve(import.meta.dirname, '..');
  const profile = testInfo.outputPath('profile');
  await mkdir(profile, { recursive: true, mode: 0o700 });
  await writeFile(
    resolve(profile, 'config.json'),
    JSON.stringify({
      options: { autoUpdates: false, resumeOnStart: false },
      plugins: {
        'api-server': {
          enabled: true,
          hostname: '127.0.0.1',
          port: 26539,
          authStrategy: 'AUTH_AT_FIRST',
          authorizedClients: ['library-test'],
        },
      },
    }),
    { flag: 'wx', mode: 0o600 },
  );
  const app = await electron.launch({
    cwd: root,
    args: [resolve(root, 'tools/playlist-api-dev.mjs'), '--disable-gpu'],
    env: {
      ...process.env,
      PEAR_PLAYLIST_PROFILE: profile,
      PEAR_PLAYLIST_HOST: '127.0.0.1',
    },
  });
  try {
    expect(await app.evaluate(({ app }) => app.getPath('userData'))).toBe(
      profile,
    );
    await expect
      .poll(async () => {
        try {
          return (await fetch('http://127.0.0.1:26539/doc')).status;
        } catch {
          return 0;
        }
      })
      .toBe(200);
    const base = 'http://127.0.0.1:26539/api/v1/library/playlists';
    expect((await fetch(base)).status).toBe(401);

    const authorization = await fetch(
      'http://127.0.0.1:26539/auth/library-test',
      { method: 'POST' },
    );
    expect(authorization.status).toBe(200);
    const { accessToken: token } = (await authorization.json()) as {
      accessToken: string;
    };
    const headers = { authorization: `Bearer ${token}` };
    const page = await app.firstWindow();
    const mainWindow = await app.browserWindow(page);
    const livePage = await page.evaluate(() => ({
      origin: location.origin,
      hasApp: !!document.querySelector('ytmusic-app'),
      hasConfig: !!(window as Window & { ytcfg?: unknown }).ytcfg,
    }));
    console.log('Fresh isolated page state:', livePage);
    // Keep build verification deterministic; this is not an authenticated YouTube test.
    await page.route('https://music.youtube.com/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: '<!doctype html><ytmusic-app></ytmusic-app><script>window.ytcfg = { get: () => false };</script>',
      }),
    );
    await page.goto('https://music.youtube.com/');
    await expect
      .poll(() =>
        mainWindow.evaluate((window) => ({
          title: window.getTitle(),
          visible: window.isVisible(),
          minimized: window.isMinimized(),
        })),
      )
      .toEqual({
        title: 'Pear Desktop - Playlist API Dev',
        visible: true,
        minimized: false,
      });
    const signedOut = await fetch(base, { headers });
    expect(signedOut.status).toBe(409);
    expect(await signedOut.json()).toEqual({ error: 'SIGN_IN_REQUIRED' });

    // A synthetic network response checks the minified bridge in a real Chromium page.
    await page.evaluate(() => {
      const config = (
        window as Window & { ytcfg?: { get: (key: string) => unknown } }
      ).ytcfg;
      if (!config) throw new Error('Controlled page configuration is missing');
      const get = config.get.bind(config);
      config.get = (key) => (key === 'LOGGED_IN' ? true : get(key));
      const player = document.querySelector('ytmusic-app') as HTMLElement & {
        networkManager: {
          fetch: (url: string, body: unknown) => Promise<unknown>;
        };
      };
      player.networkManager = {
        fetch: async (_url, body) =>
          (body as { browseId: string }).browseId === 'VLPL_test'
            ? {
                contents: {
                  musicPlaylistShelfRenderer: {
                    contents: ['zzzzzzzzzzz', 'abcdefghijk'].map((videoId) => ({
                      musicResponsiveListItemRenderer: {
                        playlistItemData: { videoId },
                        flexColumns: [
                          {
                            musicResponsiveListItemFlexColumnRenderer: {
                              text: { simpleText: 'Test song' },
                            },
                          },
                        ],
                      },
                    })),
                  },
                },
              }
            : {
                contents: {
                  gridRenderer: {
                    items: [
                      {
                        musicTwoRowItemRenderer: {
                          navigationEndpoint: {
                            browseEndpoint: { browseId: 'VLPL_test' },
                          },
                          title: { simpleText: 'Test playlist' },
                        },
                      },
                    ],
                  },
                },
              },
      };
    });
    const playlists = await fetch(base, { headers });
    expect(playlists.status).toBe(200);
    expect(await playlists.json()).toMatchObject({
      items: [{ id: 'PL_test', title: 'Test playlist' }],
      nextCursor: null,
    });
    const songs = await fetch(`${base}/PL_test`, { headers });
    expect(songs.status).toBe(200);
    const tracks = (await songs.json()) as {
      items: { videoId: string; index: number }[];
    };
    const selected = tracks.items[1];
    expect(selected).toMatchObject({ videoId: 'abcdefghijk', index: 1 });
    const play = await fetch(`${base}/PL_test/play`, {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: JSON.stringify({
        videoId: selected.videoId,
        index: selected.index,
      }),
    });
    expect(play.status).toBe(202);
    await expect(page).toHaveURL(
      'https://music.youtube.com/watch?v=abcdefghijk&list=PL_test&index=2',
    );
  } finally {
    await app.close();
  }
});
