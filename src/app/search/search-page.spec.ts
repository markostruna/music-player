import { NO_ERRORS_SCHEMA } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, convertToParamMap, provideRouter, Router } from '@angular/router';
import { BehaviorSubject } from 'rxjs';
import { MusicLibraryApi } from '@shared/services/music-library-api';
import { SearchPage } from './search-page';

describe('SearchPage', () => {
  function configure(params: Record<string, string> = {}) {
    const queryParams = new BehaviorSubject(convertToParamMap(params));
    const api = {
      browseListeningTracks: vi.fn().mockResolvedValue({ items: [], totalCount: 0, page: 1 }),
      listAlbumPage: vi.fn().mockResolvedValue({ items: [], totalCount: 0, page: 1 }),
      listArtistPage: vi.fn().mockResolvedValue({ items: [], totalCount: 0, page: 1 }),
      listGenreSources: vi.fn().mockResolvedValue([
        { name: 'Rock', fromTags: true, fromAnalysis: true },
      ]),
    };
    TestBed.configureTestingModule({
      imports: [SearchPage],
      providers: [
        provideRouter([]),
        { provide: ActivatedRoute, useValue: { queryParamMap: queryParams } },
        { provide: MusicLibraryApi, useValue: api },
      ],
    }).overrideComponent(SearchPage, {
      set: { imports: [FormsModule], schemas: [NO_ERRORS_SCHEMA] },
    });
    return { api, queryParams };
  }

  it('restores legacy listening and genre links as filtered track results', async () => {
    const { api } = configure({ query: 'song', genre: 'rOcK', status: 'progress' });
    const fixture = TestBed.createComponent(SearchPage);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('app-track-grid')).not.toBeNull();
      expect(fixture.nativeElement.querySelector('select[name="genre"]').value).toBe('Rock');
    });

    expect(api.browseListeningTracks).toHaveBeenCalledWith('song', 'rOcK', 'progress', 1, 50);
    expect(api.listAlbumPage).not.toHaveBeenCalled();
    expect(api.listArtistPage).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('select[name="status"]').value).toBe('progress');
    expect(fixture.nativeElement.querySelector('select[name="type"]').value).toBe('tracks');
    expect(fixture.nativeElement.querySelector('app-track-grid')).not.toBeNull();
    expect(fixture.nativeElement.querySelector('app-album-tile')).toBeNull();
  });

  it.each(['recent', 'progress', 'unplayed'])('honors a legacy %s status link', async (status) => {
    const { api } = configure({ status });
    const fixture = TestBed.createComponent(SearchPage);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(api.browseListeningTracks).toHaveBeenCalledWith('', '', status, 1, 50);
    expect(api.listAlbumPage).not.toHaveBeenCalled();
    expect(api.listArtistPage).not.toHaveBeenCalled();
  });

  it('preserves filters on submission and explicitly keeps an all-types selection', async () => {
    configure({ query: 'jazz', type: 'all', genre: 'Rock', status: 'unplayed' });
    const fixture = TestBed.createComponent(SearchPage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit'));
    expect(navigate).toHaveBeenCalledWith([], expect.objectContaining({
      queryParams: { query: 'jazz', type: 'all', genre: 'Rock', status: 'unplayed' },
    }));
  });

  it('submits updated track filters', async () => {
    configure({ type: 'tracks' });
    const fixture = TestBed.createComponent(SearchPage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    await fixture.whenStable();
    const genre = fixture.nativeElement.querySelector('select[name="genre"]') as HTMLSelectElement;
    const status = fixture.nativeElement.querySelector('select[name="status"]') as HTMLSelectElement;
    genre.value = 'Rock';
    genre.dispatchEvent(new Event('change'));
    status.value = 'recent';
    status.dispatchEvent(new Event('change'));
    const navigate = vi.spyOn(TestBed.inject(Router), 'navigate').mockResolvedValue(true);
    fixture.nativeElement.querySelector('form').dispatchEvent(new Event('submit'));
    expect(navigate).toHaveBeenCalledWith([], expect.objectContaining({
      queryParams: { query: null, type: 'tracks', genre: 'Rock', status: 'recent' },
    }));
  });

  it('paginates filtered tracks without refetching other result types', async () => {
    const { api } = configure({ type: 'all', status: 'progress' });
    api.browseListeningTracks
      .mockResolvedValueOnce({ items: [], totalCount: 75, page: 1 })
      .mockResolvedValueOnce({ items: [], totalCount: 75, page: 2 });
    const fixture = TestBed.createComponent(SearchPage);
    fixture.detectChanges();
    await fixture.whenStable();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.querySelector('.search-pagination')).not.toBeNull();
    });
    const next = fixture.nativeElement.querySelector('.search-pagination button:last-child') as HTMLButtonElement;
    expect(next.disabled).toBe(false);
    next.click();
    await vi.waitFor(() => {
      fixture.detectChanges();
      expect(fixture.nativeElement.textContent).toContain('Page 2');
    });
    expect(api.browseListeningTracks).toHaveBeenLastCalledWith('', '', 'progress', 2, 50);
    expect(api.listAlbumPage).toHaveBeenCalledTimes(1);
    expect(api.listArtistPage).toHaveBeenCalledTimes(1);
    expect(fixture.nativeElement.textContent).toContain('Page 2');
  });

  it('keeps album-only searches and reports genre loading failures', async () => {
    const { api } = configure({ query: 'ambient', type: 'albums', genre: 'Rare genre' });
    api.listGenreSources.mockRejectedValue(new Error('Offline'));
    const fixture = TestBed.createComponent(SearchPage);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    expect(api.listAlbumPage).toHaveBeenCalledWith('ambient', 1, 50);
    expect(api.browseListeningTracks).not.toHaveBeenCalled();
    expect(fixture.nativeElement.querySelector('select[name="genre"]').value).toBe('Rare genre');
    expect(fixture.nativeElement.querySelector('[role="alert"]').textContent).toContain(
      'Genres could not be loaded',
    );
  });
});
