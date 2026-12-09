import { Routes } from '@angular/router';
import { requireAuth } from '@shared/guards/auth.guard';
import { requireAdmin } from '@shared/guards/admin.guard';
import { adminRoutes } from '../admin/admin.routes';
import { libraryRoutes } from '../library/library.routes';
import { nowPlayingRoutes } from '../now-playing/now-playing.routes';

export const shellRoutes: Routes = [
  {
    path: '',
    loadComponent: () => import('./music-shell/music-shell').then((module) => module.MusicShell),
    canActivateChild: [requireAuth],
    children: [
      {
        path: 'home',
        loadComponent: () => import('../home/home-page').then((module) => module.HomePage),
      },
      {
        path: 'search',
        loadComponent: () => import('../search/search-page').then((module) => module.SearchPage),
      },
      ...libraryRoutes,
      ...nowPlayingRoutes,
      ...adminRoutes,
      {
        path: 'settings/providers',
        canActivate: [requireAdmin],
        loadComponent: () =>
          import('./provider-settings-page/provider-settings-page').then(
            (module) => module.ProviderSettingsPage,
          ),
      },
      {
        path: 'playlists/:id',
        loadComponent: () =>
          import('./playlists-page/playlist-detail').then((module) => module.PlaylistDetail),
      },
      {
        path: 'playlists',
        loadComponent: () =>
          import('./playlists-page/playlists-page').then((module) => module.PlaylistsPage),
      },
      {
        path: 'settings',
        loadComponent: () =>
          import('./settings-page/settings-page').then((module) => module.SettingsPage),
      },
    ],
  },
];
