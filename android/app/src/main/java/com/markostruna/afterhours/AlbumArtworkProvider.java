package com.markostruna.afterhours;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.database.Cursor;
import android.net.Uri;
import android.os.ParcelFileDescriptor;
import android.util.Log;

import androidx.annotation.NonNull;
import androidx.annotation.Nullable;
import android.util.LruCache;

import java.io.FileNotFoundException;
import java.io.IOException;
import java.security.MessageDigest;
import java.security.NoSuchAlgorithmException;

public final class AlbumArtworkProvider extends ContentProvider {
    private static final String TAG = "AfterhoursArtwork";
    private static final String AUTHORITY = BuildConfig.APPLICATION_ID + ".albumart";
    private static final int CACHE_BYTES = 24 * 1024 * 1024;
    private static final LruCache<String, byte[]> artworkCache =
            new LruCache<String, byte[]>(CACHE_BYTES) {
                @Override
                protected int sizeOf(String key, byte[] value) {
                    return value.length;
                }
            };

    @Override
    public boolean onCreate() {
        return true;
    }

    public static Uri registerArtwork(String sourceUrl, byte[] data) {
        String key = keyFor(sourceUrl);
        artworkCache.put(key, data);
        return new Uri.Builder()
                .scheme("content")
                .authority(AUTHORITY)
                .appendPath("art")
                .appendPath(key)
                .build();
    }

    @Nullable
    public static byte[] getArtwork(Uri uri) {
        String key = cacheKey(uri);
        return key == null ? null : artworkCache.get(key);
    }

    @Nullable
    @Override
    public ParcelFileDescriptor openFile(@NonNull Uri uri, @NonNull String mode)
            throws FileNotFoundException {
        String key = cacheKey(uri);
        byte[] data = "r".equals(mode) && key != null ? artworkCache.get(key) : null;
        if (data == null) {
            throw new FileNotFoundException("Album artwork is unavailable.");
        }

        try {
            ParcelFileDescriptor[] pipe = ParcelFileDescriptor.createPipe();
            Thread writer = new Thread(() -> {
                try (ParcelFileDescriptor.AutoCloseOutputStream output =
                             new ParcelFileDescriptor.AutoCloseOutputStream(pipe[1])) {
                    output.write(data);
                } catch (IOException exception) {
                    Log.w(TAG, "Could not serve album artwork.", exception);
                }
            }, "Afterhours-artwork");
            writer.setDaemon(true);
            writer.start();
            return pipe[0];
        } catch (IOException exception) {
            FileNotFoundException failure = new FileNotFoundException("Could not open album artwork.");
            failure.initCause(exception);
            throw failure;
        }
    }

    @Nullable
    @Override
    public String getType(@NonNull Uri uri) {
        return "image/*";
    }

    @Nullable
    @Override
    public Cursor query(
            @NonNull Uri uri,
            @Nullable String[] projection,
            @Nullable String selection,
            @Nullable String[] selectionArgs,
            @Nullable String sortOrder) {
        return null;
    }

    @Nullable
    @Override
    public Uri insert(@NonNull Uri uri, @Nullable ContentValues values) {
        throw new UnsupportedOperationException("Album artwork is read-only.");
    }

    @Override
    public int delete(
            @NonNull Uri uri,
            @Nullable String selection,
            @Nullable String[] selectionArgs) {
        return 0;
    }

    @Override
    public int update(
            @NonNull Uri uri,
            @Nullable ContentValues values,
            @Nullable String selection,
            @Nullable String[] selectionArgs) {
        return 0;
    }

    @Nullable
    private static String cacheKey(Uri uri) {
        if (!"content".equals(uri.getScheme())
                || !AUTHORITY.equals(uri.getAuthority())
                || uri.getPathSegments().size() != 2
                || !"art".equals(uri.getPathSegments().get(0))) {
            return null;
        }
        String key = uri.getLastPathSegment();
        return key != null && key.matches("[0-9a-f]{64}") ? key : null;
    }

    private static String keyFor(String sourceUrl) {
        try {
            byte[] digest = MessageDigest.getInstance("SHA-256")
                    .digest(sourceUrl.getBytes(java.nio.charset.StandardCharsets.UTF_8));
            StringBuilder key = new StringBuilder(digest.length * 2);
            for (byte value : digest) {
                key.append(String.format(java.util.Locale.ROOT, "%02x", value & 0xff));
            }
            return key.toString();
        } catch (NoSuchAlgorithmException exception) {
            throw new IllegalStateException("SHA-256 is unavailable.", exception);
        }
    }
}
