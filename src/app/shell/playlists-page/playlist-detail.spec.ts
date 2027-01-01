import { TestBed } from '@angular/core/testing';
import { ActivatedRoute, convertToParamMap, provideRouter } from '@angular/router';
import { PlayerService } from '@shared/services/player.service';
import { Playlist, PlaylistService } from '@shared/services/playlist.service';
import { PlaylistDetail } from './playlist-detail';

describe('PlaylistDetail actions', () => {
  it('opens the background dialog and saves the selected background', async () => {
    const playlist = {
      id: 1,
      name: 'Mix',
      tracks: [],
      unavailableTrackCount: 0,
      backgroundId: 1,
    } as unknown as Playlist;
    const update = vi.fn(async (value: Playlist) => value);
    TestBed.configureTestingModule({
      imports: [PlaylistDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: '1' }) } },
        },
        { provide: PlaylistService, useValue: { get: async () => playlist, update } },
        { provide: PlayerService, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(PlaylistDetail);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    fixture.nativeElement.querySelector('[aria-label="More playlist actions"]').click();
    fixture.detectChanges();
    const changeBackground = Array.from(
      fixture.nativeElement.querySelectorAll('[role="menuitem"]') as NodeListOf<HTMLButtonElement>,
    ).find((button) => button.textContent?.includes('Change background'));
    expect(changeBackground).toBeDefined();
    changeBackground?.click();
    fixture.detectChanges();
    const buttons = fixture.nativeElement.querySelectorAll(
      '.playlist-background-option',
    ) as NodeListOf<HTMLButtonElement>;
    expect(buttons.length).toBe(20);
    expect(buttons[0].getAttribute('aria-pressed')).toBe('true');
    buttons[19].click();
    fixture.detectChanges();
    expect(update).not.toHaveBeenCalled();
    fixture.nativeElement
      .querySelector('.playlist-background-dialog .playlist-dialog-actions button:last-child')
      .click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(update).toHaveBeenCalledWith({ ...playlist, backgroundId: 20 });
    expect(fixture.nativeElement.querySelector('.playlist-background-dialog')).toBeNull();
    expect(
      fixture.nativeElement.querySelector('.playlist-cover img').getAttribute('src'),
    ).toContain('background-20.webp');
  });

  it('opens a rename dialog and saves the new name', async () => {
    const playlist = {
      id: 1,
      name: 'Mix',
      tracks: [],
      unavailableTrackCount: 0,
      backgroundId: 1,
    } as unknown as Playlist;
    const update = vi.fn(async (value: Playlist) => value);
    TestBed.configureTestingModule({
      imports: [PlaylistDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: '1' }) } },
        },
        { provide: PlaylistService, useValue: { get: async () => playlist, update } },
        { provide: PlayerService, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(PlaylistDetail);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    fixture.nativeElement.querySelector('[aria-label="More playlist actions"]').click();
    fixture.detectChanges();
    const rename = Array.from(
      fixture.nativeElement.querySelectorAll('[role="menuitem"]') as NodeListOf<HTMLButtonElement>,
    ).find((button) => button.textContent?.includes('Rename'));
    rename?.click();
    fixture.detectChanges();
    const input = fixture.nativeElement.querySelector('#rename-playlist') as HTMLInputElement;
    input.value = 'Road trip';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    fixture.componentInstance.name = input.value;
    await fixture.whenStable();
    fixture.detectChanges();
    fixture.nativeElement
      .querySelector('.playlist-dialog form')
      .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
    await fixture.whenStable();
    fixture.detectChanges();
    expect(update).toHaveBeenCalledWith({ ...playlist, name: 'Road trip' });
    expect(fixture.nativeElement.querySelector('.playlist-dialog')).toBeNull();
  });

  it('fills and lists an empty dynamic playlist when Play is pressed', async () => {
    const playlist = {
      id: 1,
      name: 'Mix',
      tracks: [],
      unavailableTrackCount: 0,
      backgroundId: 1,
      isDynamic: true,
    };
    const tracks = [{ id: 7, title: 'Seven', artist: 'Artist', durationSeconds: 60 }];
    const play = vi.fn();
    TestBed.configureTestingModule({
      imports: [PlaylistDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: '1' }) } },
        },
        {
          provide: PlaylistService,
          useValue: { get: async () => playlist, resolve: async () => ({ tracks }) },
        },
        { provide: PlayerService, useValue: { play, currentTrack: () => null, isPlaying: () => false } },
      ],
    });
    const fixture = TestBed.createComponent(PlaylistDetail);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.playlist-track-row')).toBeNull();
    fixture.nativeElement.querySelector('.playlist-toolbar-play').click();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(play).toHaveBeenCalledWith(tracks, 0);
    expect(fixture.nativeElement.querySelectorAll('.playlist-track-row').length).toBe(1);
  });

  it('shows fixed artwork without a background picker for built-in playlists', () => {
    TestBed.configureTestingModule({
      imports: [PlaylistDetail],
      providers: [
        provideRouter([]),
        {
          provide: ActivatedRoute,
          useValue: { snapshot: { paramMap: convertToParamMap({ id: 'album-radio' }) } },
        },
        { provide: PlaylistService, useValue: {} },
        { provide: PlayerService, useValue: {} },
      ],
    });
    const fixture = TestBed.createComponent(PlaylistDetail);
    fixture.detectChanges();
    expect(
      fixture.nativeElement.querySelector('.playlist-cover img').getAttribute('src'),
    ).toContain('album-radio.webp');
    expect(fixture.nativeElement.querySelector('.playlist-toolbar-icon')).toBeNull();
  });
});
