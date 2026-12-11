import {
  Component,
  DestroyRef,
  HostListener,
  computed,
  effect,
  inject,
  signal,
} from '@angular/core';
import { Location } from '@angular/common';
import { toSignal } from '@angular/core/rxjs-interop';
import { ActivatedRoute, NavigationEnd, Router, RouterOutlet } from '@angular/router';
import { filter } from 'rxjs';
import { AuthState } from '@shared/services/auth-state';
import { LibraryStore } from '@shared/services/library-store';
import { PlayerService } from '@shared/services/player.service';
import { ShellHeader } from '../header/shell-header';
import { MusicShellState } from './music-shell-state';
import { SideMenu } from '../side-menu/side-menu';
import { AlbumActionsHost } from '../../library/album-actions/album-actions-host';
import { ToastMessageComponent } from '@shared/components/toast-message/toast-message';
import { LibraryOperationTracker } from '@shared/services/library-operation-tracker';

@Component({
  selector: 'app-music-shell',
  imports: [RouterOutlet, SideMenu, ShellHeader, ToastMessageComponent, AlbumActionsHost],
  templateUrl: './music-shell.html',
})
export class MusicShell {
  private readonly location = inject(Location);
  private readonly auth = inject(AuthState);
  private readonly library = inject(LibraryStore);
  private readonly player = inject(PlayerService);
  readonly libraryOperations = inject(LibraryOperationTracker);
  private readonly router = inject(Router);
  private readonly route = inject(ActivatedRoute);
  private readonly shellState = inject(MusicShellState);
  private readonly navigationEnd = toSignal(
    this.router.events.pipe(
      filter((event): event is NavigationEnd => event instanceof NavigationEnd),
    ),
    { initialValue: null },
  );

  readonly activeSection = this.shellState.activeSection;
  readonly user = this.auth.user;
  readonly menuVisible = signal(true);
  readonly headerVisible = signal(true);
  readonly searchQuery = this.library.searchQuery;
  private lastScrollY = 0;
  private static readonly compactViewportQuery =
    '(max-width: 680px), (max-height: 500px) and (orientation: landscape)';
  private readonly headerScrollThreshold = 100;
  readonly isLibraryPage = computed(() => {
    this.navigationEnd();
    const path = this.route.firstChild?.snapshot.routeConfig?.path;
    return path === 'library' || (path?.startsWith('library/') ?? false);
  });
  readonly isHomePage = computed(() => {
    this.navigationEnd();
    return this.route.firstChild?.snapshot.routeConfig?.path === 'home';
  });
  readonly pageTitle = computed(() => {
    this.navigationEnd();
    const childRoute = this.route.firstChild;
    switch (childRoute?.snapshot.routeConfig?.path) {
      case 'home':
        return 'Home';
      case 'library':
        return this.activeSection();
      case 'admin':
        return 'Manage library';
      case 'search':
        return 'Search tracks';
      case 'playlists':
      case 'playlists/:id':
        return 'Playlists';
      case 'settings':
        return 'Settings';
      case 'settings/providers':
        return 'Provider integrations';
      case 'library/album/:trackId': {
        const trackId = Number(childRoute.snapshot.paramMap.get('trackId'));
        return this.library.tracks().find((track) => track.id === trackId)?.album ?? 'Album';
      }
      case 'library/artist/:name': {
        const name = childRoute.snapshot.paramMap.get('name') ?? '';
        const normalizedName = name.trim().toLowerCase();
        const track = this.library
          .tracks()
          .find(
            (candidate) =>
              (candidate.artist.trim() || 'Unknown artist').toLowerCase() === normalizedName ||
              (candidate.albumArtist.trim() || candidate.artist).toLowerCase() === normalizedName,
          );
        return (
          [track?.artist, track?.albumArtist]
            .find((artist) => artist?.trim().toLowerCase() === normalizedName)
            ?.trim() ||
          name ||
          'Artist'
        );
      }
      default:
        return 'Now playing';
    }
  });

  goBack(): void {
    this.location.back();
  }

  private isCompactViewport(): boolean {
    return window.matchMedia(MusicShell.compactViewportQuery).matches;
  }

  @HostListener('window:scroll')
  updateHeaderVisibility(): void {
    const currentScrollY = window.scrollY;

    if (!this.isCompactViewport()) {
      this.headerVisible.set(true);
      this.lastScrollY = currentScrollY;
      return;
    }

    if (currentScrollY <= 10) {
      this.headerVisible.set(true);
      this.lastScrollY = currentScrollY;
      return;
    }

    // lastScrollY is the extreme point reached so far in the current state:
    // the lowest position while visible, the highest while hidden.
    const scrollDelta = currentScrollY - this.lastScrollY;
    if (this.headerVisible()) {
      if (scrollDelta >= this.headerScrollThreshold) {
        this.headerVisible.set(false);
        this.lastScrollY = currentScrollY;
      } else if (scrollDelta < 0) {
        this.lastScrollY = currentScrollY;
      }
    } else if (scrollDelta <= -this.headerScrollThreshold) {
      this.headerVisible.set(true);
      this.lastScrollY = currentScrollY;
    } else if (scrollDelta > 0) {
      this.lastScrollY = currentScrollY;
    }
  }

  @HostListener('document:click', ['$event'])
  hideMenuOnOutsideClick(event: MouseEvent): void {
    if (!this.menuVisible()) {
      return;
    }
    const target = event.target as Element | null;
    if (target?.closest('#side-menu, [aria-controls="side-menu"]')) {
      return;
    }
    this.menuVisible.set(false);
  }

  constructor() {
    if (typeof window !== 'undefined') {
      this.lastScrollY = window.scrollY;
    }

    if (typeof window !== 'undefined' && window.matchMedia) {
      const mobile = window.matchMedia('(max-width: 680px)');
      const compact = window.matchMedia(MusicShell.compactViewportQuery);
      const landscape = window.matchMedia('(orientation: landscape)');
      const updateMenuVisibility = () => {
        const tabletWidth = !mobile.matches && window.innerWidth <= 900;
        this.menuVisible.set(!landscape.matches && !tabletWidth);
        if (!compact.matches) {
          this.headerVisible.set(true);
          this.lastScrollY = window.scrollY;
        }
      };
      updateMenuVisibility();
      mobile.addEventListener('change', updateMenuVisibility);
      compact.addEventListener('change', updateMenuVisibility);
      landscape.addEventListener('change', updateMenuVisibility);
      inject(DestroyRef).onDestroy(() => {
        mobile.removeEventListener('change', updateMenuVisibility);
        compact.removeEventListener('change', updateMenuVisibility);
        landscape.removeEventListener('change', updateMenuVisibility);
      });
    }

    effect(() => {
      this.navigationEnd();
      this.activeSection.set('Your library');
      this.headerVisible.set(true);
    });

  }

  setSearchQuery(query: string): void {
    this.searchQuery.set(query);
    this.library.currentPage.set(1);
  }

  toggleMenu(): void {
    this.menuVisible.update((visible) => !visible);
  }

  closeMobileMenuOnNavigation(event: MouseEvent): void {
    const target = event.target as Element | null;
    if (
      target?.closest('a') &&
      window.matchMedia('(pointer: coarse) and (max-height: 500px) and (orientation: landscape)').matches
    ) {
      this.menuVisible.set(false);
    }
  }

  async signOut(): Promise<void> {
    try {
      await this.player.disconnect();
    } finally {
      this.library.clear();
      await this.auth.signOut();
      void this.router.navigateByUrl('/login');
    }
  }
}
