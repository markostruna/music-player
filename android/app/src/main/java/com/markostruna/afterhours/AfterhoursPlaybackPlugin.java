package com.markostruna.afterhours;

import android.content.ComponentName;
import android.content.Intent;
import android.content.SharedPreferences;

import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

import java.util.UUID;

@CapacitorPlugin(name = "AfterhoursPlayback")
public final class AfterhoursPlaybackPlugin extends Plugin {
    @PluginMethod
    public void prepare(PluginCall call) {
        String sessionId = call.getString("sessionId");
        if (sessionId == null) {
            call.reject("A playback session ID is required.");
            return;
        }
        try {
            UUID.fromString(sessionId);
        } catch (IllegalArgumentException exception) {
            call.reject("The playback session ID is invalid.");
            return;
        }

        SharedPreferences preferences = getContext().getSharedPreferences(
                AfterhoursMediaService.PREFERENCES_NAME,
                android.content.Context.MODE_PRIVATE);
        preferences.edit()
                .putString(AfterhoursMediaService.SESSION_ID_KEY, sessionId)
                .putBoolean("registered", true)
                .apply();

        Intent intent = new Intent(getContext(), AfterhoursMediaService.class)
                .setAction(AfterhoursMediaService.ACTION_REGISTER_SESSION)
                .putExtra(AfterhoursMediaService.EXTRA_SESSION_ID, sessionId);
        ComponentName service = getContext().startService(intent);
        if (service == null) {
            call.reject("The Android background playback service could not be started.");
            return;
        }
        call.resolve();
    }

    @PluginMethod
    public void setBackgroundPlayback(PluginCall call) {
        Boolean active = call.getBoolean("active");
        if (active == null) {
            call.reject("The background playback state is required.");
            return;
        }

        SharedPreferences preferences = getContext().getSharedPreferences(
                AfterhoursMediaService.PREFERENCES_NAME,
                android.content.Context.MODE_PRIVATE);
        if (!preferences.getBoolean("registered", false)) {
            call.reject("The Android playback service has not been prepared.");
            return;
        }

        Intent intent = new Intent(getContext(), AfterhoursMediaService.class)
                .setAction(active
                        ? AfterhoursMediaService.ACTION_BACKGROUND
                        : AfterhoursMediaService.ACTION_FOREGROUND);
        ComponentName service = getContext().startService(intent);
        if (service == null) {
            call.reject("The Android background playback service could not be updated.");
            return;
        }
        call.resolve();
    }

    @PluginMethod
    public void startForegroundPlayback(PluginCall call) {
        SharedPreferences preferences = getContext().getSharedPreferences(
                AfterhoursMediaService.PREFERENCES_NAME,
                android.content.Context.MODE_PRIVATE);
        if (!preferences.getBoolean("registered", false)) {
            call.reject("The Android playback service has not been prepared.");
            return;
        }

        Intent intent = new Intent(getContext(), AfterhoursMediaService.class)
                .setAction(AfterhoursMediaService.ACTION_START_FOREGROUND_PLAYBACK);
        ComponentName service = getContext().startService(intent);
        if (service == null) {
            call.reject("The Android foreground playback service could not be started.");
            return;
        }
        call.resolve();
    }
}
