import { DOCUMENT } from '@angular/common';
import { Component, effect, inject } from '@angular/core';
import { Router, RouterLink } from '@angular/router';
import { formatTime } from '@shared/utils/format-time';
import { PlayerService } from '@shared/services/player.service';

@Component({
  selector: 'app-player-bar',
  imports: [RouterLink],
  templateUrl: './player-bar.html',
})
export class PlayerBar {
  protected readonly player = inject(PlayerService);
  protected readonly formatTime = formatTime;
  private readonly document = inject(DOCUMENT);
  private readonly router = inject(Router);

  constructor() {
    effect(() => {
      const hasTrack = this.player.currentTrack() !== null;
      this.document.body.classList.toggle('has-player', hasTrack);
    });
  }

  protected seek(event: Event): void {
    this.player.seek(Number((event.target as HTMLInputElement).value));
  }

  protected setVolume(event: Event): void {
    this.player.setVolume(Number((event.target as HTMLInputElement).value));
  }

  protected openNowPlaying(event: MouseEvent): void {
    const target = event.target;
    if (target instanceof Element && target.closest('a, button, input, label')) {
      return;
    }

    void this.router.navigateByUrl('/now-playing');
  }
}
