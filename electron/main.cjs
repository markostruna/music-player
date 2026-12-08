const { app, BrowserWindow, ipcMain, nativeImage, Notification, shell } = require('electron');
const fs = require('node:fs/promises');
const path = require('node:path');

const appUrl = new URL(
  process.env.AFTERHOURS_APP_URL || 'https://tusvob.ddns.net/music-player/',
);
const allowedOrigin = 'https://tusvob.ddns.net';

if (appUrl.protocol !== 'https:' || appUrl.origin !== allowedOrigin) {
  throw new Error('Afterhours desktop apps may only load the configured HTTPS server.');
}

if (process.platform === 'win32') {
  app.setAppUserModelId('com.markostruna.afterhours');
}

ipcMain.handle('afterhours:track-started', async (event, track) => {
  if (process.platform !== 'win32') return;
  if (new URL(event.senderFrame.url).origin !== allowedOrigin) {
    throw new Error('Track notifications are only accepted from the Afterhours app.');
  }
  if (
    !track ||
    !Number.isSafeInteger(track.id) ||
    track.id <= 0 ||
    typeof track.title !== 'string' ||
    typeof track.artist !== 'string' ||
    typeof track.album !== 'string'
  ) {
    throw new Error('Invalid track notification data.');
  }

  const artworkDirectory = path.join(app.getPath('userData'), 'notification-artwork');
  let icon = path.join(__dirname, '..', 'public', 'icons', 'afterhours.png');
  if (track.image instanceof Uint8Array && track.image.byteLength > 0) {
    if (track.image.byteLength > 4 * 1024 * 1024) {
      throw new Error('Track notification artwork exceeds the allowed size.');
    }
    const image = nativeImage.createFromBuffer(Buffer.from(track.image));
    const { width, height } = image.getSize();
    if (!image.isEmpty() && width <= 2048 && height <= 2048) {
      await fs.mkdir(artworkDirectory, { recursive: true });
      icon = path.join(artworkDirectory, `track-${track.id}.png`);
      await fs.writeFile(icon, image.toPNG());
    }
  }

  const details = [
    track.artist,
    track.album,
    Number.isInteger(track.year) && track.year > 0 ? String(track.year) : null,
  ].filter(Boolean);
  new Notification({
    id: 'afterhours-now-playing',
    groupId: 'afterhours-playback',
    groupTitle: 'Afterhours',
    title: track.title.slice(0, 256),
    body: details.join(' • ').slice(0, 1024),
    icon,
    silent: true,
  }).show();
});

function openExternalUrl(url) {
  if (new URL(url).protocol === 'https:') void shell.openExternal(url);
}

function createWindow() {
  const window = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 720,
    minHeight: 560,
    title: 'Afterhours',
    icon: path.join(__dirname, '..', 'public', 'icons', 'afterhours.png'),
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      preload: path.join(__dirname, 'preload.cjs'),
    },
  });

  window.webContents.setWindowOpenHandler(({ url }) => {
    openExternalUrl(url);
    return { action: 'deny' };
  });

  window.webContents.on('will-navigate', (event, url) => {
    if (new URL(url).origin !== allowedOrigin) {
      event.preventDefault();
      openExternalUrl(url);
    }
  });

  void window.loadURL(appUrl.href);
}

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
