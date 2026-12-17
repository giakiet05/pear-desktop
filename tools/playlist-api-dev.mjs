import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { app } from 'electron';

const requestedHost = process.env.PEAR_PLAYLIST_HOST;
if (requestedHost !== undefined) {
  const octets = requestedHost.split('.').map(Number);
  if (
    !isIPv4(requestedHost) ||
    (requestedHost !== '127.0.0.1' &&
      !(octets[0] === 100 && octets[1] >= 64 && octets[1] <= 127))
  ) {
    console.error(
      'PEAR_PLAYLIST_HOST must be 127.0.0.1 or a Tailscale IPv4 address in 100.64.0.0/10',
    );
    app.exit(1);
  }
}

// Select the profile before importing anything that can initialize electron-store.
const profile = resolve(
  process.env.PEAR_PLAYLIST_PROFILE ??
    join(tmpdir(), 'pear-desktop-playlist-api-dev'),
);
mkdirSync(profile, { recursive: true, mode: 0o700 });
app.setName('pear-desktop-playlist-api-dev');
app.setPath('userData', profile);
app.setPath('sessionData', profile);
app.setAppPath(resolve(import.meta.dirname, '..'));
// A script entrypoint has version "0.0" in Electron; conf requires package semver.
const metadata = JSON.parse(
  readFileSync(resolve(import.meta.dirname, '../package.json'), 'utf8'),
);
app.getVersion = () => metadata.version;
// A development instance must not claim the installed player's URL handler or autostart entry.
app.setAsDefaultProtocolClient = () => false;
app.setLoginItemSettings = () => undefined;

// Existing development profiles may predate appVisible; show only the main window explicitly.
app.once('browser-window-created', (_event, window) => {
  const title = 'Pear Desktop - Playlist API Dev';
  if (requestedHost !== undefined) {
    window.webContents.once('dom-ready', async () => {
      try {
        // Use the same narrow configuration update as the plugin's normal settings UI.
        await window.webContents.executeJavaScript(
          `(async () => {
            const desired = ${JSON.stringify({ hostname: requestedHost, port: 26539, authStrategy: 'AUTH_AT_FIRST' })};
            const current = await window.ipcRenderer.invoke('peard:get-config', 'api-server');
            if (current.hostname !== desired.hostname || current.port !== desired.port || current.authStrategy !== desired.authStrategy) {
              await window.ipcRenderer.invoke('peard:set-config', 'api-server', desired);
            }
          })()`,
        );
        console.info(
          JSON.stringify({
            event: 'playlist-api-development-bind',
            hostname: requestedHost,
            port: 26539,
            authorization: 'AUTH_AT_FIRST',
          }),
        );
      } catch {
        console.error(
          'Failed to apply the development API hostname through the settings IPC',
        );
        app.exit(1);
      }
    });
  }
  window.on('page-title-updated', (event) => {
    event.preventDefault();
    window.setTitle(title);
  });

  /** Shows the development player without changing its profile or playback state. */
  function showDevelopmentWindow() {
    if (window.isDestroyed()) return;
    window.setTitle(title);
    window.show();
    window.focus();
    console.info(
      JSON.stringify({
        event: 'playlist-api-development-window',
        title: window.getTitle(),
        visible: window.isVisible(),
        minimized: window.isMinimized(),
        focused: window.isFocused(),
        bounds: window.getBounds(),
      }),
    );
  }

  window.once('ready-to-show', showDevelopmentWindow);
  window.webContents.once('did-finish-load', () => {
    window.webContents.closeDevTools();
    showDevelopmentWindow();
  });
});

const configPath = join(profile, 'config.json');
if (!existsSync(configPath)) {
  // Never read or overwrite an existing profile, including its generated API secret.
  writeFileSync(
    configPath,
    JSON.stringify({
      options: { appVisible: true, autoUpdates: false, resumeOnStart: false },
      plugins: {
        'api-server': {
          enabled: true,
          hostname: requestedHost ?? '127.0.0.1',
          port: 26539,
          authStrategy: 'AUTH_AT_FIRST',
        },
      },
    }),
    { flag: 'wx', mode: 0o600 },
  );
}

await import('../dist/main/index.js');
