import { App } from '@capacitor/app';
import { Capacitor, registerPlugin } from '@capacitor/core';
import { computed, DestroyRef, effect, inject, Injectable, signal } from '@angular/core';
import { HttpErrorResponse } from '@angular/common/http';
import { DEMO_MODE } from '../utils/api-path';
import { AuthState } from './auth-state';
import { MusicLibraryApi, MusicTrack } from './music-library-api';
import type { BuiltInPlaylistId } from './playlist.service';
import {
  PlaybackCommand,
  PlaybackDevice,
  PlaybackDeviceType,
  PlaybackSnapshot,
  PlaybackSyncApi,
} from './playback-sync-api';

interface DesktopTrackNotification {
  id: number;
  title: string;
  artist: string;
  album: string;
  year: number;
  image?: Uint8Array;
}

declare global {
  interface Window {
    afterhoursDesktop?: {
      showTrackNotification(track: DesktopTrackNotification): Promise<void>;
    };
  }
}

interface AfterhoursPlaybackPlugin {
  prepare(options: { sessionId: string }): Promise<void>;
  setBackgroundPlayback(options: { active: boolean }): Promise<void>;
  startForegroundPlayback(): Promise<void>;
}

const afterhoursPlayback = registerPlugin<AfterhoursPlaybackPlugin>('AfterhoursPlayback');

@Injectable({ providedIn: 'root' })
export class PlayerService {
  private readonly audio = new Audio();
  private readonly auth = inject(AuthState);
  private readonly library = inject(MusicLibraryApi);
  private readonly syncApi = inject(PlaybackSyncApi);
  private readonly isAndroid = Capacitor.getPlatform() === 'android';
  private readonly sessionId = this.createSessionId();
  private readonly deviceType: PlaybackDeviceType = this.isAndroid
    ? 'android-application'
    : window.afterhoursDesktop
      ? 'application'
      : /android/i.test(navigator.userAgent)
        ? 'android-browser'
        : 'browser';
  private readonly deviceName = this.createDeviceName();
  private userId: number | null = null;
  private epoch = 0;
  private revision = -1;
  private positionRevision = -1;
  private loadedPlayId = '';
  private owner: string | null = null;
  private transferTarget: string | null = null;
  private loadedTrackId: number | null = null;
  private pendingPosition: number | null = null;
  private lastSuccessfulPoll = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private seekTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingPoll = false;
  private pollAgain = false;
  private operations: Promise<void> = Promise.resolve();
  private audioGeneration = 0;
  private localRadio: 'album-radio' | 'track-radio' | null = null;
  private radioGeneration = 0;
  private readonly smartQueueAdvances = signal(0);
  private localAdvanceGeneration = 0;
  private localAdvancePending: number | null = null;
  private localAdvanceWasEnded = false;
  private androidPlaybackPreparation: Promise<void> | null = null;
  private androidStateChange: Promise<void> = Promise.resolve();
  private androidBackgroundActive = false;
  private lastNotifiedTrackId: number | null = null;

  readonly queue = signal<MusicTrack[]>([]);
  readonly currentIndex = signal(-1);
  readonly shuffle = signal(false);
  readonly smartShuffle = signal(false);
  readonly suggestedTrack = signal<MusicTrack | null>(null);
  readonly playbackMode = computed(() => this.smartShuffle() ? 'smart' : this.shuffle() ? 'shuffle' : 'normal');
  readonly repeat = signal(false);
  readonly radioMode = signal<'album-radio' | 'track-radio' | null>(null);
  readonly currentTrack = computed(
    (): MusicTrack | null => this.suggestedTrack() ?? this.queue()[this.currentIndex()] ?? null,
  );
  readonly hasPrevious = computed(() => this.suggestedTrack() !== null || this.currentIndex() > 0);
  readonly hasNext = computed(() => this.currentIndex() >= 0);
  readonly isPlaying = signal(false);
  readonly currentTime = signal(0);
  readonly duration = signal(0);
  readonly volumePercent = signal(72);
  readonly errorMessage = signal('');
  readonly syncEnabled = signal(!DEMO_MODE);
  readonly devices = signal<PlaybackDevice[]>([]);
  readonly ownerId = signal<string | null>(null);
  readonly isThisDevice = computed(() => this.ownerId() === this.sessionId);
  readonly transferPending = signal(false);

  isCurrentDeviceId(sessionId: string): boolean {
    return sessionId === this.sessionId;
  }

  playbackDeviceType(device: PlaybackDevice): PlaybackDeviceType {
    if (device.deviceType) return device.deviceType;
    if (/android auto/i.test(device.name)) return 'android-auto';
    return this.isCurrentDeviceId(device.id) ? this.deviceType : 'browser';
  }

  playbackDeviceLabel(device: PlaybackDevice): string {
    const type = this.playbackDeviceType(device);
    switch (type) {
      case 'browser':
        return `${this.isCurrentDeviceId(device.id) ? 'Local' : 'Remote'} browser`;
      case 'application':
        return `${this.isCurrentDeviceId(device.id) ? 'Local' : 'Remote'} application`;
      case 'android-browser':
        return 'Android browser';
      case 'android-application':
        return 'Android application';
      case 'android-auto':
        return 'Android Auto';
    }
  }

  constructor() {
    const destroyRef = inject(DestroyRef);
    let destroyed = false;
    let removeAppStateListener: (() => void) | null = null;

    if (this.isAndroid) {
      void App.addListener('appStateChange', (state) => {
        this.androidStateChange = this.androidStateChange
          .then(() => this.applyAndroidAppState(state.isActive))
          .catch((error: unknown) => {
            this.errorMessage.set('Android background playback could not be updated.');
            console.error('Android background playback could not be updated.', error);
          });
      })
        .then((handle) => {
          if (destroyed) void handle.remove();
          else removeAppStateListener = () => void handle.remove();
        })
        .catch((error: unknown) => {
          this.errorMessage.set('Android background playback controls are unavailable.');
          console.error('Android background playback controls are unavailable.', error);
        });
    }

    this.audio.preload = 'metadata';
    this.audio.volume = 0.72;
    this.audio.addEventListener('play', () => {
      if (!this.syncEnabled() || DEMO_MODE) this.isPlaying.set(true);
      if (this.isSynchronized() && this.isThisDevice()) {
        queueMicrotask(() => {
          if (this.pendingPoll) this.pollAgain = true;
          else this.poll();
        });
      }
      if (
        this.errorMessage().startsWith('Playback was blocked.') ||
        this.errorMessage().startsWith('Click Play to allow playback') ||
        this.errorMessage().startsWith('Playback paused because synchronization')
      )
        this.errorMessage.set('');
    });
    this.audio.addEventListener('pause', () => {
      if (!this.syncEnabled() || DEMO_MODE) this.isPlaying.set(false);
    });
    this.audio.addEventListener('timeupdate', () => {
      if (!this.syncEnabled() || DEMO_MODE || this.isThisDevice()) this.syncTime();
    });
    this.audio.addEventListener('loadedmetadata', () => {
      if (this.pendingPosition !== null) {
        this.audio.currentTime = Math.min(
          this.pendingPosition,
          this.audio.duration || this.pendingPosition,
        );
        this.pendingPosition = null;
      }
      if (!this.isSynchronized() || this.isThisDevice()) this.syncTime();
    });
    this.audio.addEventListener('ended', () => {
      if (this.isSynchronized()) this.sendCommand('ended', { expectedPlayId: this.loadedPlayId });
      else if (this.repeat()) {
        const suggestion = this.suggestedTrack();
        if (suggestion) this.startTrack(suggestion, 0);
        else this.startIndex(this.currentIndex());
      }
      else void this.advanceLocal(true);
    });
    const pageHide = (event: PageTransitionEvent) => {
      if (!this.isSynchronized() || this.revision < 0) return;
      if (!event.persisted && !(this.isAndroid && this.androidBackgroundActive)) {
        this.syncApi.leaveOnPageHide({
          sessionId: this.sessionId,
          revision: this.revision,
          action: 'leave',
          ...(this.isThisDevice()
            ? {
                positionSeconds: this.playbackPosition(),
                wasPlaying: this.playbackIsActive(),
              }
            : {}),
        });
      }
      this.audioGeneration++;
      this.audio.pause();
    };
    const pageShow = () => {
      if (this.isSynchronized()) this.poll();
    };
    const storage = (event: StorageEvent) => {
      if (this.userId === null || event.key !== this.preferenceKey(this.userId)) return;
      void this.setSyncEnabled(event.newValue !== 'false').catch(() => {
        this.errorMessage.set('The playback synchronization setting could not be applied.');
      });
    };
    window.addEventListener('pagehide', pageHide);
    window.addEventListener('pageshow', pageShow);
    window.addEventListener('storage', storage);
    destroyRef.onDestroy(() => {
      destroyed = true;
      removeAppStateListener?.();
      window.removeEventListener('pagehide', pageHide);
      window.removeEventListener('pageshow', pageShow);
      window.removeEventListener('storage', storage);
      this.endSynchronization();
      this.audio.pause();
    });

    effect(() => {
      const userId = this.auth.user()?.id ?? null;
      if (userId === this.userId) return;
      this.endSynchronization();
      if (this.userId !== null) this.stop();
      this.userId = userId;
      if (userId === null || DEMO_MODE) return;
      this.syncEnabled.set(localStorage.getItem(this.preferenceKey(userId)) !== 'false');
      if (this.syncEnabled()) this.beginSynchronization();
    });

    effect(() => {
      const track = this.currentTrack();
      if (!track) {
        this.lastNotifiedTrackId = null;
        return;
      }
      if (
        !this.isPlaying() ||
        track.id === this.lastNotifiedTrackId ||
        (this.isSynchronized() && !this.isThisDevice())
      ) return;
      this.lastNotifiedTrackId = track.id;
      void this.notifyDesktopTrackStarted(track);
    });
  }

  private async notifyDesktopTrackStarted(track: MusicTrack): Promise<void> {
    const desktop = window.afterhoursDesktop;
    if (!desktop) return;

    let image: Uint8Array | undefined;
    try {
      const artworkUrl = new URL(track.albumCoverUrl, window.location.href);
      if (artworkUrl.origin !== window.location.origin) {
        throw new Error('Album artwork must be loaded from the Afterhours server.');
      }
      artworkUrl.searchParams.set('variant', 'large');
      const response = await fetch(artworkUrl, { credentials: 'include' });
      if (!response.ok) throw new Error(`Artwork request failed with HTTP ${response.status}.`);
      const bitmap = await createImageBitmap(await response.blob());
      if (bitmap.width <= 0 || bitmap.height <= 0 || bitmap.width > 2048 || bitmap.height > 2048) {
        bitmap.close();
        throw new Error('Album artwork has invalid dimensions.');
      }
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const context = canvas.getContext('2d');
      if (!context) {
        bitmap.close();
        throw new Error('Could not prepare the album artwork for the Windows notification.');
      }
      context.drawImage(bitmap, 0, 0);
      bitmap.close();
      const png = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob((blob) => {
          if (blob) resolve(blob);
          else reject(new Error('Could not encode the album artwork.'));
        }, 'image/png');
      });
      image = new Uint8Array(await png.arrayBuffer());
    } catch (error) {
      console.warn('Could not load album artwork for the Windows notification.', error);
    }

    if (!this.isPlaying() || this.currentTrack()?.id !== track.id) return;
    try {
      await desktop.showTrackNotification({
        id: track.id,
        title: track.title,
        artist: track.artist,
        album: track.album,
        year: track.year,
        ...(image ? { image } : {}),
      });
    } catch (error) {
      console.error('Could not show the Windows now-playing notification.', error);
    }
  }

  async setSyncEnabled(enabled: boolean): Promise<void> {
    if (DEMO_MODE || this.userId === null || enabled === this.syncEnabled()) return;
    this.localAdvanceGeneration++;
    this.smartQueueAdvances.set(0);
    localStorage.setItem(this.preferenceKey(this.userId), String(enabled));
    if (!enabled) {
      const wasOwner = this.isThisDevice();
      const wasPlaying = wasOwner && this.isPlaying();
      try {
        await this.leave();
      } finally {
        try {
          if (this.isAndroid) {
            await this.prepareAndroidPlayback();
            await afterhoursPlayback.setBackgroundPlayback({ active: false });
          }
        } finally {
          this.endSynchronization();
          this.syncEnabled.set(false);
          this.localRadio = this.radioMode();
          const track = this.currentTrack();
          if ((!wasOwner || this.isAndroid) && track) {
            this.audio.pause();
            this.loadedTrackId = track.id;
            this.pendingPosition = this.currentTime();
            this.audio.src = track.streamUrl;
            this.audio.load();
            if (wasPlaying) {
              void this.audio.play().catch(() => {
                this.errorMessage.set('Playback could not start.');
              });
            }
          }
          this.isPlaying.set(!this.audio.paused);
        }
      }
    } else {
      this.localRadio = null;
      this.radioGeneration++;
      this.audio.pause();
      this.syncEnabled.set(true);
      this.beginSynchronization();
    }
  }

  play(queue: MusicTrack[], index: number, startPositionSeconds = 0): void {
    if (index < 0 || index >= queue.length) return;
    this.localRadio = null;
    this.radioMode.set(null);
    this.radioGeneration++;
    this.localAdvanceGeneration++;
    this.smartQueueAdvances.set(0);
    if (this.isSynchronized()) {
      const positionSeconds = this.playbackPosition();
      const wasPlaying = this.playbackIsActive();
      if (this.isThisDevice() && !this.transferTarget && !this.isAndroid)
        this.preparePlayback(queue[index], startPositionSeconds);
      this.sendCommand('play', {
        trackIds: queue.map((track) => track.id),
        index,
        positionSeconds,
        wasPlaying,
        ...(startPositionSeconds > 0 ? { startPositionSeconds } : {}),
      });
      return;
    }
    this.queue.set([...queue]);
    this.startIndex(index, startPositionSeconds);
  }

  enqueue(tracks: MusicTrack[]): void {
    if (!tracks.length) return;
    this.localRadio = null;
    this.radioMode.set(null);
    this.radioGeneration++;
    if (this.isSynchronized()) {
      const positionSeconds = this.playbackPosition();
      const wasPlaying = this.playbackIsActive();
      if (!this.queue().length && this.isThisDevice() && !this.isAndroid)
        this.preparePlayback(tracks[0], 0);
      this.sendCommand('enqueue', {
        trackIds: tracks.map((track) => track.id),
        index: 0,
        positionSeconds,
        wasPlaying,
      });
      return;
    }
    if (!this.queue().length) {
      this.play(tracks, 0);
      return;
    }
    this.queue.update((queue) => [...queue, ...tracks]);
  }

  playFromQueue(index: number): void {
    if (index < 0 || index >= this.queue().length) return;
    this.localAdvanceGeneration++;
    this.smartQueueAdvances.set(0);
    if (this.isSynchronized()) {
      const positionSeconds = this.playbackPosition();
      const wasPlaying = this.playbackIsActive();
      if (this.isThisDevice() && !this.transferTarget && !this.isAndroid)
        this.preparePlayback(this.queue()[index], 0);
      this.sendCommand('index', { index, positionSeconds, wasPlaying });
    } else this.startIndex(index);
  }

  next(): void {
    const radio = this.radioMode();
    if (radio) {
      this.localAdvanceGeneration++;
      if (this.isSynchronized()) this.sendCommand(radio === 'album-radio' ? 'radio-album' : 'radio-track');
      else void this.advanceLocalRadio();
    }
    else if (this.isSynchronized()) this.sendCommand('next');
    else void this.advanceLocal();
  }

  private async advanceLocal(ended = false): Promise<void> {
    if (this.localAdvancePending === this.localAdvanceGeneration) return;
    const wasSuggestion = this.suggestedTrack() !== null;
    const current = this.currentTrack();
    if (!current) return;
    const generation = ++this.localAdvanceGeneration;
    this.localAdvancePending = generation;
    this.localAdvanceWasEnded = ended;
    let selectingSmartSuggestion = false;
    try {
      if (!wasSuggestion && this.smartShuffle()) {
        this.smartQueueAdvances.update((count) => count + 1);
        if (this.smartQueueAdvances() >= 3) {
          this.smartQueueAdvances.set(0);
          selectingSmartSuggestion = true;
          const result = await this.syncApi.similar(current.id, this.queue().map((track) => track.id));
          if (generation !== this.localAdvanceGeneration) return;
          if (result && !this.queue().some((track) => track.id === result.id)) {
            const suggestion = this.library.mapTracks([result])[0];
            this.suggestedTrack.set(suggestion);
            this.startTrack(suggestion, 0);
            return;
          }
        }
      }
      selectingSmartSuggestion = false;
      if (this.shuffle()) this.startRandomTrack();
      else if (this.currentIndex() < this.queue().length - 1) this.startIndex(this.currentIndex() + 1);
      else if (this.localRadio) void this.advanceLocalRadio();
      else {
        const result = await this.syncApi.similar(current.id, []);
        if (generation !== this.localAdvanceGeneration) return;
        if (this.currentIndex() < this.queue().length - 1) {
          this.startIndex(this.currentIndex() + 1);
        } else if (result) {
          if (result.id === current.id) throw new Error('The similarity result matched the current track.');
          const suggestion = this.library.mapTracks([result])[0];
          this.suggestedTrack.set(suggestion);
          this.startTrack(suggestion, 0);
        } else {
          this.audio.pause();
          this.isPlaying.set(false);
        }
      }
    } catch {
      if (generation !== this.localAdvanceGeneration) return;
      if (this.currentIndex() < this.queue().length - 1 || (selectingSmartSuggestion && this.localRadio)) {
        if (this.currentIndex() < this.queue().length - 1) this.startIndex(this.currentIndex() + 1);
        else void this.advanceLocalRadio();
        this.errorMessage.set(selectingSmartSuggestion
            ? 'Smart shuffle could not find a similar track. Continuing the queue.'
          : 'A similar track could not be selected. Continuing the queue.');
        return;
      }
      this.audio.pause();
      this.isPlaying.set(false);
      this.errorMessage.set('A similar track could not be selected. Check the music server connection.');
    } finally {
      if (this.localAdvancePending === generation) this.localAdvancePending = null;
    }
  }

  async playBuiltIn(kind: BuiltInPlaylistId): Promise<void> {
    this.localRadio = null;
    const generation = ++this.radioGeneration;
    if (this.isSynchronized()) {
      this.sendCommand(kind === 'album-radio' ? 'radio-album' : kind === 'track-radio' ? 'radio-track' : kind);
      return;
    }
    const tracks = await this.library.randomPlaylist(kind);
    if (generation !== this.radioGeneration) return;
    if (!tracks.length) throw new Error('No playable tracks in the library.');
    this.shuffle.set(false);
    this.smartShuffle.set(false);
    this.repeat.set(false);
    this.play(tracks, 0);
    if (!this.isSynchronized() && (kind === 'album-radio' || kind === 'track-radio')) {
      this.localRadio = kind;
      this.radioMode.set(kind);
    }
  }

  private async advanceLocalRadio(): Promise<void> {
    const mode = this.localRadio;
    if (!mode) return;
    const generation = ++this.radioGeneration;
    try {
      const tracks = await this.library.randomPlaylist(mode);
      if (generation !== this.radioGeneration || this.localRadio !== mode) return;
      if (!tracks.length) throw new Error('No playable tracks in the library.');
      this.queue.set(tracks);
      this.startIndex(0);
    } catch {
      if (generation !== this.radioGeneration) return;
      this.localRadio = null;
      this.radioMode.set(null);
      this.isPlaying.set(false);
      this.errorMessage.set('Radio could not select another track. Check the music server connection.');
    }
  }

  previous(): void {
    this.localAdvanceGeneration++;
    if (this.isSynchronized()) {
      this.sendCommand('previous');
    } else if (this.playbackPosition() > 3) {
      this.audio.currentTime = 0;
      this.currentTime.set(0);
    } else if (this.suggestedTrack()) {
      this.smartQueueAdvances.set(0);
      this.startIndex(this.currentIndex());
    } else if (!this.hasPrevious()) {
      this.audio.currentTime = 0;
      this.currentTime.set(0);
    } else {
      this.smartQueueAdvances.set(0);
      this.startIndex(this.currentIndex() - 1);
    }
  }

  toggle(): void {
    if (!this.currentTrack()) return;
    if (this.isSynchronized()) {
      if (!this.isPlaying() && this.isThisDevice() && !this.transferTarget && !this.isAndroid) {
        void this.audio
          .play()
          .catch(() => this.errorMessage.set('Click Play to allow playback on this device.'));
      }
      this.sendCommand('toggle');
    } else {
      this.localAdvanceGeneration++;
      if (this.audio.paused) {
        void this.audio.play().catch(() => this.errorMessage.set('Playback could not start.'));
      } else this.audio.pause();
    }
  }

  seek(seconds: number): void {
    if (this.isSynchronized()) {
      this.currentTime.set(seconds);
      if (this.seekTimer !== null) clearTimeout(this.seekTimer);
      this.seekTimer = setTimeout(() => {
        this.seekTimer = null;
        this.sendCommand('seek', { positionSeconds: seconds });
      }, 150);
    } else {
      this.audio.currentTime = seconds;
      this.currentTime.set(seconds);
    }
  }

  toggleShuffle(): void {
    if (this.isSynchronized()) this.sendCommand('shuffle');
    else {
      const advancing = this.localAdvancePending === this.localAdvanceGeneration;
      const ended = this.localAdvanceWasEnded;
      this.localAdvanceGeneration++;
      this.smartQueueAdvances.set(0);
      this.smartShuffle.set(false);
      this.shuffle.update((enabled) => !enabled);
      if (advancing) void this.advanceLocal(ended);
    }
  }

  setPlaybackMode(mode: 'normal' | 'shuffle' | 'smart'): void {
    if (this.isSynchronized()) {
      this.sendCommand(`mode-${mode}`);
    } else {
      const advancing = this.localAdvancePending === this.localAdvanceGeneration;
      const ended = this.localAdvanceWasEnded;
      this.localAdvanceGeneration++;
      this.smartQueueAdvances.set(0);
      this.shuffle.set(mode === 'shuffle');
      this.smartShuffle.set(mode === 'smart');
      if (advancing) void this.advanceLocal(ended);
    }
  }

  toggleRepeat(): void {
    if (this.isSynchronized()) this.sendCommand('repeat');
    else {
      this.repeat.update((enabled) => !enabled);
      if (this.repeat() && this.localAdvancePending === this.localAdvanceGeneration && this.localAdvanceWasEnded) {
        this.localAdvanceGeneration++;
        const track = this.currentTrack();
        if (track) this.startTrack(track, 0);
      }
    }
  }

  playOnThisDevice(): void {
    if (this.isSynchronized()) {
      this.sendCommand('transfer', { targetSessionId: this.sessionId, startPlaying: true });
    }
  }

  transferTo(sessionId: string): void {
    if (this.isSynchronized()) this.sendCommand('transfer', { targetSessionId: sessionId });
  }

  setVolume(percent: number): void {
    const volume = Math.min(1, Math.max(0, percent / 100));
    this.audio.volume = volume;
    this.volumePercent.set(volume * 100);
  }

  async disconnect(): Promise<void> {
    try {
      if (this.isSynchronized()) await this.leave();
    } finally {
      this.endSynchronization();
      this.stop();
    }
  }

  stop(): void {
    this.deactivateAndroidPlayback();
    this.localAdvanceGeneration++;
    this.smartQueueAdvances.set(0);
    this.suggestedTrack.set(null);
    this.localRadio = null;
    this.radioMode.set(null);
    this.radioGeneration++;
    this.audioGeneration++;
    this.audio.pause();
    this.audio.removeAttribute('src');
    this.audio.load();
    this.loadedTrackId = null;
    this.queue.set([]);
    this.currentIndex.set(-1);
    this.currentTime.set(0);
    this.duration.set(0);
    this.isPlaying.set(false);
    this.errorMessage.set('');
  }

  private isSynchronized(): boolean {
    return !DEMO_MODE && this.syncEnabled() && this.userId !== null;
  }

  private preferenceKey(userId: number): string {
    return `afterhours.playback-sync.${userId}`;
  }

  private browserName(): string {
    const agent = navigator.userAgent;
    if (agent.includes('Edg/')) return 'Edge';
    if (agent.includes('Firefox/')) return 'Firefox';
    if (agent.includes('Chrome/')) return 'Chrome';
    if (agent.includes('Safari/')) return 'Safari';
    return 'Browser';
  }

  private createDeviceName(): string {
    if (this.deviceType === 'application') return 'Afterhours desktop app';
    if (this.deviceType === 'android-application') return 'Afterhours Android app';
    if (this.deviceType === 'android-browser') return `${this.browserName()} on Android`;
    const platform = navigator.platform;
    const operatingSystem = /^win/i.test(platform)
      ? 'Windows'
      : /^mac/i.test(platform)
        ? 'macOS'
        : /^linux/i.test(platform)
          ? 'Linux'
          : 'computer';
    return `${this.browserName()} on ${operatingSystem}`;
  }

  private beginSynchronization(): void {
    if (this.timer !== null) return;
    if (this.isAndroid) {
      void this.prepareAndroidPlayback()
        .then(() => afterhoursPlayback.setBackgroundPlayback({ active: true }))
        .catch((error: unknown) => {
          this.errorMessage.set('Android native playback could not be started.');
          console.error('Android native playback could not be started.', error);
        });
    }
    this.revision = -1;
    this.positionRevision = -1;
    this.lastSuccessfulPoll = Date.now();
    this.poll();
    this.timer = setInterval(() => {
      if (this.isThisDevice() && Date.now() - this.lastSuccessfulPoll > 12000) {
        this.audioGeneration++;
        this.audio.pause();
        this.errorMessage.set('Playback paused because synchronization was interrupted.');
      }
      this.poll();
    }, 2000);
  }

  private endSynchronization(): void {
    this.epoch++;
    if (this.timer !== null) clearInterval(this.timer);
    if (this.seekTimer !== null) clearTimeout(this.seekTimer);
    this.timer = null;
    this.seekTimer = null;
    this.pendingPoll = false;
    this.pollAgain = false;
    this.owner = null;
    this.transferTarget = null;
    this.ownerId.set(null);
    this.transferPending.set(false);
    this.devices.set([]);
  }

  private createSessionId(): string {
    if (!this.isAndroid) return crypto.randomUUID();
    const key = 'afterhours.android.playback-session';
    const existing = localStorage.getItem(key);
    if (existing && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(existing))
      return existing;
    const sessionId = crypto.randomUUID();
    localStorage.setItem(key, sessionId);
    return sessionId;
  }

  private prepareAndroidPlayback(): Promise<void> {
    if (!this.androidPlaybackPreparation) {
      this.androidPlaybackPreparation = afterhoursPlayback.prepare({ sessionId: this.sessionId }).catch((error: unknown) => {
          this.androidPlaybackPreparation = null;
          throw error;
        });
    }
    return this.androidPlaybackPreparation;
  }

  private deactivateAndroidPlayback(): void {
    if (!this.isAndroid || !this.androidPlaybackPreparation) return;
    void this.androidPlaybackPreparation
      .then(() => afterhoursPlayback.setBackgroundPlayback({ active: false }))
      .catch((error: unknown) => {
        this.errorMessage.set('Android native playback could not be stopped.');
        console.error('Android native playback could not be stopped.', error);
      });
  }

  private startAndroidForegroundPlayback(): Promise<boolean> {
    if (!this.isAndroid) return Promise.resolve(true);
    return this.prepareAndroidPlayback()
      .then(() => afterhoursPlayback.startForegroundPlayback())
      .then(() => true)
      .catch((error: unknown) => {
        this.errorMessage.set('Android foreground playback could not be started.');
        console.error('Android foreground playback could not be started.', error);
        return false;
      });
  }

  private async applyAndroidAppState(isActive: boolean): Promise<void> {
    if (!this.isSynchronized()) return;

    if (!isActive) {
      if (this.androidBackgroundActive) return;
      this.androidBackgroundActive = true;
      this.audioGeneration++;
      this.audio.pause();
      this.endSynchronization();
      return;
    }

    if (!this.androidBackgroundActive) return;
    this.androidBackgroundActive = false;
    if (this.isSynchronized()) this.beginSynchronization();
  }

  private poll(): void {
    if (!this.isSynchronized() || this.pendingPoll) return;
    this.pendingPoll = true;
    const epoch = this.epoch;
    this.schedule(async () => {
      if (epoch !== this.epoch || !this.isSynchronized()) return;
      try {
        const snapshot = await this.syncApi.poll({
          sessionId: this.sessionId,
          deviceName: this.deviceName,
          deviceType: this.deviceType,
          // The native Media3 player reports Android playback position and state.
          revision: this.isAndroid ? -1 : this.revision,
          positionSeconds: this.isThisDevice() ? this.playbackPosition() : 0,
          isPlaying: this.isThisDevice() && this.playbackIsActive(),
          transferStopped:
            !this.isAndroid &&
            this.isThisDevice() &&
            this.transferTarget !== null &&
            this.audio.paused,
          playId: this.loadedPlayId,
        });
        if (epoch !== this.epoch) return;
        this.lastSuccessfulPoll = Date.now();
        if (this.errorMessage() === 'Playback synchronization failed. Reconnecting…')
          this.errorMessage.set('');
        this.applySnapshot(snapshot);
      } finally {
        if (epoch === this.epoch) {
          this.pendingPoll = false;
          if (this.pollAgain) {
            this.pollAgain = false;
            this.poll();
          }
        }
      }
    });
  }

  private sendCommand(action: string, values: Partial<PlaybackCommand> = {}): void {
    const startsPlayback =
      ['play', 'index', 'next', 'previous', 'radio-album', 'radio-track'].includes(action) ||
      (action === 'toggle' && !this.isPlaying()) ||
      (action === 'transfer' &&
        values.targetSessionId === this.sessionId &&
        values.startPlaying === true);
    const foregroundStartup = startsPlayback && this.isAndroid
      ? this.startAndroidForegroundPlayback()
      : null;
    if (
      ['play', 'index', 'next', 'previous', 'ended', 'radio-album', 'radio-track'].includes(action) &&
      this.seekTimer !== null
    ) {
      clearTimeout(this.seekTimer);
      this.seekTimer = null;
    }
    const epoch = this.epoch;
    this.schedule(async () => {
      if (epoch !== this.epoch || !this.isSynchronized()) return;
      if (foregroundStartup && !(await foregroundStartup)) return;
      if (
        (action === 'ended' || action === 'failed') &&
        values.expectedPlayId !== this.loadedPlayId
      )
        return;
      let snapshot: PlaybackSnapshot;
      try {
        snapshot = await this.syncApi.command({
          sessionId: this.sessionId,
          revision: this.revision,
          action,
          ...(this.isThisDevice() && action !== 'seek'
            ? {
                positionSeconds: this.playbackPosition(),
                wasPlaying: this.playbackIsActive(),
              }
            : {}),
          ...values,
        });
      } catch (error) {
        if (
          (action === 'ended' || action === 'failed') &&
          error instanceof HttpErrorResponse &&
          error.status === 409
        ) {
          this.poll();
          return;
        }
        if (this.isThisDevice() && !this.isAndroid) this.audio.pause();
        throw error;
      }
      if (epoch === this.epoch) {
        if (action !== 'failed') this.errorMessage.set('');
        this.applySnapshot(snapshot);
      }
    });
  }

  private async leave(): Promise<void> {
    const epoch = this.epoch;
    const operation = this.operations.then(async () => {
      if (epoch !== this.epoch || this.revision < 0) return;
      await this.syncApi.command({
        sessionId: this.sessionId,
        revision: this.revision,
        action: 'leave',
        ...(this.isThisDevice()
          ? {
              positionSeconds: this.playbackPosition(),
              wasPlaying: this.playbackIsActive(),
            }
          : {}),
      });
    });
    this.operations = operation.catch(() => undefined);
    await operation;
  }

  private schedule(operation: () => Promise<void>): void {
    this.operations = this.operations.then(operation).catch((error: unknown) => {
      if (
        error instanceof HttpErrorResponse &&
        (error.status === 400 || error.status === 409) &&
        typeof error.error === 'string'
      ) {
        this.errorMessage.set(error.error);
      } else {
        this.errorMessage.set('Playback synchronization failed. Reconnecting…');
      }
    });
  }

  private applySnapshot(snapshot: PlaybackSnapshot): void {
    const previousRevision = this.revision;
    if (snapshot.revision !== previousRevision && snapshot.queue === null)
      throw new Error('Playback response is missing its updated queue.');
    const positionChanged = snapshot.positionRevision !== this.positionRevision;
    const playChanged = snapshot.playId !== this.loadedPlayId;
    const wasOwner = this.owner === this.sessionId;
    this.revision = snapshot.revision;
    this.positionRevision = snapshot.positionRevision;
    this.loadedPlayId = snapshot.playId;
    this.owner = snapshot.ownerSessionId;
    this.transferTarget = snapshot.transferTargetSessionId;
    this.ownerId.set(this.owner);
    this.transferPending.set(this.transferTarget !== null);
    this.devices.set(snapshot.devices);
    this.suggestedTrack.set(snapshot.suggestedTrack ? this.library.mapTracks([snapshot.suggestedTrack])[0] : null);
    if (snapshot.revision !== previousRevision) {
      if (snapshot.queue !== null) this.queue.set(this.library.mapTracks(snapshot.queue));
      this.currentIndex.set(snapshot.currentIndex);
      this.shuffle.set(snapshot.shuffle);
      this.smartShuffle.set(snapshot.smartShuffle ?? false);
      this.smartQueueAdvances.set(snapshot.smartQueueAdvances ?? 0);
      this.repeat.set(snapshot.repeat);
      this.radioMode.set(snapshot.radioMode === 'radio-album' ? 'album-radio'
        : snapshot.radioMode === 'radio-track' ? 'track-radio' : null);
    }
    this.isPlaying.set(snapshot.isPlaying);
    this.currentTime.set(snapshot.positionSeconds);
    this.duration.set(this.currentTrack()?.durationSeconds ?? 0);

    if (this.isAndroid) {
      if (!this.audio.paused) {
        this.audioGeneration++;
        this.audio.pause();
      }
      return;
    }

    if (this.owner !== this.sessionId || this.transferTarget !== null) {
      if (wasOwner || !this.audio.paused) {
        this.audioGeneration++;
        this.audio.pause();
      }
      return;
    }
    const track = this.currentTrack();
    if (!track) {
      this.audio.pause();
      return;
    }
    const changed = this.loadedTrackId !== track.id;
    if (changed) {
      this.audioGeneration++;
      this.audio.pause();
      this.loadedTrackId = track.id;
      this.audio.src = track.streamUrl;
      this.audio.load();
    }
    if (changed || !wasOwner || positionChanged || playChanged) {
      this.pendingPosition = snapshot.positionSeconds;
      if (this.audio.readyState > 0) {
        this.audio.currentTime = snapshot.positionSeconds;
        this.pendingPosition = null;
      }
    }
    if (!snapshot.isPlaying) {
      this.audioGeneration++;
      this.audio.pause();
    } else if (this.audio.ended && !changed && !playChanged) {
      this.sendCommand('ended', { expectedPlayId: snapshot.playId });
    } else if (this.audio.paused) {
      const generation = ++this.audioGeneration;
      void this.audio
        .play()
        .then(() => {
          if (
            generation === this.audioGeneration &&
            this.errorMessage().startsWith('Playback was blocked.')
          )
            this.errorMessage.set('');
        })
        .catch(() => {
          if (generation !== this.audioGeneration || !this.isThisDevice()) return;
          this.errorMessage.set('Playback was blocked. Click Play to start on this device.');
          this.sendCommand('failed', { expectedPlayId: snapshot.playId });
        });
    }
  }

  private preparePlayback(track: MusicTrack, seconds: number): void {
    this.audioGeneration++;
    this.audio.pause();
    this.loadedTrackId = track.id;
    this.pendingPosition = seconds;
    this.audio.src = track.streamUrl;
    this.audio.load();
    void this.audio.play().catch(() => {
      this.errorMessage.set('Playback was blocked. Click Play to start on this device.');
    });
  }

  private safeAudioTime(): number {
    return Number.isFinite(this.audio.currentTime) ? Math.max(0, this.audio.currentTime) : 0;
  }

  private playbackPosition(): number {
    return this.isAndroid && this.isSynchronized() ? this.currentTime() : this.safeAudioTime();
  }

  private playbackIsActive(): boolean {
    return this.isAndroid && this.isSynchronized() ? this.isPlaying() : !this.audio.paused;
  }

  private startIndex(index: number, startPositionSeconds = 0): void {
    const track = this.queue()[index];
    this.suggestedTrack.set(null);
    this.currentIndex.set(index);
    this.startTrack(track, startPositionSeconds);
  }

  private startTrack(track: MusicTrack, startPositionSeconds: number): void {
    this.currentTime.set(startPositionSeconds);
    this.duration.set(track.durationSeconds);
    this.errorMessage.set('');
    this.audio.pause();
    this.loadedTrackId = track.id;
    this.pendingPosition = startPositionSeconds;
    this.audio.src = track.streamUrl;
    this.audio.load();
    void this.audio.play().catch(() => {
      this.isPlaying.set(false);
      this.errorMessage.set('This track could not be played in this browser.');
    });
  }

  private startRandomTrack(): void {
    const queue = this.queue();
    if (!queue.length) return;
    const candidates = queue
      .map((_, index) => index)
      .filter((index) => index !== this.currentIndex());
    this.startIndex(
      candidates[Math.floor(Math.random() * candidates.length)] ?? this.currentIndex(),
    );
  }

  private syncTime(): void {
    this.currentTime.set(this.safeAudioTime());
    this.duration.set(
      Number.isFinite(this.audio.duration)
        ? this.audio.duration
        : (this.currentTrack()?.durationSeconds ?? 0),
    );
  }
}
