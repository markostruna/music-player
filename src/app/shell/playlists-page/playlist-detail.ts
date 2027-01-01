import { Component, inject, OnInit, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import {
  BUILT_IN_PLAYLISTS,
  BuiltInPlaylistId,
  PLAYLIST_BACKGROUNDS,
  playlistBackgroundUrl,
  Playlist,
  PlaylistService,
} from '@shared/services/playlist.service';
import { PlayerService } from '@shared/services/player.service';
import { formatTime } from '@shared/utils/format-time';
import { MusicTrack } from '@shared/services/music-library-api';

const MENU_WIDTH = 190;
const MENU_HEIGHT = 230;

@Component({
  selector: 'app-playlist-detail',
  imports: [FormsModule],
  templateUrl: './playlist-detail.html',
})
export class PlaylistDetail implements OnInit {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly service = inject(PlaylistService);
  private readonly player = inject(PlayerService);
  readonly playlist = signal<Playlist | null>(null);
  readonly builtIn = BUILT_IN_PLAYLISTS.find(
    (item) => item.id === this.route.snapshot.paramMap.get('id'),
  );
  readonly backgrounds = PLAYLIST_BACKGROUNDS;
  readonly playlistBackgroundUrl = playlistBackgroundUrl;
  readonly error = signal('');
  readonly busy = signal(false);
  readonly menuOpen = signal(false);
  readonly menuPosition = signal<{ left: number; top: number } | null>(null);
  readonly dialog = signal<'rename' | 'background' | null>(null);
  readonly selectedBackgroundId = signal<number | null>(null);
  readonly currentTrack = this.player.currentTrack;
  readonly isPlaying = this.player.isPlaying;
  readonly formatTime = formatTime;
  name = '';

  ngOnInit(): void {
    if (this.builtIn) return;
    const raw = this.route.snapshot.paramMap.get('id') ?? '';
    if (!/^[1-9]\d*$/.test(raw)) {
      this.error.set('Playlist not found.');
      return;
    }
    void this.service
      .get(Number(raw))
      .then((playlist) => {
        this.playlist.set(playlist);
        this.name = playlist.name;
      })
      .catch(() => this.error.set('Playlist could not be loaded.'));
  }

  async playBuiltIn(id: BuiltInPlaylistId): Promise<void> {
    this.busy.set(true);
    this.error.set('');
    try {
      await this.player.playBuiltIn(id);
    } catch {
      this.error.set(
        'Random playback could not be started. Check the music library and server connection.',
      );
    } finally {
      this.busy.set(false);
    }
  }

  async play(): Promise<void> {
    const playlist = this.playlist();
    if (!playlist || this.busy()) return;
    if (!playlist.isDynamic) {
      if (playlist.tracks.length) this.player.play(playlist.tracks, 0);
      return;
    }
    this.busy.set(true);
    this.error.set('');
    try {
      const { tracks } = await this.service.resolve(playlist.id);
      this.playlist.set({ ...playlist, tracks, unavailableTrackCount: 0 });
      if (tracks.length) this.player.play(tracks, 0);
      else this.error.set('No songs match this playlist.');
    } catch {
      this.error.set('Playlist could not be played.');
    } finally {
      this.busy.set(false);
    }
  }

  playTrack(track: MusicTrack): void {
    const tracks = this.playlist()?.tracks ?? [];
    const index = tracks.findIndex((item) => item.id === track.id);
    if (index >= 0) this.player.play(tracks, index);
  }

  enqueue(): void {
    const tracks = this.playlist()?.tracks ?? [];
    if (tracks.length) this.player.enqueue(tracks);
  }

  toggleMenu(event: Event): void {
    event.stopPropagation();
    if (this.menuOpen()) {
      this.closeMenu();
      return;
    }

    const rect = (event.currentTarget as HTMLElement).getBoundingClientRect();
    this.menuPosition.set({
      left: Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH - 8)),
      top:
        rect.bottom + MENU_HEIGHT > window.innerHeight
          ? Math.max(8, rect.top - MENU_HEIGHT)
          : rect.bottom + 4,
    });
    this.menuOpen.set(true);
  }

  closeMenu(): void {
    this.menuOpen.set(false);
    this.menuPosition.set(null);
  }

  openRenameDialog(): void {
    this.name = this.playlist()?.name ?? '';
    this.closeMenu();
    this.dialog.set('rename');
  }

  openBackgroundDialog(backgroundId: number): void {
    this.selectedBackgroundId.set(backgroundId);
    this.closeMenu();
    this.dialog.set('background');
  }

  selectBackground(backgroundId: number): void {
    this.selectedBackgroundId.set(backgroundId);
  }

  closeDialog(): void {
    this.dialog.set(null);
    this.selectedBackgroundId.set(null);
  }

  async rename(): Promise<void> {
    if (await this.save()) this.closeDialog();
  }

  async save(tracks = this.playlist()?.tracks ?? []): Promise<boolean> {
    const playlist = this.playlist();
    if (!playlist || !this.name.trim() || this.busy()) return false;
    this.busy.set(true);
    this.error.set('');
    try {
      this.playlist.set(await this.service.update({ ...playlist, name: this.name.trim(), tracks }));
      return true;
    } catch {
      this.error.set('Playlist could not be saved.');
      return false;
    } finally {
      this.busy.set(false);
    }
  }

  async saveBackground(): Promise<void> {
    const playlist = this.playlist();
    const backgroundId = this.selectedBackgroundId();
    if (!playlist || backgroundId === null || this.busy() || playlist.backgroundId === backgroundId)
      return;
    this.busy.set(true);
    this.error.set('');
    try {
      this.playlist.set(await this.service.update({ ...playlist, backgroundId }));
      this.closeDialog();
    } catch {
      this.error.set('Playlist background could not be saved.');
    } finally {
      this.busy.set(false);
    }
  }

  move(index: number, offset: number): void {
    const tracks = [...(this.playlist()?.tracks ?? [])];
    const target = index + offset;
    if (target < 0 || target >= tracks.length) return;
    [tracks[index], tracks[target]] = [tracks[target], tracks[index]];
    void this.save(tracks);
  }

  remove(index: number): void {
    void this.save((this.playlist()?.tracks ?? []).filter((_, i) => i !== index));
  }

  async delete(): Promise<void> {
    const playlist = this.playlist();
    if (!playlist || this.busy() || !confirm(`Delete "${playlist.name}"?`)) return;
    this.busy.set(true);
    try {
      await this.service.delete(playlist.id);
      await this.router.navigate(['/playlists']);
    } catch {
      this.error.set('Playlist could not be deleted.');
      this.busy.set(false);
    }
  }
}
