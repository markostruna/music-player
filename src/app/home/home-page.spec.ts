import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { LibraryOperationTracker } from '@shared/services/library-operation-tracker';
import { LibraryStore } from '@shared/services/library-store';
import { AlbumSummary, LibraryOperationStatus, MusicLibraryApi } from '@shared/services/music-library-api';
import { PlayerService } from '@shared/services/player.service';
import { PlaybackSyncApi } from '@shared/services/playback-sync-api';
import { PlaylistService } from '@shared/services/playlist.service';
import { HomePage } from './home-page';

describe('HomePage recently added albums', () => {
  it('shows playlists and a collapsible preview of genres', async () => {
    const homeTrack = { id: 21, title: 'Home song', artist: 'Artist', album: 'Album', coverUrl: '' };
    const playlists = signal(Array.from({ length: 10 }, (_, index) => ({
      id: index + 1, name: `List ${index + 1}`, tracks: [], unavailableTrackCount: 0, backgroundId: index === 0 ? 20 : 1,
    })));
    TestBed.configureTestingModule({
      imports: [HomePage],
      providers: [
        provideRouter([]),
        { provide: LibraryStore, useValue: { collectionView: signal('albums') } },
        { provide: PlayerService, useValue: { currentTrack: signal(null), isPlaying: signal(false), play: vi.fn(), enqueue: vi.fn() } },
        { provide: PlaylistService, useValue: { playlists, load: async () => {} } },
        { provide: PlaybackSyncApi, useValue: { statistics: async () => ({ recentlyPlayed: [], continueListening: [] }) } },
        { provide: LibraryOperationTracker, useValue: { operation: signal(null) } },
        { provide: MusicLibraryApi, useValue: {
          listGenreSources: async () => [
            { name: 'Rock', fromTags: true, fromAnalysis: true },
            { name: 'Jazz', fromTags: true, fromAnalysis: false },
            { name: 'Pop', fromTags: false, fromAnalysis: true },
            { name: 'Blues', fromTags: true, fromAnalysis: false },
            { name: 'Country', fromTags: false, fromAnalysis: true },
          ],
          listRecentAlbums: async () => [], listAlbumPage: async () => ({ items: [] }),
          listArtistPage: async () => ({ items: [] }), listTrackPage: async () => ({ items: [homeTrack] }),
        } },
      ],
    });
    const fixture = TestBed.createComponent(HomePage);
    fixture.detectChanges();
    await fixture.whenStable();
    await fixture.componentInstance.loadHomeCollections();
    fixture.detectChanges();
    const section = fixture.nativeElement.querySelector('[aria-labelledby="home-playlists-heading"]') as HTMLElement;
    expect(section.querySelectorAll('.home-playlist')).toHaveLength(12);
    expect(section.textContent).toContain('Album radio');
    expect(section.textContent).toContain('Track radio');
    expect(section.textContent).toContain('List 8');
    expect(section.textContent).not.toContain('List 9');
    const artwork = section.querySelectorAll('.home-playlist img');
    expect(artwork[0].getAttribute('src')).toContain('random-albums.webp');
    expect(artwork[4].getAttribute('src')).toContain('background-20.webp');
    const genres = fixture.nativeElement.querySelector('[aria-labelledby="home-genres-heading"]') as HTMLElement;
    expect(genres.querySelectorAll('.home-genres a')).toHaveLength(3);
    expect(genres.textContent).toContain('Rock');
    expect(genres.querySelector('.genre-source--both')?.textContent).toContain('ID3 / tags + analyzed');
    expect(genres.querySelector('.genre-source--tags')?.textContent).toContain('ID3 / tags');
    expect(genres.querySelector('.genre-source--analysis')?.textContent).toContain('Analyzed');
    expect(genres.querySelector('.genre-source--both')?.getAttribute('href')).toContain('genre=Rock');
    const expandGenres = genres.querySelector('.home-genres-more') as HTMLButtonElement;
    expect(expandGenres.textContent?.trim()).toBe('+2 more');
    expect(expandGenres.getAttribute('aria-expanded')).toBe('false');
    expandGenres.click();
    fixture.detectChanges();
    expect(genres.querySelectorAll('.home-genres a')).toHaveLength(5);
    expect(expandGenres.textContent?.trim()).toBe('Show less');
    expect(expandGenres.getAttribute('aria-expanded')).toBe('true');
    expandGenres.click();
    fixture.detectChanges();
    expect(genres.querySelectorAll('.home-genres a')).toHaveLength(3);

    const homeTracks = fixture.nativeElement.querySelector('[aria-labelledby="home-tracks-heading"]') as HTMLElement;
    (homeTracks.querySelector('.track-menu-toggle') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(homeTracks.querySelector('.track-action-menu')?.textContent).toContain('Enqueue');
    (homeTracks.querySelector('.track-submenu-trigger') as HTMLButtonElement).click();
    fixture.detectChanges();
    expect(homeTracks.querySelectorAll('.track-playlist-menu button')).toHaveLength(10);
    expect(homeTracks.querySelector('.track-playlist-menu')?.textContent).toContain('List 10');
  });

  it('renders the seven returned albums and refreshes after a library operation', async () => {
    const albums: AlbumSummary[] = Array.from({ length: 7 }, (_, index) => ({
      album: `Album ${index}`,
      artist: 'Artist',
      releaseYear: null,
      trackCount: 1,
      durationSeconds: 100,
      coverTrackId: index + 1,
      coverUrl: '',
      fileExtensions: ['flac'],
      importedAt: '2026-01-01T00:00:00Z',
    }));
    const operation = signal<LibraryOperationStatus | null>(null);
    let recentCalls = 0;
    TestBed.configureTestingModule({
      imports: [HomePage],
      providers: [
        provideRouter([]),
        { provide: LibraryStore, useValue: { collectionView: signal('albums') } },
        { provide: PlayerService, useValue: { currentTrack: signal(null), isPlaying: signal(false), play: vi.fn(), enqueue: vi.fn() } },
        { provide: PlaylistService, useValue: { playlists: signal([]), load: async () => {} } },
        { provide: PlaybackSyncApi, useValue: { statistics: async () => ({ recentlyPlayed: [], continueListening: [] }) } },
        { provide: LibraryOperationTracker, useValue: { operation } },
        {
          provide: MusicLibraryApi,
          useValue: {
            listGenreSources: async () => [],
            listRecentAlbums: async () => { recentCalls++; return albums; },
            listAlbumPage: async () => ({ items: [] }),
            listArtistPage: async () => ({ items: [] }),
            listTrackPage: async () => ({ items: [] }),
            mapTracks: (tracks: unknown[]) => tracks,
          },
        },
      ],
    });
    const fixture = TestBed.createComponent(HomePage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();

    const section = fixture.nativeElement.querySelector('[aria-labelledby="home-recent-heading"]') as HTMLElement;
    expect(section.querySelectorAll('app-album-tile').length).toBe(7);
    expect(section.textContent).toContain('Added recently');
    expect(section.textContent).toContain('Album 0');

    operation.set({
      id: '1', sourceRootId: 1, rootName: 'Music', operationType: 'scan',
      state: 'completed', message: '', completedUnits: 1, totalUnits: 1,
      startedAt: '', finishedAt: '',
    });
    fixture.detectChanges();
    await fixture.whenStable();
    expect(recentCalls).toBe(2);
  });

  it('shows play counts and resumes a partial track at its saved position', async () => {
    const track = {
      id: 1, title: 'Song', artist: 'Artist', album: 'Album', durationSeconds: 100, coverUrl: '',
    };
    const item = { track, positionSeconds: 25, playCount: 2, lastPlayedAt: '' };
    const completed = { ...item, positionSeconds: 99 };
    const play = vi.fn();
    TestBed.configureTestingModule({
      imports: [HomePage],
      providers: [
        provideRouter([]),
        { provide: LibraryStore, useValue: { collectionView: signal('albums') } },
        { provide: PlayerService, useValue: { currentTrack: signal(null), isPlaying: signal(false), play, enqueue: vi.fn() } },
        { provide: PlaylistService, useValue: { playlists: signal([]), load: async () => {} } },
        { provide: LibraryOperationTracker, useValue: { operation: signal(null) } },
        { provide: PlaybackSyncApi, useValue: { statistics: async () => ({ recentlyPlayed: [completed], continueListening: [item] }) } },
        { provide: MusicLibraryApi, useValue: {
          listGenreSources: async () => [],
          listRecentAlbums: async () => [],
          listAlbumPage: async () => ({ items: [] }),
          listArtistPage: async () => ({ items: [] }),
          listTrackPage: async () => ({ items: [] }),
          mapTracks: (tracks: unknown[]) => tracks,
        } },
      ],
    });
    const fixture = TestBed.createComponent(HomePage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const section = fixture.nativeElement.querySelector('[aria-labelledby="home-continue-heading"]') as HTMLElement;
    expect(section.textContent).toContain('2 plays');
    expect(section.querySelector('[role="progressbar"]')?.getAttribute('aria-valuenow')).toBe('25');
    const recent = fixture.nativeElement.querySelector('[aria-labelledby="home-played-heading"]') as HTMLElement;
    expect(recent.querySelector('[role="progressbar"]')).toBeNull();
    section.querySelector('button')!.click();
    expect(play).toHaveBeenCalledWith([track], 0, 25);
  });
});
