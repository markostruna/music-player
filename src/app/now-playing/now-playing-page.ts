import { DOCUMENT } from '@angular/common';
import {
  Component,
  ElementRef,
  HostListener,
  afterRenderEffect,
  computed,
  effect,
  inject,
  signal,
  viewChild,
} from '@angular/core';
import { RouterLink } from '@angular/router';
import { formatTime } from '@shared/utils/format-time';
import { PlayerService } from '@shared/services/player.service';
import { MusicLibraryApi } from '@shared/services/music-library-api';
import { PlaybackDevice } from '@shared/services/playback-sync-api';

@Component({
  selector: 'app-now-playing-page',
  imports: [RouterLink],
  templateUrl: './now-playing-page.html',
})
export class NowPlayingPage {
  protected readonly player = inject(PlayerService);
  private readonly document = inject(DOCUMENT);
  private readonly libraryApi = inject(MusicLibraryApi);
  protected readonly track = this.player.currentTrack;
  protected readonly isFullscreen = signal(false);
  protected readonly formatTime = formatTime;
  protected readonly artistImageUrl = signal('');
  protected readonly artistImageError = signal('');
  protected readonly queueHeadingStuck = signal(false);
  private readonly contentScroll = viewChild<ElementRef<HTMLElement>>('contentScroll');
  private readonly queueHeading = viewChild<ElementRef<HTMLElement>>('queueHeading');
  private readonly queueList = viewChild<ElementRef<HTMLOListElement>>('queueList');
  private artistImageRequestId = 0;
  protected readonly artistName = computed(() => {
    const track = this.track();
    return track?.albumArtist.trim() || track?.artist.trim() || '';
  });
  protected readonly year = computed(() =>
    (this.track()?.year ?? 0) > 0 ? this.track()!.year : null,
  );

  constructor() {
    effect((onCleanup) => {
      const fullscreen = this.isFullscreen();
      const documentElement = this.document.documentElement;
      const body = this.document.body;
      documentElement.style.overflow = fullscreen ? 'hidden' : '';
      body.style.overflow = fullscreen ? 'hidden' : '';
      onCleanup(() => {
        documentElement.style.overflow = '';
        body.style.overflow = '';
      });
    });

    afterRenderEffect(() => {
      const currentIndex = this.player.currentIndex();
      this.player.queue();
      this.updateQueueHeadingStuck();
      const list = this.queueList()?.nativeElement;
      if (currentIndex < 0 || !list) return;
      list
        .querySelector<HTMLElement>('[aria-current="true"]')
        ?.scrollIntoView({ block: 'nearest' });
    });

    effect(() => {
      const requestId = ++this.artistImageRequestId;
      const artistName = this.artistName();
      this.artistImageUrl.set('');
      this.artistImageError.set('');
      if (!artistName) return;

      void this.libraryApi
        .getArtistMetadata(artistName)
        .then((metadata) => {
          if (requestId === this.artistImageRequestId) {
            this.artistImageUrl.set(metadata.imageUrl ?? '');
          }
        })
        .catch(() => {
          if (requestId === this.artistImageRequestId) {
            this.artistImageError.set('Artist picture could not be loaded; showing album artwork.');
          }
        });
    });
  }

  @HostListener('window:scroll')
  protected updateQueueHeadingStuck(): void {
    const heading = this.queueHeading()?.nativeElement;
    const container = this.contentScroll()?.nativeElement;
    if (!heading || !container) return;

    const containerScrolls = container.scrollHeight > container.clientHeight + 1;
    const stickyTop = containerScrolls ? container.getBoundingClientRect().top : 0;
    this.queueHeadingStuck.set(heading.getBoundingClientRect().top <= stickyTop + 1);
  }

  protected changePlaybackMode(value: string): void {
    if (value === 'normal' || value === 'shuffle' || value === 'smart')
      this.player.setPlaybackMode(value);
  }

  protected selectPlaybackDevice(device: PlaybackDevice): void {
    if (this.player.isCurrentDeviceId(device.id)) this.player.playOnThisDevice();
    else this.player.transferTo(device.id);
  }

  protected seekFullscreen(event: Event): void {
    this.player.seek(Number((event.target as HTMLInputElement).value));
  }

  protected openFullscreen(): void {
    if (this.isFullscreen()) return;

    window.history.pushState(
      { ...(window.history.state ?? {}), nowPlayingFullscreen: true },
      '',
      window.location.href,
    );
    this.isFullscreen.set(true);
  }

  protected closeFullscreen(): void {
    if (!this.isFullscreen()) return;

    window.history.replaceState(
      { ...(window.history.state ?? {}), nowPlayingFullscreen: false },
      '',
      window.location.href,
    );
    this.isFullscreen.set(false);
  }

  @HostListener('window:popstate')
  protected closeFullscreenOnBack(): void {
    if (this.isFullscreen()) this.isFullscreen.set(false);
  }

  @HostListener('window:keydown.escape')
  protected closeFullscreenOnEscape(): void {
    this.closeFullscreen();
  }
}
