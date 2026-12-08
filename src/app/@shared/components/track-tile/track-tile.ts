import { Component, computed, inject, input, output, signal } from '@angular/core';
import { MusicTrack } from '@shared/services/music-library-api';
import { PlayerService } from '@shared/services/player.service';
import { TrackActionsMenu } from '../track-actions-menu/track-actions-menu';

@Component({
  selector: 'app-track-tile',
  imports: [TrackActionsMenu],
  templateUrl: './track-tile.html',
  styleUrl: './track-tile.scss',
})
export class TrackTile {
  private readonly player = inject(PlayerService);

  readonly track = input.required<MusicTrack>();
  readonly menuId = input.required<string>();
  readonly subtitle = input<string | null>(null);
  readonly resumePositionSeconds = input(0);
  readonly progressPositionSeconds = input<number | null>(null);
  readonly playlistsLoading = input(false);
  readonly playlistError = input('');
  readonly actionError = output<string>();
  readonly currentTrack = this.player.currentTrack;
  readonly isPlaying = this.player.isPlaying;
  readonly menuOpen = signal(false);
  readonly progressPercent = computed(() => {
    const position = this.progressPositionSeconds();
    if (position === null) return null;
    const duration = this.track().durationSeconds;
    return position > 0 && duration > position
      ? Math.max(0, Math.min(100, (position / duration) * 100))
      : null;
  });

  play(): void {
    const position = this.resumePositionSeconds();
    if (position > 0) this.player.play([this.track()], 0, position);
    else this.player.play([this.track()], 0);
  }
}
