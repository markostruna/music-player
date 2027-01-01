package com.markostruna.afterhours;

import android.graphics.Bitmap;
import android.graphics.BitmapFactory;
import android.net.Uri;
import android.os.Bundle;
import android.content.Intent;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.os.Handler;
import android.os.Looper;
import android.util.LruCache;
import android.util.Log;
import android.webkit.CookieManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.media3.common.C;
import androidx.media3.common.ForwardingPlayer;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.Player;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.datasource.DataSourceBitmapLoader;
import androidx.media3.session.CommandButton;
import androidx.media3.session.DefaultMediaNotificationProvider;
import androidx.media3.session.MediaNotification;
import androidx.media3.session.LibraryResult;
import androidx.media3.session.MediaLibraryService;
import androidx.media3.session.MediaSession;
import androidx.media3.session.MediaStyleNotificationHelper;
import androidx.media3.session.SessionError;

import com.google.common.collect.ImmutableList;
import com.google.common.util.concurrent.Futures;
import com.google.common.util.concurrent.ListenableFuture;
import com.google.common.util.concurrent.SettableFuture;

import org.json.JSONArray;
import org.json.JSONException;
import org.json.JSONObject;

import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStream;
import java.io.InputStreamReader;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.net.URLDecoder;
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collection;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.Callable;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;

public final class AfterhoursMediaService extends MediaLibraryService {
    private static final String TAG = "AfterhoursMedia";
    private static final String ROOT_ID = "root";
    private static final String TRACKS_PREFIX = "tracks:";
    private static final String ACTION_PREFIX = "action:";
    private static final String PLAYLISTS_ID = "playlists";
    private static final String ALBUMS_ID = "albums";
    private static final String ARTISTS_ID = "artists";
    private static final String SONGS_ID = "songs";
    private static final String ALBUM_PREFIX = "album:";
    private static final String ARTIST_PREFIX = "artist:";
    private static final String PLAYLIST_PREFIX = "playlist:";
    private static final int UNBOUNDED_PAGE_SIZE = 200;
    private static final int UNBOUNDED_LIST_LIMIT = 300;
    private static final int ARTWORK_CACHE_BYTES = 24 * 1024 * 1024;
    private static final int MAX_ARTWORK_BYTES = 3 * 1024 * 1024;
    private static final String NOTIFICATION_CHANNEL_ID = "afterhours_media_playback";
    private static final int NOTIFICATION_ID = 1001;
    public static final String ACTION_REGISTER_SESSION = "com.markostruna.afterhours.REGISTER_SESSION";
    public static final String ACTION_BACKGROUND = "com.markostruna.afterhours.BACKGROUND";
    public static final String ACTION_FOREGROUND = "com.markostruna.afterhours.FOREGROUND";
    public static final String ACTION_START_FOREGROUND_PLAYBACK =
            "com.markostruna.afterhours.START_FOREGROUND_PLAYBACK";
    public static final String EXTRA_SESSION_ID = "sessionId";
    public static final String PREFERENCES_NAME = "afterhours_playback";
    public static final String SESSION_ID_KEY = "sessionId";
    private static final long CSRF_REFRESH_MILLIS = TimeUnit.MINUTES.toMillis(20);

    private volatile String sessionId;
    private final ExecutorService io = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService poller = Executors.newSingleThreadScheduledExecutor();
    private final Handler mainHandler = new Handler(Looper.getMainLooper());
    private final AtomicBoolean pollPending = new AtomicBoolean();
    private volatile boolean pollingEnabled;

    private ExoPlayer player;
    private MediaLibrarySession mediaLibrarySession;
    private String apiBase;
    private volatile String csrfToken;
    private volatile long csrfFetchedAt;
    private volatile long revision = -1;
    private volatile long positionRevision = -1;
    private volatile String playId = "";
    private volatile String ownerSessionId;
    private volatile String transferTargetSessionId;
    private volatile long lastPollErrorLog;
    private volatile boolean applyingSnapshot;
    private volatile long suppressTransitionUntil;
    private volatile boolean sampledIsPlaying;
    private volatile double sampledPositionSeconds;
    private volatile int appliedCurrentIndex = -1;
    private volatile List<Integer> appliedQueue = new ArrayList<>();
    private volatile boolean serverIsPlaying;
    private volatile boolean desiredPlayWhenReady;
    private volatile boolean endedPending;
    @Nullable private volatile String radioMode;
    private final AtomicInteger playStateVersion = new AtomicInteger();
    private volatile List<MediaItem> lastTrackListing = new ArrayList<>();
    private final Map<String, MediaItem> knownTracks = new ConcurrentHashMap<>();
    private final Set<String> missingArtwork = ConcurrentHashMap.newKeySet();
    private final LruCache<String, byte[]> artworkCache = new LruCache<String, byte[]>(ARTWORK_CACHE_BYTES) {
        @Override
        protected int sizeOf(String key, byte[] value) {
            return value.length;
        }
    };
    private final ExecutorService artworkExecutor = Executors.newFixedThreadPool(6);

    private final Runnable samplePlayerState = new Runnable() {
        @Override
        public void run() {
            if (player == null) {
                return;
            }
            sampledIsPlaying = player.isPlaying();
            sampledPositionSeconds = player.getCurrentPosition() / 1000.0;
            mainHandler.postDelayed(this, 500);
        }
    };

    private final Player.Listener playerListener = new Player.Listener() {
        @Override
        public void onAvailableCommandsChanged(Player.Commands commands) {
            if (radioMode != null) mainHandler.post(AfterhoursMediaService.this::refreshSessionPlayer);
        }

        @Override
        public void onIsPlayingChanged(boolean isPlaying) {
            if (isPlaying) showPlaybackNotification();
        }

        @Override
        public void onPlayWhenReadyChanged(boolean playWhenReady, int reason) {
            playStateVersion.incrementAndGet();
            desiredPlayWhenReady = playWhenReady;
            boolean userInitiated = reason == Player.PLAY_WHEN_READY_CHANGE_REASON_USER_REQUEST
                    || reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_FOCUS_LOSS
                    || reason == Player.PLAY_WHEN_READY_CHANGE_REASON_AUDIO_BECOMING_NOISY;
            if (!userInitiated || applyingSnapshot || !pollingEnabled) {
                return;
            }
            try {
                io.execute(AfterhoursMediaService.this::syncPlayState);
            } catch (RuntimeException exception) {
                Log.w(TAG, "Could not queue the playback state update.", exception);
            }
        }

        @Override
        public void onPlaybackStateChanged(int playbackState) {
            if (playbackState != Player.STATE_ENDED || applyingSnapshot || !pollingEnabled) {
                return;
            }
            endedPending = true;
            try {
                io.execute(AfterhoursMediaService.this::handleEnded);
            } catch (RuntimeException exception) {
                Log.w(TAG, "Could not queue the finished track update.", exception);
            }
        }

        @Override
        public void onMediaItemTransition(@Nullable MediaItem mediaItem, int reason) {
            if (mediaItem == null || applyingSnapshot || System.currentTimeMillis() < suppressTransitionUntil) {
                return;
            }
            List<Integer> trackIds = new ArrayList<>();
            for (int index = 0; index < player.getMediaItemCount(); index++) {
                try {
                    trackIds.add(Integer.parseInt(player.getMediaItemAt(index).mediaId));
                } catch (NumberFormatException exception) {
                    Log.w(TAG, "Ignoring an unrecognized Android Auto queue item.", exception);
                    return;
                }
            }
            int currentIndex = player.getCurrentMediaItemIndex();
            double positionSeconds = player.getCurrentPosition() / 1000.0;
            boolean wasPlaying = player.isPlaying();
            int stateVersion = playStateVersion.get();
            io.execute(() -> {
                try {
                    // The server answers with the queue only once, so use it now to load the next covers.
                    if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
                        applyPlaybackSnapshot(sendEndedCommand(), stateVersion);
                    } else {
                        refreshQueueArtwork(
                                sendPlayCommand(trackIds, currentIndex, positionSeconds, wasPlaying));
                    }
                } catch (Exception exception) {
                    logApiFailure("Could not synchronize Android Auto track selection", exception);
                }
            });
        }
    };

    private final MediaLibrarySession.Callback callback = new MediaLibrarySession.Callback() {
        @Override
        public ListenableFuture<LibraryResult<MediaItem>> onGetLibraryRoot(
                MediaLibrarySession session,
                MediaSession.ControllerInfo browser,
                @Nullable LibraryParams params) {
            MediaItem root = new MediaItem.Builder()
                    .setMediaId(ROOT_ID)
                    .setMediaMetadata(new MediaMetadata.Builder()
                            .setTitle("Afterhours")
                            .setIsBrowsable(true)
                            .setIsPlayable(false)
                            .build())
                    .build();
            return Futures.immediateFuture(LibraryResult.ofItem(root, params));
        }

        @Override
        public ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> onGetChildren(
                MediaLibrarySession session,
                MediaSession.ControllerInfo browser,
                String parentId,
                int page,
                int pageSize,
                @Nullable LibraryParams params) {
            SettableFuture<LibraryResult<ImmutableList<MediaItem>>> result = SettableFuture.create();
            io.execute(() -> {
                try {
                    List<MediaItem> children = browseChildren(parentId, page, pageSize);
                    if (children == null) {
                        result.set(LibraryResult.ofError(SessionError.ERROR_BAD_VALUE));
                        return;
                    }
                    result.set(LibraryResult.ofItemList(ImmutableList.copyOf(children), params));
                } catch (Exception exception) {
                    logApiFailure("Could not load Android Auto library content", exception);
                    result.setException(exception);
                }
            });
            return result;
        }

        @Override
        public ListenableFuture<LibraryResult<ImmutableList<MediaItem>>> onGetSearchResult(
                MediaLibrarySession session,
                MediaSession.ControllerInfo browser,
                String query,
                int page,
                int pageSize,
                @Nullable LibraryParams params) {
            SettableFuture<LibraryResult<ImmutableList<MediaItem>>> result = SettableFuture.create();
            io.execute(() -> {
                try {
                    List<MediaItem> results = searchLibrary(query, page, pageSize);
                    result.set(LibraryResult.ofItemList(ImmutableList.copyOf(results), params));
                } catch (Exception exception) {
                    logApiFailure("Could not search the Android Auto library", exception);
                    result.setException(exception);
                }
            });
            return result;
        }

        @Override
        public ListenableFuture<LibraryResult<Void>> onSearch(
                MediaLibrarySession session,
                MediaSession.ControllerInfo browser,
                String query,
                @Nullable LibraryParams params) {
            io.execute(() -> {
                try {
                    int count = searchLibrary(query, 0, 50).size();
                    session.notifySearchResultChanged(browser, query, count, params);
                } catch (Exception exception) {
                    logApiFailure("Could not search the Android Auto library", exception);
                }
            });
            return Futures.immediateFuture(LibraryResult.ofVoid());
        }

        @Override
        public ListenableFuture<MediaSession.MediaItemsWithStartPosition> onSetMediaItems(
                MediaSession mediaSession,
                MediaSession.ControllerInfo controller,
                List<MediaItem> mediaItems,
                int startIndex,
                long startPositionMs) {
            SettableFuture<MediaSession.MediaItemsWithStartPosition> result = SettableFuture.create();
            io.execute(() -> {
                try {
                    result.set(resolveMediaItems(mediaItems, startIndex, startPositionMs));
                } catch (Exception exception) {
                    logApiFailure("Could not start the selected Android Auto item", exception);
                    result.setException(exception);
                }
            });
            return result;
        }

        @Override
        public ListenableFuture<List<MediaItem>> onAddMediaItems(
                MediaSession mediaSession,
                MediaSession.ControllerInfo controller,
                List<MediaItem> mediaItems) {
            SettableFuture<List<MediaItem>> result = SettableFuture.create();
            io.execute(() -> {
                try {
                    List<MediaItem> resolved = new ArrayList<>(mediaItems.size());
                    for (MediaItem item : mediaItems) {
                        resolved.add(resolveTrack(item));
                    }
                    result.set(resolved);
                } catch (Exception exception) {
                    logApiFailure("Could not add the selected Android Auto item", exception);
                    result.setException(exception);
                }
            });
            return result;
        }
    };

    @Override
    public void onCreate() {
        super.onCreate();
        android.content.SharedPreferences preferences =
                getSharedPreferences(PREFERENCES_NAME, MODE_PRIVATE);
        sessionId = preferences.getString(SESSION_ID_KEY, null);
        if (sessionId == null) {
            sessionId = UUID.randomUUID().toString();
            preferences.edit().putString(SESSION_ID_KEY, sessionId).apply();
        }
        Uri appUri = Uri.parse(BuildConfig.AFTERHOURS_APP_URL);
        apiBase = new Uri.Builder()
                .scheme(appUri.getScheme())
                .encodedAuthority(appUri.getEncodedAuthority())
                .appendPath("music-api")
                .build()
                .toString();

        NotificationChannel notificationChannel = new NotificationChannel(
                NOTIFICATION_CHANNEL_ID,
                getString(R.string.media_playback_notification_channel),
                NotificationManager.IMPORTANCE_LOW);
        notificationChannel.setDescription("Playback controls for Afterhours music.");
        getSystemService(NotificationManager.class).createNotificationChannel(notificationChannel);

        CookieManager.getInstance().setAcceptCookie(true);
        DefaultMediaNotificationProvider notificationProvider =
                new DefaultMediaNotificationProvider.Builder(this)
                        .setChannelId(NOTIFICATION_CHANNEL_ID)
                        .setChannelName(R.string.media_playback_notification_channel)
                        .build();
        notificationProvider.setSmallIcon(R.drawable.ic_stat_music);
        setMediaNotificationProvider(new LargeArtworkNotificationProvider(notificationProvider));

        DataSource.Factory httpFactory = () -> new DefaultHttpDataSource.Factory()
                .setDefaultRequestProperties(cookieHeaders())
                .createDataSource();
        DataSource.Factory dataSourceFactory = new DefaultDataSource.Factory(this, httpFactory);
        player = new ExoPlayer.Builder(this)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(dataSourceFactory))
                .build();
        player.setWakeMode(C.WAKE_MODE_LOCAL);
        player.setHandleAudioBecomingNoisy(true);
        player.setAudioAttributes(
                new androidx.media3.common.AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA)
                        .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                        .build(),
                true);
        player.addListener(playerListener);
        mediaLibrarySession = new MediaLibrarySession.Builder(this, new RadioPlayer(player), callback)
                .setBitmapLoader(new DataSourceBitmapLoader.Builder(this)
                        .setDataSourceFactory(dataSourceFactory)
                        .build())
                .build();
        mainHandler.post(samplePlayerState);
        poller.scheduleWithFixedDelay(() -> {
            if (!pollingEnabled) return;
            if (!pollPending.compareAndSet(false, true)) return;
            try {
                io.execute(() -> {
                    try {
                        if (endedPending) handleEnded();
                        pollPlayback();
                    } finally {
                        pollPending.set(false);
                    }
                });
            } catch (RuntimeException exception) {
                pollPending.set(false);
                Log.w(TAG, "Could not queue Android Auto playback synchronization.", exception);
            }
        }, 0, 2, TimeUnit.SECONDS);
    }

    @Override
    public int onStartCommand(@Nullable Intent intent, int flags, int startId) {
        if (intent != null) {
            String action = intent.getAction();
            if (ACTION_REGISTER_SESSION.equals(action)) {
                String requestedSessionId = intent.getStringExtra(EXTRA_SESSION_ID);
                if (requestedSessionId != null) {
                    sessionId = requestedSessionId;
                    getSharedPreferences(PREFERENCES_NAME, MODE_PRIVATE)
                            .edit()
                            .putString(SESSION_ID_KEY, requestedSessionId)
                            .apply();
                }
                setPollingEnabled(false);
            } else if (ACTION_BACKGROUND.equals(action)) {
                setPollingEnabled(true);
            } else if (ACTION_START_FOREGROUND_PLAYBACK.equals(action)) {
                setPollingEnabled(true);
                showPlaybackNotification();
            } else if (ACTION_FOREGROUND.equals(action)) {
                setPollingEnabled(false);
            }
        }
        return super.onStartCommand(intent, flags, startId);
    }

    @Override
    @Nullable
    public MediaLibrarySession onGetSession(MediaSession.ControllerInfo controllerInfo) {
        setPollingEnabled(true);
        return mediaLibrarySession;
    }

    private void setPollingEnabled(boolean enabled) {
        pollingEnabled = enabled;
        if (!enabled) {
            mainHandler.post(() -> {
                if (player != null && player.isPlaying()) player.pause();
            });
        }
    }

    private final class RadioPlayer extends ForwardingPlayer {
        RadioPlayer(Player wrappedPlayer) {
            super(wrappedPlayer);
        }

        @Override
        public Player.Commands getAvailableCommands() {
            Player.Commands commands = super.getAvailableCommands();
            if (radioMode == null) return commands;
            return commands.buildUpon()
                    .add(Player.COMMAND_SEEK_TO_NEXT)
                    .add(Player.COMMAND_SEEK_TO_NEXT_MEDIA_ITEM)
                    .build();
        }

        @Override
        public boolean isCommandAvailable(int command) {
            return getAvailableCommands().contains(command);
        }

        @Override
        public void seekToNext() {
            if (radioMode == null) super.seekToNext();
            else skipRadio();
        }

        @Override
        public void seekToNextMediaItem() {
            if (radioMode == null) super.seekToNextMediaItem();
            else skipRadio();
        }
    }

    private void refreshSessionPlayer() {
        if (mediaLibrarySession != null && player != null) {
            mediaLibrarySession.setPlayer(new RadioPlayer(player));
        }
    }

    private void skipRadio() {
        String mode = radioMode;
        if (mode == null || !pollingEnabled) return;
        io.execute(() -> {
            if (!mode.equals(radioMode) || !pollingEnabled) return;
            try {
                int stateVersion = playStateVersion.get();
                JSONObject response = postCommand(new JSONObject()
                        .put("sessionId", sessionId)
                        .put("action", mode)
                        .put("positionSeconds", sampledPositionSeconds)
                        .put("wasPlaying", sampledIsPlaying));
                acceptCommandResponse(response);
                applyPlaybackSnapshot(response, stateVersion);
            } catch (Exception exception) {
                logApiFailure("Could not skip the radio selection", exception);
            }
        });
    }

    // The session metadata carries a small cover for Android Auto; the phone notification gets the large one.
    private final class LargeArtworkNotificationProvider implements MediaNotification.Provider {
        private final MediaNotification.Provider delegate;

        LargeArtworkNotificationProvider(MediaNotification.Provider delegate) {
            this.delegate = delegate;
        }

        @Override
        public MediaNotification createNotification(
                MediaSession session,
                ImmutableList<CommandButton> customLayout,
                MediaNotification.ActionFactory actionFactory,
                MediaNotification.Provider.Callback onNotificationChangedCallback) {
            MediaNotification base = delegate.createNotification(
                    session, customLayout, actionFactory, onNotificationChangedCallback);
            Uri artworkUri = session.getPlayer().getMediaMetadata().artworkUri;
            if (artworkUri == null) return base;
            byte[] data = AlbumArtworkProvider.getArtwork(artworkUri);
            if (data == null) return base;
            Bitmap bitmap = BitmapFactory.decodeByteArray(data, 0, data.length);
            if (bitmap == null) return base;
            Notification notification = Notification.Builder.recoverBuilder(
                    AfterhoursMediaService.this, base.notification)
                    .setLargeIcon(bitmap)
                    .build();
            return new MediaNotification(base.notificationId, notification);
        }

        @Override
        public MediaNotification.Provider.NotificationChannelInfo getNotificationChannelInfo() {
            return delegate.getNotificationChannelInfo();
        }

        @Override
        public boolean handleCustomCommand(MediaSession session, String action, Bundle extras) {
            return delegate.handleCustomCommand(session, action, extras);
        }
    }

    private void showPlaybackNotification() {
        if (player == null || mediaLibrarySession == null) {
            return;
        }

        Intent launchIntent = new Intent(this, MainActivity.class)
                .setFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP | Intent.FLAG_ACTIVITY_CLEAR_TOP);
        PendingIntent contentIntent = PendingIntent.getActivity(
                this,
                0,
                launchIntent,
                PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        MediaMetadata metadata = player.getMediaMetadata();
        Notification notification = new NotificationCompat.Builder(this, NOTIFICATION_CHANNEL_ID)
                .setSmallIcon(R.drawable.ic_stat_music)
                .setContentTitle(metadata.title == null ? getString(R.string.app_name) : metadata.title)
                .setContentText(metadata.artist)
                .setContentIntent(contentIntent)
                .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
                .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                .setOngoing(true)
                .setOnlyAlertOnce(true)
                .setShowWhen(false)
                .setStyle(new MediaStyleNotificationHelper.MediaStyle(mediaLibrarySession))
                .build();
        startForeground(NOTIFICATION_ID, notification);
    }

    @Override
    public void onDestroy() {
        if (pollingEnabled) {
            try {
                io.execute(this::leavePlaybackSession);
            } catch (RuntimeException exception) {
                Log.w(TAG, "Could not queue Android media session cleanup.", exception);
            }
        }
        mainHandler.removeCallbacks(samplePlayerState);
        poller.shutdownNow();
        io.shutdown();
        artworkExecutor.shutdownNow();
        if (mediaLibrarySession != null) {
            mediaLibrarySession.release();
            mediaLibrarySession = null;
        }
        if (player != null) {
            player.removeListener(playerListener);
            player.release();
            player = null;
        }
        super.onDestroy();
    }

    private List<MediaItem> browseRoot() {
        List<MediaItem> items = new ArrayList<>();
        items.add(folder(PLAYLISTS_ID, "Playlists", MediaMetadata.MEDIA_TYPE_FOLDER_PLAYLISTS));
        items.add(folder(ALBUMS_ID, "Albums", MediaMetadata.MEDIA_TYPE_FOLDER_ALBUMS));
        items.add(folder(ARTISTS_ID, "Artists", MediaMetadata.MEDIA_TYPE_FOLDER_ARTISTS));
        items.add(folder(SONGS_ID, "Songs", MediaMetadata.MEDIA_TYPE_FOLDER_MIXED));
        return items;
    }

    private List<MediaItem> browseSongCategories() {
        List<MediaItem> items = new ArrayList<>();
        items.add(category("all", "All tracks"));
        items.add(category("recent", "Recently played"));
        items.add(category("progress", "Continue listening"));
        return items;
    }

    private MediaItem folder(String id, String title, int mediaType) {
        return new MediaItem.Builder()
                .setMediaId(id)
                .setMediaMetadata(new MediaMetadata.Builder()
                        .setTitle(title)
                        .setIsBrowsable(true)
                        .setIsPlayable(false)
                        .setMediaType(mediaType)
                        .build())
                .build();
    }

    private MediaItem category(String status, String title) {
        return folder(TRACKS_PREFIX + status, title, MediaMetadata.MEDIA_TYPE_PLAYLIST);
    }

    @Nullable
    private List<MediaItem> browseChildren(String parentId, int page, int pageSize) throws Exception {
        if (ROOT_ID.equals(parentId)) return browseRoot();
        if (SONGS_ID.equals(parentId)) return browseSongCategories();
        if (PLAYLISTS_ID.equals(parentId)) return browsePlaylists();
        if (ALBUMS_ID.equals(parentId)) return browseAlbums(page, pageSize, null);
        if (ARTISTS_ID.equals(parentId)) return browseArtists(page, pageSize, null);
        if (parentId.startsWith(TRACKS_PREFIX)) {
            return browseTracks(parentId.substring(TRACKS_PREFIX.length()), page, pageSize, null);
        }
        if (parentId.startsWith(ALBUM_PREFIX)) {
            String[] parts = parentId.substring(ALBUM_PREFIX.length()).split("\\|", 2);
            if (parts.length != 2) return null;
            return trackItems(requestArray("/api/library/albums/tracks?artist=" + parts[0] + "&album=" + parts[1]));
        }
        if (parentId.startsWith(ARTIST_PREFIX)) {
            return trackItems(requestArray(
                    "/api/library/artists/tracks?artist=" + parentId.substring(ARTIST_PREFIX.length())));
        }
        if (parentId.startsWith(PLAYLIST_PREFIX)) {
            JSONObject playlist = requestJson(
                    "/api/playlists/" + URLEncoder.encode(parentId.substring(PLAYLIST_PREFIX.length()), "UTF-8"),
                    null, null);
            JSONArray tracks = playlist.optJSONArray("tracks");
            // Dynamic playlists stay empty until first used; opening one in the car fills it.
            if (playlist.optBoolean("isDynamic") && (tracks == null || tracks.length() == 0)) {
                tracks = requestJson(
                        "/api/playlists/" + playlist.getInt("id") + "/resolve",
                        new JSONObject(), csrfToken()).optJSONArray("tracks");
            }
            return trackItems(tracks);
        }
        return null;
    }

    private List<MediaItem> browsePlaylists() throws Exception {
        List<MediaItem> items = new ArrayList<>();
        items.add(actionItem("radio-album", "Album radio", "Keep playing random albums."));
        items.add(actionItem("radio-track", "Track radio", "Keep playing random tracks."));
        items.add(actionItem("random-albums", "Random albums", "Queue up to 10 random albums."));
        items.add(actionItem("random-tracks", "Random tracks", "Queue up to 100 random tracks."));
        JSONArray playlists = requestArray("/api/playlists/");
        List<String> artwork = new ArrayList<>();
        for (int index = 0; index < playlists.length(); index++) {
            JSONArray tracks = playlists.getJSONObject(index).optJSONArray("tracks");
            artwork.add(tracks != null && tracks.length() > 0
                    ? artworkUrl(tracks.getJSONObject(0).optString("coverUrl"), "tile") : null);
        }
        prefetchArtwork(artwork);
        for (int index = 0; index < playlists.length(); index++) {
            JSONObject playlist = playlists.getJSONObject(index);
            JSONArray tracks = playlist.optJSONArray("tracks");
            int count = tracks == null ? 0 : tracks.length();
            MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                    .setTitle(playlist.optString("name", "Playlist"))
                    .setSubtitle(count == 0 && playlist.optBoolean("isDynamic")
                            ? "Dynamic playlist"
                            : count + (count == 1 ? " track" : " tracks"))
                    .setIsBrowsable(true)
                    .setIsPlayable(false)
                    .setMediaType(MediaMetadata.MEDIA_TYPE_PLAYLIST);
            applyArtwork(metadata, artwork.get(index));
            items.add(new MediaItem.Builder()
                    .setMediaId(PLAYLIST_PREFIX + playlist.getInt("id"))
                    .setMediaMetadata(metadata.build())
                    .build());
        }
        return items;
    }

    private MediaItem actionItem(String action, String title, String subtitle) {
        return new MediaItem.Builder()
                .setMediaId(ACTION_PREFIX + action)
                .setMediaMetadata(new MediaMetadata.Builder()
                        .setTitle(title)
                        .setSubtitle(subtitle)
                        .setIsBrowsable(false)
                        .setIsPlayable(true)
                        .setMediaType(MediaMetadata.MEDIA_TYPE_RADIO_STATION)
                        .build())
                .build();
    }

    private List<MediaItem> browseAlbums(int page, int pageSize, @Nullable String query) throws Exception {
        return wrapSummary(summaryItems("/api/library/albums/page", query, page, pageSize), true);
    }

    private List<MediaItem> browseArtists(int page, int pageSize, @Nullable String query) throws Exception {
        return wrapSummary(summaryItems("/api/library/artists/page", query, page, pageSize), false);
    }

    // Android Auto often asks for an unbounded page, so collect several server pages in that case.
    private JSONArray summaryItems(String endpoint, @Nullable String query, int page, int pageSize)
            throws Exception {
        if (pageSize <= UNBOUNDED_PAGE_SIZE) {
            return pagedItems(endpoint, query, Math.max(1, page + 1), Math.max(1, pageSize));
        }
        JSONArray combined = new JSONArray();
        for (int serverPage = 1; combined.length() < UNBOUNDED_LIST_LIMIT; serverPage++) {
            JSONArray items = pagedItems(endpoint, query, serverPage, 100);
            for (int index = 0; index < items.length(); index++) {
                combined.put(items.get(index));
            }
            if (items.length() < 100) break;
        }
        return combined;
    }

    private JSONArray pagedItems(String endpoint, @Nullable String query, int page, int pageSize)
            throws Exception {
        StringBuilder path = new StringBuilder(endpoint)
                .append("?page=").append(page)
                .append("&pageSize=").append(pageSize);
        if (query != null && !query.trim().isEmpty()) {
            path.append("&query=").append(URLEncoder.encode(query.trim(), "UTF-8"));
        }
        JSONArray items = requestJson(path.toString(), null, null).optJSONArray("items");
        return items == null ? new JSONArray() : items;
    }

    private List<MediaItem> searchLibrary(String query, int page, int pageSize) throws Exception {
        List<MediaItem> results = new ArrayList<>();
        if (page == 0) {
            JSONArray albums = pagedItems("/api/library/albums/page", query, 1, 10);
            JSONArray artists = pagedItems("/api/library/artists/page", query, 1, 10);
            results.addAll(wrapSummary(albums, true));
            results.addAll(wrapSummary(artists, false));
        }
        results.addAll(browseTracks("all", page, Math.min(pageSize, 50), query));
        return results;
    }

    private List<MediaItem> wrapSummary(JSONArray summaries, boolean albums) throws Exception {
        List<MediaItem> items = new ArrayList<>();
        List<String> artwork = new ArrayList<>();
        for (int index = 0; index < summaries.length(); index++) {
            artwork.add(artworkUrl(summaries.getJSONObject(index).optString("coverUrl"), "tile"));
        }
        prefetchArtwork(artwork);
        for (int index = 0; index < summaries.length(); index++) {
            JSONObject summary = summaries.getJSONObject(index);
            String artist = summary.optString("artist", "");
            String title = albums ? summary.optString("album", "Unknown album") : artist;
            MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                    .setTitle(title)
                    .setArtist(artist)
                    .setSubtitle(albums ? artist : null)
                    .setIsBrowsable(true)
                    .setIsPlayable(false)
                    .setMediaType(albums ? MediaMetadata.MEDIA_TYPE_ALBUM : MediaMetadata.MEDIA_TYPE_ARTIST);
            applyArtwork(metadata, artwork.get(index));
            String id = albums
                    ? ALBUM_PREFIX + URLEncoder.encode(artist, "UTF-8") + "|"
                            + URLEncoder.encode(summary.optString("album", ""), "UTF-8")
                    : ARTIST_PREFIX + URLEncoder.encode(artist, "UTF-8");
            items.add(new MediaItem.Builder().setMediaId(id).setMediaMetadata(metadata.build()).build());
        }
        return items;
    }

    private List<MediaItem> browseTracks(String status, int page, int pageSize, @Nullable String query)
            throws Exception {
        JSONArray tracks = browseTrackPage(status, page, pageSize, query).optJSONArray("items");
        if (tracks == null) {
            throw new IOException("The music API returned no track list.");
        }
        return trackItems(tracks);
    }

    private List<MediaItem> trackItems(@Nullable JSONArray tracks) throws Exception {
        if (tracks == null) {
            throw new IOException("The music API returned no track list.");
        }
        List<String> artwork = new ArrayList<>(tracks.length());
        for (int index = 0; index < tracks.length(); index++) {
            artwork.add(artworkUrl(tracks.getJSONObject(index).optString("coverUrl"), "tile"));
        }
        prefetchArtwork(artwork);
        List<MediaItem> items = new ArrayList<>(tracks.length());
        for (int index = 0; index < tracks.length(); index++) {
            MediaItem item = toMediaItem(tracks.getJSONObject(index), "tile");
            items.add(item);
            rememberTrack(item);
        }
        lastTrackListing = items;
        return items;
    }

    private void rememberTrack(MediaItem item) {
        if (knownTracks.size() > 5000) knownTracks.clear();
        knownTracks.put(item.mediaId, item);
    }

    private JSONObject browseTrackPage(String status, int page, int pageSize, @Nullable String query)
            throws Exception {
        int boundedPageSize = Math.max(1, Math.min(pageSize, 200));
        StringBuilder path = new StringBuilder("/api/playback/browse?page=")
                .append(Math.max(1, page + 1))
                .append("&pageSize=")
                .append(boundedPageSize)
                .append("&status=")
                .append(URLEncoder.encode(status, StandardCharsets.UTF_8));
        if (query != null && !query.trim().isEmpty()) {
            path.append("&query=").append(URLEncoder.encode(query.trim(), StandardCharsets.UTF_8));
        }
        return requestJson(path.toString(), null, null);
    }

    private MediaItem toMediaItem(JSONObject track) throws JSONException {
        return toMediaItem(track, "large");
    }

    private MediaItem toMediaItem(JSONObject track, String artworkVariant) throws JSONException {
        String streamPath = track.getString("streamUrl");
        Uri streamUri = Uri.parse(apiBase + streamPath);
        MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                .setTitle(track.optString("title", "Unknown track"))
                .setArtist(track.optString("artist", ""))
                .setAlbumTitle(track.optString("album", ""))
                .setIsBrowsable(false)
                .setIsPlayable(true)
                .setMediaType(MediaMetadata.MEDIA_TYPE_MUSIC);
        applyArtwork(metadata, artworkUrl(track.optString("coverUrl"), artworkVariant));
        double durationSeconds = track.optDouble("durationSeconds", 0);
        if (durationSeconds > 0) {
            metadata.setDurationMs((long) (durationSeconds * 1000));
        }
        return new MediaItem.Builder()
                .setMediaId(String.valueOf(track.getInt("id")))
                .setUri(streamUri)
                .setMediaMetadata(metadata.build())
                .build();
    }

    @Nullable
    private String artworkUrl(@Nullable String coverUrl, String variant) {
        if (coverUrl == null || coverUrl.isEmpty()) {
            return null;
        }
        String[] parts = coverUrl.split("\\?", 2);
        StringBuilder query = new StringBuilder();
        if (parts.length == 2) {
            for (String pair : parts[1].split("&")) {
                if (!pair.isEmpty() && !pair.startsWith("variant=")) {
                    query.append(pair).append('&');
                }
            }
        }
        return apiBase + parts[0] + "?" + query + "variant=" + variant;
    }

    // Android Auto cannot send the sign-in cookie, so cached image bytes travel with the metadata.
    private void applyArtwork(MediaMetadata.Builder metadata, @Nullable String url) {
        if (url == null) {
            return;
        }
        byte[] data = artworkCache.get(url);
        if (data != null) {
            metadata.setArtworkUri(AlbumArtworkProvider.registerArtwork(url, data));
            metadata.setArtworkData(data, MediaMetadata.PICTURE_TYPE_FRONT_COVER);
        }
    }

    // Load the current and neighbouring covers up front so the lock screen never shows an empty picture.
    private void prefetchQueueArtwork(JSONArray queueJson, int currentIndex, @Nullable JSONObject suggestion) {
        List<String> urls = new ArrayList<>();
        if (suggestion != null) {
            addQueueArtworkUrls(urls, suggestion);
        }
        int center = Math.max(0, currentIndex);
        for (int index = Math.max(0, center - 1); index <= Math.min(queueJson.length() - 1, center + 2); index++) {
            JSONObject track = queueJson.optJSONObject(index);
            if (track != null) {
                addQueueArtworkUrls(urls, track);
            }
        }
        prefetchArtwork(urls);
    }

    // Prefetch both browse-sized and playback-sized covers before installing a new queue.
    private void addQueueArtworkUrls(List<String> urls, JSONObject track) {
        String coverUrl = track.optString("coverUrl");
        urls.add(artworkUrl(coverUrl, "tile"));
        urls.add(artworkUrl(coverUrl, "large"));
    }

    private void prefetchArtwork(Collection<String> urls) {
        List<Callable<Void>> downloads = new ArrayList<>();
        for (String url : new java.util.LinkedHashSet<>(urls)) {
            if (url != null && artworkCache.get(url) == null && !missingArtwork.contains(url)) {
                downloads.add(() -> {
                    downloadArtwork(url);
                    return null;
                });
            }
        }
        if (downloads.isEmpty()) {
            return;
        }
        try {
            artworkExecutor.invokeAll(downloads, 20, TimeUnit.SECONDS);
        } catch (InterruptedException exception) {
            Thread.currentThread().interrupt();
        }
    }

    private void downloadArtwork(String url) {
        for (int attempt = 0; attempt < 3 && artworkCache.get(url) == null && !missingArtwork.contains(url); attempt++) {
            downloadArtworkOnce(url);
        }
    }

    private void downloadArtworkOnce(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url).openConnection();
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(15000);
            String cookie = CookieManager.getInstance().getCookie(url);
            if (cookie != null && !cookie.isEmpty()) {
                connection.setRequestProperty("Cookie", cookie);
            }
            if (connection.getResponseCode() != 200) {
                markArtworkMissing(url);
                return;
            }
            java.io.ByteArrayOutputStream output = new java.io.ByteArrayOutputStream();
            byte[] buffer = new byte[16 * 1024];
            try (InputStream input = connection.getInputStream()) {
                int read;
                while ((read = input.read(buffer)) != -1) {
                    output.write(buffer, 0, read);
                    if (output.size() > MAX_ARTWORK_BYTES) {
                        markArtworkMissing(url);
                        return;
                    }
                }
            }
            artworkCache.put(url, output.toByteArray());
        } catch (IOException exception) {
            Log.w(TAG, "Could not download cover art.", exception);
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private void markArtworkMissing(String url) {
        if (missingArtwork.size() > 5000) missingArtwork.clear();
        missingArtwork.add(url);
    }

    private MediaItem resolveTrack(MediaItem requested) throws Exception {
        if (requested.localConfiguration != null) {
            return requested;
        }
        MediaItem known = knownTracks.get(requested.mediaId);
        if (known != null) {
            return known;
        }
        int trackId;
        try {
            trackId = Integer.parseInt(requested.mediaId);
        } catch (NumberFormatException exception) {
            throw new IOException("Unsupported media item " + requested.mediaId, exception);
        }
        JSONArray albumTracks = requestArray("/api/library/albums/by-track/" + trackId + "/tracks");
        for (int index = 0; index < albumTracks.length(); index++) {
            JSONObject track = albumTracks.getJSONObject(index);
            if (track.getInt("id") == trackId) {
                MediaItem item = toMediaItem(track, "large");
                rememberTrack(item);
                return item;
            }
        }
        throw new IOException("Track " + trackId + " is no longer available.");
    }

    private MediaSession.MediaItemsWithStartPosition resolveMediaItems(
            List<MediaItem> requested, int startIndex, long startPositionMs) throws Exception {
        if (requested.size() == 1) {
            String id = requested.get(0).mediaId;
            if (id.startsWith(ACTION_PREFIX)) {
                return startServerAction(id.substring(ACTION_PREFIX.length()));
            }
            List<MediaItem> listing = lastTrackListing;
            for (int index = 0; index < listing.size() && listing.size() > 1; index++) {
                if (listing.get(index).mediaId.equals(id)) {
                    List<MediaItem> playbackListing = new ArrayList<>(listing.size());
                    for (MediaItem item : listing) {
                        playbackListing.add(withArtworkVariant(item, "large"));
                    }
                    return new MediaSession.MediaItemsWithStartPosition(
                            playbackListing, index, startPositionMs);
                }
            }
        }
        List<MediaItem> resolved = new ArrayList<>(requested.size());
        for (MediaItem item : requested) {
            resolved.add(resolveTrack(item));
        }
        return new MediaSession.MediaItemsWithStartPosition(resolved, startIndex, startPositionMs);
    }

    private MediaItem withArtworkVariant(MediaItem item, String variant) {
        MediaMetadata.Builder metadata = item.mediaMetadata.buildUpon();
        Uri artworkUri = item.mediaMetadata.artworkUri;
        if (artworkUri != null) {
            String uriText = artworkUri.toString();
            if (uriText.startsWith(apiBase)) {
                applyArtwork(metadata, artworkUrl(uriText.substring(apiBase.length()), variant));
            }
        }
        return new MediaItem.Builder()
                .setMediaId(item.mediaId)
                .setUri(item.localConfiguration.uri)
                .setMediaMetadata(metadata.build())
                .build();
    }

    private MediaSession.MediaItemsWithStartPosition startServerAction(String action) throws Exception {
        JSONObject response = postCommand(new JSONObject()
                .put("sessionId", sessionId)
                .put("action", action));
        acceptCommandResponse(response);
        JSONArray queueJson = response.optJSONArray("queue");
        if (queueJson == null || queueJson.length() == 0) {
            throw new IOException("The music server returned an empty queue.");
        }
        prefetchQueueArtwork(queueJson, response.optInt("currentIndex", 0), null);
        List<MediaItem> queue = new ArrayList<>(queueJson.length());
        List<Integer> queueIds = new ArrayList<>(queueJson.length());
        for (int index = 0; index < queueJson.length(); index++) {
            JSONObject track = queueJson.getJSONObject(index);
            queue.add(toMediaItem(track));
            queueIds.add(track.getInt("id"));
        }
        int currentIndex = Math.max(0, Math.min(response.optInt("currentIndex", 0), queue.size() - 1));
        appliedQueue = queueIds;
        appliedCurrentIndex = currentIndex;
        appliedPositionRevision = positionRevision;
        suppressTransitionUntil = System.currentTimeMillis() + 5000;
        return new MediaSession.MediaItemsWithStartPosition(queue, currentIndex, 0);
    }

    private void pollPlayback() {
        if (!pollingEnabled) return;
        try {
            int stateVersion = playStateVersion.get();
            boolean transferStopped = transferTargetSessionId != null
                    && !sessionId.equals(transferTargetSessionId)
                    && !sampledIsPlaying;
            JSONObject request = new JSONObject()
                    .put("sessionId", sessionId)
                    .put("deviceName", "Android Auto")
                    .put("deviceType", "android-auto")
                    .put("revision", revision)
                    .put("positionSeconds", sampledPositionSeconds)
                    .put("isPlaying", sampledIsPlaying)
                    .put("transferStopped", transferStopped)
                    .put("playId", playId);
            JSONObject snapshot = requestJson("/api/playback/poll", request, csrfToken());
            acceptCommandResponse(snapshot);
            applyPlaybackSnapshot(snapshot, stateVersion);
        } catch (Exception exception) {
            logApiFailure("Android Auto could not synchronize playback; sign in on the phone and check the server connection", exception);
        }
    }

    private void applyPlaybackSnapshot(JSONObject snapshot, int stateVersion) throws Exception {
        if (!pollingEnabled) return;
        if (!sessionId.equals(ownerSessionId)) {
            mainHandler.post(() -> {
                if (pollingEnabled && player != null && player.isPlaying()) player.pause();
            });
            return;
        }

        JSONArray queueJson = snapshot.optJSONArray("queue");
        if (queueJson == null || queueJson.length() == 0) {
            return;
        }
        int currentIndex = snapshot.optInt("currentIndex", -1);
        JSONObject suggestion = snapshot.optJSONObject("suggestedTrack");
        prefetchQueueArtwork(queueJson, currentIndex, suggestion);
        List<MediaItem> queue = new ArrayList<>(queueJson.length());
        List<Integer> queueIds = new ArrayList<>(queueJson.length());
        for (int index = 0; index < queueJson.length(); index++) {
            JSONObject track = queueJson.getJSONObject(index);
            queue.add(toMediaItem(track));
            queueIds.add(track.getInt("id"));
        }
        if (suggestion != null) {
            // A smart-shuffle suggestion is playing instead of the queued track.
            queue = new ArrayList<>(java.util.Collections.singletonList(toMediaItem(suggestion)));
            queueIds = new ArrayList<>(java.util.Collections.singletonList(suggestion.getInt("id")));
            currentIndex = 0;
        }
        if (currentIndex < 0 || currentIndex >= queue.size()) {
            return;
        }
        double positionSeconds = Math.max(0, snapshot.optDouble("positionSeconds", 0));
        boolean queueChanged = !queueIds.equals(appliedQueue) || currentIndex != appliedCurrentIndex;
        boolean positionChanged = positionRevision != appliedPositionRevision;
        boolean shouldPlay = snapshot.optBoolean("isPlaying")
                && snapshot.isNull("transferTargetSessionId");
        long snapshotPositionRevision = positionRevision;
        final List<MediaItem> appliedItems = queue;
        final List<Integer> appliedIds = queueIds;
        final int appliedIndex = currentIndex;
        mainHandler.post(() -> {
            if (!pollingEnabled || player == null) return;
            // The user paused or resumed on this device while the request was in flight.
            if (playStateVersion.get() != stateVersion) return;
            applyingSnapshot = true;
            suppressTransitionUntil = System.currentTimeMillis() + 1500;
            try {
                // The native player may already have advanced to this track on its own.
                boolean alreadyLoaded = player.getPlaybackState() != Player.STATE_IDLE
                        && player.getPlaybackState() != Player.STATE_ENDED
                        && player.getCurrentMediaItemIndex() == appliedIndex
                        && playerHolds(appliedIds);
                if (alreadyLoaded) updateArtwork(appliedItems);
                if (queueChanged) {
                    if (!alreadyLoaded) {
                        player.setMediaItems(appliedItems, appliedIndex, (long) (positionSeconds * 1000));
                        player.prepare();
                    }
                    appliedQueue = appliedIds;
                    appliedCurrentIndex = appliedIndex;
                } else if (positionChanged
                        && Math.abs(player.getCurrentPosition() / 1000.0 - positionSeconds) > 3) {
                    player.seekTo((long) (positionSeconds * 1000));
                }
                if (shouldPlay) {
                    player.play();
                } else {
                    player.pause();
                }
                desiredPlayWhenReady = shouldPlay;
                appliedPositionRevision = snapshotPositionRevision;
            } finally {
                applyingSnapshot = false;
            }
        });
    }

    private volatile long appliedPositionRevision = -1;

    // Loads covers around the selected track without changing what is playing.
    private void refreshQueueArtwork(@Nullable JSONObject response) throws Exception {
        JSONArray queueJson = response == null ? null : response.optJSONArray("queue");
        if (queueJson == null) return;
        int currentIndex = response.optInt("currentIndex", 0);
        prefetchQueueArtwork(queueJson, currentIndex, null);
        List<MediaItem> items = new ArrayList<>(queueJson.length());
        List<Integer> ids = new ArrayList<>(queueJson.length());
        for (int index = 0; index < queueJson.length(); index++) {
            JSONObject track = queueJson.getJSONObject(index);
            items.add(toMediaItem(track));
            ids.add(track.getInt("id"));
        }
        long snapshotPositionRevision = positionRevision;
        mainHandler.post(() -> {
            if (player == null || !playerHolds(ids)) return;
            appliedQueue = ids;
            appliedCurrentIndex = currentIndex;
            appliedPositionRevision = snapshotPositionRevision;
            applyingSnapshot = true;
            try {
                updateArtwork(items);
            } finally {
                applyingSnapshot = false;
            }
        });
    }

    private boolean playerHolds(List<Integer> trackIds) {
        if (player.getMediaItemCount() != trackIds.size()) return false;
        for (int index = 0; index < trackIds.size(); index++) {
            if (!player.getMediaItemAt(index).mediaId.equals(String.valueOf(trackIds.get(index)))) {
                return false;
            }
        }
        return true;
    }

    // Replacing an item with the same stream only updates its metadata; playback continues.
    private void updateArtwork(List<MediaItem> items) {
        for (int index = 0; index < items.size(); index++) {
            if (player.getMediaItemAt(index).mediaMetadata.artworkData == null
                    && items.get(index).mediaMetadata.artworkData != null) {
                player.replaceMediaItem(index, items.get(index));
            }
        }
    }

    // Posts a playback command and retries once after refreshing a stale revision.
    private JSONObject postCommand(JSONObject command) throws Exception {
        for (int attempt = 0; ; attempt++) {
            command.put("revision", revision);
            try {
                return requestJson("/api/playback/command", command, csrfToken());
            } catch (HttpStatusException exception) {
                if (exception.status != 409 || attempt >= 1) {
                    throw exception;
                }
                pollPlayback();
            }
        }
    }

    @Nullable
    private JSONObject sendPlayCommand(List<Integer> selectedTrackIds, int currentIndex, double positionSeconds, boolean wasPlaying)
            throws Exception {
        if (selectedTrackIds.isEmpty() || currentIndex < 0 || currentIndex >= selectedTrackIds.size()) {
            return null;
        }
        JSONArray trackIds = new JSONArray();
        for (int trackId : selectedTrackIds) {
            trackIds.put(trackId);
        }
        JSONObject command = new JSONObject()
                .put("sessionId", sessionId)
                .put("action", "play")
                .put("trackIds", trackIds)
                .put("index", currentIndex)
                .put("positionSeconds", positionSeconds)
                .put("wasPlaying", wasPlaying);
        JSONObject response = postCommand(command);
        acceptCommandResponse(response);
        return response;
    }

    private JSONObject sendEndedCommand() throws Exception {
        endedPending = false;
        JSONObject command = new JSONObject()
                .put("sessionId", sessionId)
                .put("action", "ended")
                .put("expectedPlayId", playId);
        JSONObject response = postCommand(command);
        acceptCommandResponse(response);
        return response;
    }

    // Advances the server queue when the native player runs out of items, e.g. in radio mode.
    private void handleEnded() {
        if (!endedPending || !pollingEnabled) return;
        try {
            int stateVersion = playStateVersion.get();
            endedPending = false;
            JSONObject response = postCommand(new JSONObject()
                    .put("sessionId", sessionId)
                    .put("action", "ended")
                    .put("positionSeconds", sampledPositionSeconds)
                    .put("expectedPlayId", playId));
            acceptCommandResponse(response);
            applyPlaybackSnapshot(response, stateVersion);
        } catch (HttpStatusException exception) {
            if (exception.status != 409) {
                endedPending = true;
            }
            logApiFailure("Could not advance after the finished track", exception);
        } catch (Exception exception) {
            endedPending = true;
            logApiFailure("Could not advance after the finished track", exception);
        }
    }

    // Reports a pause or resume from the phone, notification or car so the server does not undo it.
    private void syncPlayState() {
        if (!pollingEnabled || !sessionId.equals(ownerSessionId)) return;
        boolean desired = desiredPlayWhenReady;
        if (desired == serverIsPlaying) return;
        try {
            JSONObject response = postCommand(new JSONObject()
                    .put("sessionId", sessionId)
                    .put("action", "toggle")
                    .put("positionSeconds", sampledPositionSeconds)
                    .put("wasPlaying", sampledIsPlaying));
            acceptCommandResponse(response);
        } catch (Exception exception) {
            logApiFailure("Could not report the playback state to the music server", exception);
        }
    }

    private void acceptCommandResponse(JSONObject response) {
        revision = response.optLong("revision", revision);
        positionRevision = response.optLong("positionRevision", positionRevision);
        playId = response.optString("playId", playId);
        ownerSessionId = nullableString(response, "ownerSessionId");
        transferTargetSessionId = nullableString(response, "transferTargetSessionId");
        serverIsPlaying = response.optBoolean("isPlaying", serverIsPlaying);
        String newRadioMode = nullableString(response, "radioMode");
        if (!java.util.Objects.equals(radioMode, newRadioMode)) {
            radioMode = newRadioMode;
            mainHandler.post(this::refreshSessionPlayer);
        }
    }

    private void leavePlaybackSession() {
        try {
            JSONObject command = new JSONObject()
                    .put("sessionId", sessionId)
                    .put("action", "leave")
                    .put("positionSeconds", sampledPositionSeconds)
                    .put("wasPlaying", sampledIsPlaying);
            postCommand(command);
        } catch (Exception exception) {
            Log.w(TAG, "Could not release the Android Auto playback session.", exception);
        }
    }

    private String csrfToken() throws Exception {
        if (csrfToken == null || System.currentTimeMillis() - csrfFetchedAt > CSRF_REFRESH_MILLIS) {
            JSONObject csrf = requestJson("/api/auth/csrf", null, null);
            csrfToken = csrf.getString("token");
            csrfFetchedAt = System.currentTimeMillis();
        }
        return csrfToken;
    }

    private JSONObject requestJson(String path, @Nullable JSONObject body, @Nullable String requestToken)
            throws Exception {
        URL url = new URL(apiBase + path);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setConnectTimeout(10000);
        connection.setReadTimeout(15000);
        connection.setRequestProperty("Accept", "application/json");
        String cookie = CookieManager.getInstance().getCookie(url.toString());
        if (cookie != null && !cookie.isEmpty()) {
            connection.setRequestProperty("Cookie", cookie);
        }
        if (body != null) {
            connection.setRequestMethod("POST");
            connection.setDoOutput(true);
            connection.setRequestProperty("Content-Type", "application/json");
            if (requestToken == null || requestToken.isEmpty()) {
                throw new IOException("A CSRF token is required for playback commands.");
            }
            connection.setRequestProperty("X-CSRF-TOKEN", requestToken);
            byte[] content = body.toString().getBytes(StandardCharsets.UTF_8);
            try (OutputStream output = connection.getOutputStream()) {
                output.write(content);
            }
        }

        try {
            int status = connection.getResponseCode();
            storeResponseCookies(url.toString(), connection.getHeaderFields());
            InputStream responseStream = status >= 400 ? connection.getErrorStream() : connection.getInputStream();
            String responseBody = readBody(responseStream);
            if (status < 200 || status >= 300) {
                if (body != null && (status == 400 || status == 401 || status == 403)) {
                    csrfToken = null;
                }
                throw new HttpStatusException(status);
            }
            if (responseBody.isEmpty()) {
                return new JSONObject();
            }
            return new JSONObject(responseBody);
        } finally {
            connection.disconnect();
        }
    }

    private JSONArray requestArray(String path) throws Exception {
        URL url = new URL(apiBase + path);
        HttpURLConnection connection = (HttpURLConnection) url.openConnection();
        connection.setConnectTimeout(10000);
        connection.setReadTimeout(15000);
        connection.setRequestProperty("Accept", "application/json");
        String cookie = CookieManager.getInstance().getCookie(url.toString());
        if (cookie != null && !cookie.isEmpty()) {
            connection.setRequestProperty("Cookie", cookie);
        }
        try {
            int status = connection.getResponseCode();
            if (status < 200 || status >= 300) {
                throw new HttpStatusException(status);
            }
            return new JSONArray(readBody(connection.getInputStream()));
        } finally {
            connection.disconnect();
        }
    }

    private static final class HttpStatusException extends IOException {
        final int status;

        HttpStatusException(int status) {
            super("Music API request failed with HTTP " + status + ".");
            this.status = status;
        }
    }
    private void storeResponseCookies(String url, Map<String, List<String>> headers) throws InterruptedException {
        for (Map.Entry<String, List<String>> header : headers.entrySet()) {
            if (header.getKey() == null || !header.getKey().equalsIgnoreCase("Set-Cookie")) {
                continue;
            }
            for (String cookie : header.getValue()) {
                CountDownLatch saved = new CountDownLatch(1);
                CookieManager.getInstance().setCookie(url, cookie, ignored -> saved.countDown());
                if (!saved.await(3, TimeUnit.SECONDS)) {
                    throw new InterruptedException("Timed out saving the music server session cookie.");
                }
            }
        }
        CookieManager.getInstance().flush();
    }

    private Map<String, String> cookieHeaders() {
        String cookie = CookieManager.getInstance().getCookie(apiBase);
        return cookie == null || cookie.isEmpty() ? java.util.Collections.emptyMap()
                : java.util.Collections.singletonMap("Cookie", cookie);
    }

    private String readBody(@Nullable InputStream stream) throws IOException {
        if (stream == null) {
            return "";
        }
        StringBuilder body = new StringBuilder();
        try (BufferedReader reader = new BufferedReader(new InputStreamReader(stream, StandardCharsets.UTF_8))) {
            String line;
            while ((line = reader.readLine()) != null) {
                body.append(line);
            }
        }
        return body.toString();
    }

    @Nullable
    private String nullableString(JSONObject object, String key) {
        return object.isNull(key) ? null : object.optString(key, null);
    }

    private void logApiFailure(String message, Exception exception) {
        long now = System.currentTimeMillis();
        if (now - lastPollErrorLog > 30000) {
            lastPollErrorLog = now;
            Log.e(TAG, message, exception);
        }
    }
}
