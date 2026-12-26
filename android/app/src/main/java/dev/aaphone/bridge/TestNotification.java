package dev.aaphone.bridge;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.Context;
import android.content.SharedPreferences;
import android.os.Bundle;
import android.service.notification.StatusBarNotification;

/** A delayed test must be posted by Android and acknowledged by the desktop like a real event. */
final class TestNotification {
  private TestNotification() {}

  static final String CHANNEL = "test";
  static final String STARTED = "testStarted";
  static final String DELIVERED = "testDelivered";
  private static final String PENDING = "testEvent";
  private static final String EXTRA = "dev.aaphone.bridge.TEST_STARTED";
  private static final int BACKGROUND_ID = 43;
  static final long DELAY_MS = 12000;

  static boolean allowed(Context context) {
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
    return manager.areNotificationsEnabled()
        && (channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
  }

  static boolean post(Context context, long requested) {
    if (!allowed(context)) return false;
    context = AppLanguage.localized(context);
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    manager.createNotificationChannel(
        new NotificationChannel(
            CHANNEL,
            context.getString(R.string.channel_name),
            NotificationManager.IMPORTANCE_DEFAULT));
    boolean background = requested > 0;
    Bundle extras = new Bundle();
    if (background) extras.putLong(EXTRA, requested);
    Notification note =
        new Notification.Builder(context, CHANNEL)
            .setSmallIcon(R.drawable.ic_status)
            .setContentTitle(
                context.getString(
                    background ? R.string.background_test_title : R.string.test_title))
            .setContentText(
                context.getString(
                    R.string.test_body, AppLanguage.time(context, System.currentTimeMillis())))
            .addExtras(extras)
            .setAutoCancel(true)
            .build();
    try {
      manager.notify(background ? BACKGROUND_ID : 42, note);
      return true;
    } catch (SecurityException denied) {
      return false;
    }
  }

  static void begin(SharedPreferences prefs, long requested) {
    prefs.edit().putLong(STARTED, requested).remove(DELIVERED).remove(PENDING).apply();
  }

  static void track(
      SharedPreferences prefs, StatusBarNotification event, String ownPackage, String key) {
    if (event.getId() != BACKGROUND_ID || !ownPackage.equals(event.getPackageName())) return;
    long started = event.getNotification().extras.getLong(EXTRA, 0);
    if (started > 0 && prefs.getLong(STARTED, 0) == started) {
      prefs.edit().putString(PENDING, key).apply();
    }
  }

  static void delivered(SharedPreferences prefs, String id) {
    long now = System.currentTimeMillis();
    SharedPreferences.Editor editor = prefs.edit().putLong("delivered", now);
    if (id.equals(prefs.getString(PENDING, null))) {
      editor.putLong(DELIVERED, now).remove(PENDING);
    }
    editor.apply();
  }
}
