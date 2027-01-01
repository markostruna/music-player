import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LibraryStore } from '@shared/services/library-store';
import { LibraryPage } from './library-page';

describe('LibraryPage', () => {
  it('does not render a duplicate search filter', () => {
    const searchQuery = signal('previous');
    const currentPage = signal(3);
    TestBed.configureTestingModule({
      imports: [LibraryPage],
      providers: [{
        provide: LibraryStore,
        useValue: { collectionView: signal('albums'), searchQuery, currentPage },
      }],
    }).overrideComponent(LibraryPage, {
      set: { imports: [], schemas: [NO_ERRORS_SCHEMA] },
    });

    const fixture = TestBed.createComponent(LibraryPage);
    fixture.detectChanges();
    expect(fixture.nativeElement.querySelector('.library-mobile-search')).toBeNull();
    expect(searchQuery()).toBe('previous');
  });
});
