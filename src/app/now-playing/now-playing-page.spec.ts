import { signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { MusicLibraryApi } from '@shared/services/music-library-api';
import { PlayerService } from '@shared/services/player.service';
import { NowPlayingPage } from './now-playing-page';

describe('NowPlayingPage queue artwork', () => {
  it('shows each track cover between its number and details, with a fallback', async () => {
    const first = {
      title: 'First',
      artist: 'Artist',
      album: 'Album',
      albumArtist: 'Artist',
      albumCoverUrl: '/album',
      coverUrl: '/first-cover',
      durationSeconds: 120,
      year: 2020,
    };
    const second = { ...first, title: 'Second', coverUrl: '/second-cover' };
    const queue = signal([first, second]);
    const currentIndex = signal(-1);
    const suggestedTrack = signal<typeof first | null>(null);
    const playFromQueue = vi.fn();
    const playbackMode = signal('normal');
    const setPlaybackMode = vi.fn((mode: 'normal' | 'shuffle' | 'smart') => playbackMode.set(mode));
    const transferTo = vi.fn();
    const devices = [
      { id: 'local', name: 'Chrome on Windows', deviceType: 'browser' },
      { id: 'remote', name: 'Android Auto', deviceType: 'android-auto' },
    ];
    TestBed.configureTestingModule({
      imports: [NowPlayingPage],
      providers: [
        provideRouter([]),
        {
          provide: PlayerService,
          useValue: {
            currentTrack: signal(first),
            queue,
            currentIndex,
            isPlaying: signal(false),
            syncEnabled: signal(true),
            radioMode: signal(null),
            playFromQueue,
            playbackMode,
            suggestedTrack,
            setPlaybackMode,
            devices: signal(devices),
            ownerId: signal('local'),
            transferPending: signal(false),
            isCurrentDeviceId: (id: string) => id === 'local',
            playbackDeviceType: (device: (typeof devices)[number]) => device.deviceType,
            playbackDeviceLabel: (device: (typeof devices)[number]) =>
              device.deviceType === 'android-auto'
                ? 'Android Auto'
                : device.id === 'local'
                  ? 'Local browser'
                  : 'Remote browser',
            transferTo,
            playOnThisDevice: vi.fn(),
          },
        },
        {
          provide: MusicLibraryApi,
          useValue: {
            getArtistMetadata: async () => ({ imageUrl: null }),
          },
        },
      ],
    });

    const fixture = TestBed.createComponent(NowPlayingPage);
    fixture.detectChanges();
    await fixture.whenStable();
    expect(fixture.nativeElement.querySelector('.album-facts')!.textContent.trim()).toBe(
      '2020 • Album',
    );
    const deviceButtons = fixture.nativeElement.querySelectorAll(
      '.playback-device-button',
    ) as NodeListOf<HTMLButtonElement>;
    expect(deviceButtons).toHaveLength(2);
    expect(deviceButtons[0].getAttribute('aria-pressed')).toBe('true');
    expect(deviceButtons[0].textContent).toContain('This device');
    expect(deviceButtons[1].textContent).toContain('Android Auto');
    deviceButtons[1].click();
    expect(transferTo).toHaveBeenCalledWith('remote');
    const rows = fixture.nativeElement.querySelectorAll(
      '.now-playing-queue-row',
    ) as NodeListOf<HTMLButtonElement>;
    expect(rows).toHaveLength(2);
    expect(
      Array.from(rows[0].children)
        .slice(0, 3)
        .map((child) => child.className),
    ).toEqual(['album-track-number', 'now-playing-queue-art', 'album-track-title']);
    const firstImage = rows[0].querySelector('img')!;
    expect(firstImage.getAttribute('src')).toBe('/first-cover');
    expect(rows[1].querySelector('img')!.getAttribute('src')).toBe('/second-cover');
    firstImage.dispatchEvent(new Event('error'));
    expect(firstImage.style.visibility).toBe('hidden');
    expect(rows[0].querySelector('.now-playing-queue-art')!.textContent).toContain('♫');
    firstImage.dispatchEvent(new Event('load'));
    expect(firstImage.style.visibility).toBe('visible');
    rows[1].click();
    expect(playFromQueue).toHaveBeenCalledWith(1);
    const modeButtons = fixture.nativeElement.querySelectorAll(
      '[aria-label="Playback mode"] button',
    ) as NodeListOf<HTMLButtonElement>;
    expect(modeButtons).toHaveLength(3);
    expect(
      fixture.nativeElement.querySelectorAll('.playback-mode-buttons svg[aria-hidden="true"]'),
    ).toHaveLength(3);
    expect(Array.from(modeButtons).map((button) => button.getAttribute('aria-label'))).toEqual([
      'Normal playback',
      'Shuffle',
      'Smart shuffle',
    ]);
    expect(modeButtons[0].getAttribute('aria-pressed')).toBe('true');
    modeButtons[2].click();
    expect(setPlaybackMode).toHaveBeenCalledWith('smart');
    fixture.detectChanges();
    expect(modeButtons[0].getAttribute('aria-pressed')).toBe('false');
    expect(modeButtons[2].getAttribute('aria-pressed')).toBe('true');
    suggestedTrack.set(first);
    currentIndex.set(0);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('The queue resumes afterward.');
    currentIndex.set(1);
    fixture.detectChanges();
    expect(fixture.nativeElement.textContent).toContain('Playing similar tracks after the queue.');
  });
});
