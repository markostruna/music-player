import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { AuthState } from '@shared/services/auth-state';
import { LibraryOperationTracker } from '@shared/services/library-operation-tracker';
import { LibraryStore } from '@shared/services/library-store';
import { PlayerService } from '@shared/services/player.service';
import { MusicShell } from './music-shell';
import { MusicShellState } from './music-shell-state';

describe('MusicShell mobile landscape menu', () => {
  afterEach(() => vi.unstubAllGlobals());

  it('closes the drawer after selecting a navigation link on mobile landscape', () => {
    vi.stubGlobal('matchMedia', vi.fn((query: string) => ({
      matches: query.includes('landscape'),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    })));
    TestBed.configureTestingModule({
      imports: [MusicShell],
      providers: [
        provideRouter([]),
        { provide: AuthState, useValue: { user: signal(null) } },
        { provide: LibraryStore, useValue: { searchQuery: signal('') } },
        { provide: PlayerService, useValue: {} },
        { provide: LibraryOperationTracker, useValue: { operation: signal(null) } },
        { provide: MusicShellState, useValue: { activeSection: signal('') } },
      ],
    }).overrideComponent(MusicShell, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });

    const fixture = TestBed.createComponent(MusicShell);
    fixture.detectChanges();
    const button = fixture.nativeElement.querySelector('.page-menu-button') as HTMLButtonElement;
    button.click();
    fixture.detectChanges();
    expect(button.getAttribute('aria-expanded')).toBe('true');

    const link = document.createElement('a');
    const icon = document.createElement('span');
    link.appendChild(icon);
    fixture.nativeElement.querySelector('app-side-menu').appendChild(link);
    icon.click();
    fixture.detectChanges();
    expect(button.getAttribute('aria-expanded')).toBe('false');
  });
});
