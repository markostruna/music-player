package com.markostruna.afterhours;

import android.net.Uri;
import android.content.Intent;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.os.Handler;
import android.os.Looper;
import android.util.Log;
import android.webkit.CookieManager;

import androidx.annotation.Nullable;
import androidx.core.app.NotificationCompat;
import androidx.media3.common.C;
import androidx.media3.common.MediaItem;
import androidx.media3.common.MediaMetadata;
import androidx.media3.common.Player;
import androidx.media3.datasource.DataSource;
import androidx.media3.datasource.DefaultDataSource;
import androidx.media3.datasource.DefaultHttpDataSource;
import androidx.media3.exoplayer.ExoPlayer;
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory;
import androidx.media3.session.DefaultMediaNotificationProvider;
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
import java.net.URLEncoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

public final class AfterhoursMediaService extends MediaLibraryService {
    private static final String TAG = "AfterhoursMedia";
    private static final String ROOT_ID = "root";
    private static final String TRACKS_PREFIX = "tracks:";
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
        public void onIsPlayingChanged(boolean isPlaying) {
            if (isPlaying) showPlaybackNotification();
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
            io.execute(() -> {
                try {
                    if (reason == Player.MEDIA_ITEM_TRANSITION_REASON_AUTO) {
                        sendEndedCommand();
                    } else {
                        sendPlayCommand(trackIds, currentIndex, positionSeconds, wasPlaying);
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
                    List<MediaItem> children;
                    if (ROOT_ID.equals(parentId)) {
                        children = browseCategories();
                    } else if (parentId.startsWith(TRACKS_PREFIX)) {
                        children = browseTracks(
                                parentId.substring(TRACKS_PREFIX.length()),
                                page,
                                pageSize,
                                null);
                    } else {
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
                    List<MediaItem> tracks = browseTracks("all", page, pageSize, query);
                    result.set(LibraryResult.ofItemList(ImmutableList.copyOf(tracks), params));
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
                    int count = browseTrackPage("all", 0, 1, query).optInt("totalCount");
                    session.notifySearchResultChanged(browser, query, count, params);
                } catch (Exception exception) {
                    logApiFailure("Could not search the Android Auto library", exception);
                }
            });
            return Futures.immediateFuture(LibraryResult.ofVoid());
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
        setMediaNotificationProvider(notificationProvider);

        DataSource.Factory httpFactory = () -> new DefaultHttpDataSource.Factory()
                .setDefaultRequestProperties(cookieHeaders())
                .createDataSource();
        DataSource.Factory dataSourceFactory = new DefaultDataSource.Factory(this, httpFactory);
        player = new ExoPlayer.Builder(this)
                .setMediaSourceFactory(new DefaultMediaSourceFactory(dataSourceFactory))
                .build();
        player.setWakeMode(C.WAKE_MODE_LOCAL);
        player.setAudioAttributes(
                new androidx.media3.common.AudioAttributes.Builder()
                        .setUsage(C.USAGE_MEDIA)
                        .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
                        .build(),
                true);
        player.addListener(playerListener);
        mediaLibrarySession = new MediaLibrarySession.Builder(this, player, callback).build();
        mainHandler.post(samplePlayerState);
        poller.scheduleWithFixedDelay(() -> {
            if (!pollingEnabled) return;
            if (!pollPending.compareAndSet(false, true)) return;
            try {
                io.execute(() -> {
                    try {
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

    private List<MediaItem> browseCategories() {
        List<MediaItem> items = new ArrayList<>();
        items.add(category("all", "All tracks"));
        items.add(category("recent", "Recently played"));
        items.add(category("progress", "Continue listening"));
        return items;
    }

    private MediaItem category(String status, String title) {
        return new MediaItem.Builder()
                .setMediaId(TRACKS_PREFIX + status)
                .setMediaMetadata(new MediaMetadata.Builder()
                        .setTitle(title)
                        .setIsBrowsable(true)
                        .setIsPlayable(false)
                        .build())
                .build();
    }

    private List<MediaItem> browseTracks(String status, int page, int pageSize, @Nullable String query)
            throws Exception {
        JSONArray tracks = browseTrackPage(status, page, pageSize, query).optJSONArray("items");
        if (tracks == null) {
            throw new IOException("The music API returned no track list.");
        }
        List<MediaItem> items = new ArrayList<>(tracks.length());
        for (int index = 0; index < tracks.length(); index++) {
            items.add(toMediaItem(tracks.getJSONObject(index)));
        }
        return items;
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
        String streamPath = track.getString("streamUrl");
        Uri streamUri = Uri.parse(apiBase + streamPath);
        MediaMetadata.Builder metadata = new MediaMetadata.Builder()
                .setTitle(track.optString("title", "Unknown track"))
                .setArtist(track.optString("artist", ""))
                .setAlbumTitle(track.optString("album", ""))
                .setIsBrowsable(false)
                .setIsPlayable(true);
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

    private void pollPlayback() {
        if (!pollingEnabled) return;
        try {
            boolean transferStopped = transferTargetSessionId != null
                    && !sessionId.equals(transferTargetSessionId)
                    && !sampledIsPlaying;
            JSONObject request = new JSONObject()
                    .put("sessionId", sessionId)
                    .put("deviceName", "Afterhours Android Auto")
                    .put("revision", revision)
                    .put("positionSeconds", sampledPositionSeconds)
                    .put("isPlaying", sampledIsPlaying)
                    .put("transferStopped", transferStopped)
                    .put("playId", playId);
            JSONObject snapshot = requestJson("/api/playback/poll", request, csrfToken());
            revision = snapshot.optLong("revision", revision);
            positionRevision = snapshot.optLong("positionRevision", positionRevision);
            playId = snapshot.optString("playId", "");
            ownerSessionId = nullableString(snapshot, "ownerSessionId");
            transferTargetSessionId = nullableString(snapshot, "transferTargetSessionId");
            applyPlaybackSnapshot(snapshot);
        } catch (Exception exception) {
            logApiFailure("Android Auto could not synchronize playback; sign in on the phone and check the server connection", exception);
        }
    }

    private void applyPlaybackSnapshot(JSONObject snapshot) throws Exception {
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
        List<MediaItem> queue = new ArrayList<>(queueJson.length());
        List<Integer> queueIds = new ArrayList<>(queueJson.length());
        for (int index = 0; index < queueJson.length(); index++) {
            JSONObject track = queueJson.getJSONObject(index);
            queue.add(toMediaItem(track));
            queueIds.add(track.getInt("id"));
        }

        int currentIndex = snapshot.optInt("currentIndex", -1);
        if (currentIndex < 0 || currentIndex >= queue.size()) {
            return;
        }
        double positionSeconds = Math.max(0, snapshot.optDouble("positionSeconds", 0));
        boolean queueChanged = !queueIds.equals(appliedQueue) || currentIndex != appliedCurrentIndex;
        boolean positionChanged = positionRevision != appliedPositionRevision;
        boolean shouldPlay = snapshot.optBoolean("isPlaying");
        long snapshotPositionRevision = positionRevision;
        mainHandler.post(() -> {
            if (!pollingEnabled || player == null) return;
            applyingSnapshot = true;
            suppressTransitionUntil = System.currentTimeMillis() + 1500;
            try {
                if (queueChanged) {
                    player.setMediaItems(queue, currentIndex, (long) (positionSeconds * 1000));
                    player.prepare();
                    appliedQueue = queueIds;
                    appliedCurrentIndex = currentIndex;
                } else if (positionChanged
                        && Math.abs(player.getCurrentPosition() / 1000.0 - positionSeconds) > 3) {
                    player.seekTo((long) (positionSeconds * 1000));
                }
                if (shouldPlay) {
                    player.play();
                } else {
                    player.pause();
                }
                appliedPositionRevision = snapshotPositionRevision;
            } finally {
                applyingSnapshot = false;
            }
        });
    }

    private volatile long appliedPositionRevision = -1;

    private void sendPlayCommand(List<Integer> selectedTrackIds, int currentIndex, double positionSeconds, boolean wasPlaying)
            throws Exception {
        if (selectedTrackIds.isEmpty() || currentIndex < 0 || currentIndex >= selectedTrackIds.size()) {
            return;
        }
        JSONArray trackIds = new JSONArray();
        for (int trackId : selectedTrackIds) {
            trackIds.put(trackId);
        }
        JSONObject command = new JSONObject()
                .put("sessionId", sessionId)
                .put("revision", revision)
                .put("action", "play")
                .put("trackIds", trackIds)
                .put("index", currentIndex)
                .put("positionSeconds", positionSeconds)
                .put("wasPlaying", wasPlaying);
        JSONObject response = requestJson("/api/playback/command", command, csrfToken());
        acceptCommandResponse(response);
    }

    private void sendEndedCommand() throws Exception {
        JSONObject command = new JSONObject()
                .put("sessionId", sessionId)
                .put("revision", revision)
                .put("action", "ended")
                .put("expectedPlayId", playId);
        JSONObject response = requestJson("/api/playback/command", command, csrfToken());
        acceptCommandResponse(response);
    }

    private void acceptCommandResponse(JSONObject response) {
        revision = response.optLong("revision", revision);
        positionRevision = response.optLong("positionRevision", positionRevision);
        playId = response.optString("playId", playId);
        ownerSessionId = nullableString(response, "ownerSessionId");
        transferTargetSessionId = nullableString(response, "transferTargetSessionId");
    }

    private void leavePlaybackSession() {
        try {
            JSONObject command = new JSONObject()
                    .put("sessionId", sessionId)
                    .put("revision", revision)
                    .put("action", "leave")
                    .put("positionSeconds", sampledPositionSeconds)
                    .put("wasPlaying", sampledIsPlaying);
            requestJson("/api/playback/command", command, csrfToken());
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
                throw new IOException("Music API request failed with HTTP " + status + ".");
            }
            if (responseBody.isEmpty()) {
                return new JSONObject();
            }
            return new JSONObject(responseBody);
        } finally {
            connection.disconnect();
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
