import { Component, effect, inject, input, signal } from '@angular/core';
import { MusicTrack } from '@shared/services/music-library-api';
import { PlaylistService } from '@shared/services/playlist.service';
import { TrackTile } from '../track-tile/track-tile';

@Component({
  selector: 'app-track-grid',
  imports: [TrackTile],
  templateUrl: './track-grid.html',
  styleUrl: './track-grid.scss',
})
export class TrackGrid {
  private readonly playlists = inject(PlaylistService);
  private loaded = false;

  readonly tracks = input.required<readonly MusicTrack[]>();
  readonly active = input(true);
  readonly playlistError = signal('');
  readonly playlistsLoading = signal(false);

  constructor() {
    effect(() => {
      if (this.active() && !this.loaded) {
        this.loaded = true;
        this.playlistsLoading.set(true);
        void this.playlists.load()
          .catch(() => this.playlistError.set('Playlists could not be loaded.'))
          .finally(() => this.playlistsLoading.set(false));
      }
    });
  }

}
