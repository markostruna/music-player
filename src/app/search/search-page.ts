import { Component, DestroyRef, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ActivatedRoute, Router } from '@angular/router';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import {
  AlbumSummary,
  ArtistSummary,
  GenreSource,
  ListeningStatus,
  MusicLibraryApi,
  MusicTrack,
} from '@shared/services/music-library-api';
import { AlbumTile } from '@shared/components/album-tile/album-tile';
import { ArtistTile } from '@shared/components/artist-tile/artist-tile';
import { TrackGrid } from '@shared/components/track-grid/track-grid';
import { genreSourceClass, genreSourceLabel } from '@shared/utils/genre-source';

@Component({
  selector: 'app-search-page',
  imports: [FormsModule, TrackGrid, AlbumTile, ArtistTile],
  templateUrl: './search-page.html',
  styleUrl: './search-page.scss',
})
export class SearchPage {
  private readonly route = inject(ActivatedRoute);
  private readonly router = inject(Router);
  private readonly library = inject(MusicLibraryApi);
  private request = 0;
  private activeFilters: SearchFilters = { query: '', type: 'all', genre: '', status: 'all' };
  protected query = '';
  protected type: SearchType = 'all';
  protected genre = '';
  protected status: ListeningStatus = 'all';
  protected readonly resultType = signal<SearchType>('all');
  protected readonly tracks = signal<MusicTrack[]>([]);
  protected readonly albums = signal<AlbumSummary[]>([]);
  protected readonly artists = signal<ArtistSummary[]>([]);
  protected readonly loading = signal(false);
  protected readonly error = signal('');
  protected readonly genres = signal<GenreSource[]>([]);
  protected readonly genresError = signal('');
  protected readonly genreSourceClass = genreSourceClass;
  protected readonly genreSourceLabel = genreSourceLabel;
  protected readonly trackPage = signal(1);
  protected readonly trackTotal = signal(0);
  protected readonly pageSize = 50;

  constructor() {
    this.route.queryParamMap.pipe(takeUntilDestroyed(inject(DestroyRef))).subscribe((params) => {
      this.query = params.get('query') ?? '';
      const type = params.get('type');
      this.type = type === 'albums' || type === 'tracks' || type === 'artists' || type === 'all'
        ? type : params.has('genre') || params.has('status') ? 'tracks' : 'all';
      this.genre = params.get('genre') ?? '';
      this.matchGenreOption();
      const status = params.get('status');
      this.status = status === 'recent' || status === 'progress' || status === 'unplayed'
        ? status : 'all';
      this.activeFilters = { query: this.query, type: this.type, genre: this.genre, status: this.status };
      this.resultType.set(this.type);
      void this.load();
    });
    void this.loadGenres();
  }

  private async loadGenres(): Promise<void> {
    try {
      this.genres.set(await this.library.listGenreSources());
      this.matchGenreOption();
      this.genresError.set('');
    } catch {
      this.genresError.set('Genres could not be loaded. Check the music server connection.');
    }
  }

  private matchGenreOption(): void {
    const matched = this.genres().find((item) => item.name.toLowerCase() === this.genre.toLowerCase());
    if (matched) this.genre = matched.name;
  }

  protected selectedGenre(): GenreSource | undefined {
    return this.genres().find((item) => item.name === this.genre);
  }

  protected search(): void {
    void this.router.navigate([], {
      relativeTo: this.route,
      queryParams: {
        query: this.query || null,
        type: this.type === 'all' ? (this.genre || this.status !== 'all' ? 'all' : null) : this.type,
        genre: this.genre || null,
        status: this.status === 'all' ? null : this.status,
      },
    });
  }

  protected async load(page = 1): Promise<void> {
    const request = ++this.request;
    this.loading.set(true);
    this.error.set('');
    try {
      const { query, type, genre, status } = this.activeFilters;
      const [tracks, albums, artists] = await Promise.all([
        type === 'all' || type === 'tracks'
          ? this.library.browseListeningTracks(query, genre, status, page, this.pageSize)
          : Promise.resolve(null),
        page === 1 && (type === 'all' || type === 'albums')
          ? this.library.listAlbumPage(query, 1, this.pageSize)
          : Promise.resolve(null),
        page === 1 && (type === 'all' || type === 'artists')
          ? this.library.listArtistPage(query, 1, this.pageSize)
          : Promise.resolve(null),
      ]);
      if (request !== this.request) return;
      this.tracks.set(tracks?.items ?? []);
      this.trackTotal.set(tracks?.totalCount ?? 0);
      this.trackPage.set(tracks?.page ?? 1);
      if (page === 1) {
        this.albums.set(albums?.items ?? []);
        this.artists.set(artists?.items ?? []);
      }
    } catch {
      if (request !== this.request) return;
      this.tracks.set([]);
      this.albums.set([]);
      this.artists.set([]);
      this.error.set('Search results could not be loaded. Check the music server connection.');
    } finally {
      if (request === this.request) this.loading.set(false);
    }
  }
}

type SearchType = 'all' | 'albums' | 'tracks' | 'artists';
interface SearchFilters {
  query: string;
  type: SearchType;
  genre: string;
  status: ListeningStatus;
}
