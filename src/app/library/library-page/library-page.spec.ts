import { NO_ERRORS_SCHEMA, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { LibraryStore } from '@shared/services/library-store';
import { LibraryPage } from './library-page';

describe('LibraryPage', () => {
  it('updates the shared library search and resets pagination from the mobile filter', () => {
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
    const input = fixture.nativeElement.querySelector('.library-mobile-search input') as HTMLInputElement;
    expect(input.value).toBe('previous');
    input.value = 'Aurora';
    input.dispatchEvent(new Event('input'));
    expect(searchQuery()).toBe('Aurora');
    expect(currentPage()).toBe(1);
  });
});
