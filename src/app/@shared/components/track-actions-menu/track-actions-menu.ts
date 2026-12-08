import { Component, inject, input, output, signal } from '@angular/core';
import { MusicTrack } from '@shared/services/music-library-api';
import { PlayerService } from '@shared/services/player.service';
import { PlaylistService } from '@shared/services/playlist.service';
import { ToastService } from '@shared/services/toast-service';

interface MenuPosition {
  left: number;
  top: number;
  width: number;
}

const TRACK_MENU_WIDTH = 190;
const TRACK_MENU_HEIGHT = 128;
const PLAYLIST_MENU_WIDTH = 220;

@Component({
  selector: 'app-track-actions-menu',
  templateUrl: './track-actions-menu.html',
  styleUrl: './track-actions-menu.scss',
})
export class TrackActionsMenu {
  private readonly player = inject(PlayerService);
  private readonly playlists = inject(PlaylistService);
  private readonly toast = inject(ToastService);

  readonly track = input.required<MusicTrack>();
  readonly menuId = input.required<string>();
  readonly resumePositionSeconds = input(0);
  readonly playlistsLoading = input(false);
  readonly playlistError = input('');
  readonly menuOpenChange = output<boolean>();
  readonly actionError = output<string>();
  readonly playlistItems = this.playlists.playlists;
  readonly addingTrack = signal(false);
  readonly menu = signal<MenuPosition | null>(null);
  readonly playlistMenu = signal<MenuPosition | null>(null);

  toggleMenu(event: Event): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.menu()) {
      this.closeMenu();
      return;
    }

    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    const width = Math.min(TRACK_MENU_WIDTH, Math.max(1, window.innerWidth - 16));
    const left = Math.max(8, Math.min(rect.right - width, window.innerWidth - width - 8));
    const below = rect.bottom + TRACK_MENU_HEIGHT <= window.innerHeight - 8;
    const top = below ? rect.bottom + 4 : rect.top - TRACK_MENU_HEIGHT - 4;
    this.playlistMenu.set(null);
    this.menu.set({
      left,
      top: Math.max(8, Math.min(top, window.innerHeight - TRACK_MENU_HEIGHT - 8)),
      width,
    });
    this.menuOpenChange.emit(true);
  }

  togglePlaylistMenu(): void {
    const menu = this.menu();
    if (!menu || this.playlistMenu()) {
      this.playlistMenu.set(null);
      return;
    }

    const width = Math.min(PLAYLIST_MENU_WIDTH, Math.max(1, window.innerWidth - 16));
    const opensRight = menu.left + menu.width + 4 + width <= window.innerWidth - 8;
    const opensLeft = menu.left - width - 4 >= 8;
    const left = opensRight
      ? menu.left + menu.width + 4
      : opensLeft
        ? menu.left - width - 4
        : Math.max(8, Math.min(menu.left, window.innerWidth - width - 8));
    const availableHeight = Math.max(1, window.innerHeight - 16);
    const height = Math.min(Math.max(48, this.playlistItems().length * 38 + 12), availableHeight);
    const top = Math.max(8, Math.min(menu.top, window.innerHeight - height - 8));
    this.playlistMenu.set({ left, top, width });
  }

  closeMenu(): void {
    if (!this.menu()) return;
    this.menu.set(null);
    this.playlistMenu.set(null);
    this.menuOpenChange.emit(false);
  }

  play(): void {
    const track = this.track();
    const positionSeconds = this.resumePositionSeconds();
    this.closeMenu();
    if (positionSeconds > 0) this.player.play([track], 0, positionSeconds);
    else this.player.play([track], 0);
  }

  enqueue(): void {
    const track = this.track();
    this.closeMenu();
    this.player.enqueue([track]);
    this.toast.show(`Added ${track.title} to the queue.`, 'success');
  }

  async addToPlaylist(id: number): Promise<void> {
    const track = this.track();
    const playlist = this.playlistItems().find((item) => item.id === id);
    this.closeMenu();
    if (!playlist || this.addingTrack()) return;
    this.addingTrack.set(true);
    this.actionError.emit('');
    try {
      const current = await this.playlists.get(id);
      await this.playlists.update({ ...current, tracks: [...current.tracks, track] });
    } catch {
      this.actionError.emit('Track could not be added to the playlist.');
    } finally {
      this.addingTrack.set(false);
    }
  }
}
