import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { PlayerService } from '@shared/services/player.service';
import { PlaylistService } from '@shared/services/playlist.service';
import { ToastService } from '@shared/services/toast-service';
import { TrackGrid } from './track-grid';

describe('TrackGrid actions', () => {
  it('plays, enqueues, and adds a track to a selected playlist from the menu', async () => {
    const track = { id: 1, title: 'Song', artist: 'Artist', album: 'Album', coverUrl: '' };
    const playlists = [
      { id: 11, name: 'Road Trip', tracks: [], unavailableTrackCount: 0, backgroundId: 1 },
      { id: 12, name: 'Favorites', tracks: [], unavailableTrackCount: 0, backgroundId: 2 },
    ];
    const player = {
      currentTrack: signal(track),
      isPlaying: signal(true),
      play: vi.fn(),
      enqueue: vi.fn(),
    };
    const playlistService = {
      playlists: signal(playlists),
      load: vi.fn().mockResolvedValue(undefined),
      get: vi.fn().mockResolvedValue(playlists[0]),
      update: vi.fn().mockResolvedValue(playlists[0]),
    };
    const toast = { show: vi.fn() };
    TestBed.configureTestingModule({
      imports: [TrackGrid],
      providers: [
        { provide: PlayerService, useValue: player },
        { provide: PlaylistService, useValue: playlistService },
        { provide: ToastService, useValue: toast },
      ],
    });

    const fixture = TestBed.createComponent(TrackGrid);
    fixture.componentRef.setInput('tracks', [track]);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const openMenu = (): void => {
      (fixture.nativeElement.querySelector('.track-menu-toggle') as HTMLButtonElement).click();
      fixture.detectChanges();
    };
    openMenu();
    let menu = fixture.nativeElement.querySelector('.track-action-menu[role="menu"]') as HTMLElement;
    expect(Array.from(menu.querySelectorAll('button')).map((button) => button.textContent?.trim())).toEqual([
      'Play',
      'Enqueue',
      'Add to playlist',
    ]);

    (menu.querySelector('[role="menuitem"]:nth-child(1)') as HTMLButtonElement).click();
    expect(player.play).toHaveBeenCalledWith([track], 0);

    openMenu();
    menu = fixture.nativeElement.querySelector('.track-action-menu[role="menu"]') as HTMLElement;
    (menu.querySelector('[role="menuitem"]:nth-child(2)') as HTMLButtonElement).click();
    expect(player.enqueue).toHaveBeenCalledWith([track]);
    expect(toast.show).toHaveBeenCalledWith('Added Song to the queue.', 'success');

    openMenu();
    menu = fixture.nativeElement.querySelector('.track-action-menu[role="menu"]') as HTMLElement;
    (menu.querySelector('.track-submenu-trigger') as HTMLButtonElement).click();
    await fixture.whenStable();
    fixture.detectChanges();
    const playlistMenu = fixture.nativeElement.querySelector('.track-playlist-menu') as HTMLElement;
    expect(Array.from(playlistMenu.querySelectorAll('button')).map((button) => button.textContent?.trim())).toEqual([
      'Road Trip',
      'Favorites',
    ]);

    (playlistMenu.querySelector('button') as HTMLButtonElement).click();
    await fixture.whenStable();
    expect(playlistService.get).toHaveBeenCalledWith(11);
    expect(playlistService.update).toHaveBeenCalledWith({ ...playlists[0], tracks: [track] });
  });
});
