import type { CapacitorConfig } from '@capacitor/cli';

const config: CapacitorConfig = {
  appId: 'com.markostruna.afterhours',
  appName: 'Afterhours',
  webDir: 'dist/music-player/browser',
  server: {
    url: 'https://tusvob.ddns.net/music-player/',
    cleartext: false,
    allowNavigation: ['tusvob.ddns.net'],
  },
};

export default config;
