const { app, BrowserWindow, shell } = require('electron');
const path = require('node:path');

const appUrl = new URL(
  process.env.AFTERHOURS_APP_URL || 'https://tusvob.ddns.net/music-player/',
);
const allowedOrigin = 'https://tusvob.ddns.net';

if (appUrl.protocol !== 'https:' || appUrl.origin !== allowedOrigin) {
  throw new Error('Afterhours desktop apps may only load the configured HTTPS server.');
}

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
