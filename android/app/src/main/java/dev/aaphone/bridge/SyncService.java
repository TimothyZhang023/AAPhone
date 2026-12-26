package dev.aaphone.bridge;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.ServiceInfo;
import android.os.Build;
import android.os.Handler;
import android.os.IBinder;
import android.os.Looper;
import android.service.notification.NotificationListenerService;

/**
 * User-visible supervisor for the local relay. Android owns the notification listener binding. A
 * single process hosts both services, and only PhoneListener owns the ADB socket.
 */
public final class SyncService extends Service {
  static final String CHANNEL = "background";
  private static final String ENABLED = "foregroundEnabled";
  private static final int NOTICE = 41;
  private static final Handler MAIN = new Handler(Looper.getMainLooper());
  private static volatile SyncService current;
  private final Handler handler = new Handler(Looper.getMainLooper());
  private int lastText;
  private int retries;
  private final Runnable monitor = this::check;

  static boolean running() {
    return current != null;
  }

  // Called on the main thread after the user changes the companion's language.
  static void languageChanged() {
    SyncService service = current;
    if (service == null) return;
    service.updateChannel();
    service.lastText = 0;
    service.check();
  }

  static SharedPreferences prefs(Context context) {
    return context.getSharedPreferences(PhoneListener.PREFS, MODE_PRIVATE);
  }

  static boolean optedIn(Context context) {
    return prefs(context).getBoolean(ENABLED, false);
  }

  static SyncPolicy.Gate gate(Context context) {
    NotificationManager manager = context.getSystemService(NotificationManager.class);
    NotificationChannel channel = manager.getNotificationChannel(CHANNEL);
    return SyncPolicy.gate(
        prefs(context).getBoolean("share", true),
        NotificationAccess.granted(context),
        manager.areNotificationsEnabled(),
        channel == null || channel.getImportance() != NotificationManager.IMPORTANCE_NONE);
  }

  static boolean setEnabled(Context context, boolean enabled) {
    prefs(context).edit().putBoolean(ENABLED, enabled).apply();
    return restore(context);
  }

  static boolean restore(Context context) {
    Intent service = new Intent(context, SyncService.class);
    if (!SyncPolicy.shouldRun(optedIn(context), gate(context))) {
      context.stopService(service);
      return false;
    }
    if (running()) return true;
    try {
      context.startForegroundService(service);
      return true;
    } catch (IllegalStateException | SecurityException denied) {
      // Vendor policies can refuse a background start at boot. Allow retry from the guide.
      return false;
    }
  }

  static void connectionChanged() {
    MAIN.post(
        () -> {
          SyncService service = current;
          if (service != null) service.check();
        });
  }

  static boolean testInBackground() {
    SyncService service = current;
    if (service == null || !TestNotification.allowed(service)) return false;
    long now = System.currentTimeMillis();
    SharedPreferences prefs = prefs(service);
    TestNotification.begin(prefs, now);
    service.handler.postDelayed(
        () -> {
          if (current == service
              && prefs.getLong(TestNotification.STARTED, 0) == now
              && SyncPolicy.shouldRun(optedIn(service), gate(service))) {
            TestNotification.post(service, now);
          }
        },
        TestNotification.DELAY_MS);
    return true;
  }

  private int message() {
    if (!PhoneListener.bound) return R.string.background_rebinding;
    return PhoneListener.connected ? R.string.background_connected : R.string.background_waiting;
  }

  private Notification notice(int text) {
    Context localized = AppLanguage.localized(this);
    PendingIntent open =
        PendingIntent.getActivity(
            this,
            0,
            new Intent(this, MainActivity.class)
                .setAction(BackgroundActivity.OPEN)
                .addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    PendingIntent stop =
        PendingIntent.getBroadcast(
            this,
            1,
            new Intent(this, SyncReceiver.class).setAction(SyncReceiver.STOP),
            PendingIntent.FLAG_IMMUTABLE);
    return new Notification.Builder(this, CHANNEL)
        .setSmallIcon(R.drawable.ic_status)
        .setContentTitle(localized.getString(R.string.background_notification))
        .setContentText(localized.getString(text))
        .setContentIntent(open)
        .setCategory(Notification.CATEGORY_SERVICE)
        .setVisibility(Notification.VISIBILITY_PRIVATE)
        .setOngoing(true)
        .setOnlyAlertOnce(true)
        .setShowWhen(false)
        .addAction(
            new Notification.Action.Builder(null, localized.getString(R.string.background_stop_short), stop)
                .build())
        .build();
  }

  private void updateChannel() {
    NotificationManager manager = getSystemService(NotificationManager.class);
    manager.createNotificationChannel(
        new NotificationChannel(
            CHANNEL,
            AppLanguage.localized(this).getString(R.string.background_channel),
            NotificationManager.IMPORTANCE_LOW));
  }

  @Override
  public int onStartCommand(Intent intent, int flags, int startId) {
    if (!SyncPolicy.shouldRun(optedIn(this), gate(this))) {
      stopSelf();
      return START_NOT_STICKY;
    }
    updateChannel();
    lastText = message();
    try {
      if (Build.VERSION.SDK_INT >= 34) {
        startForeground(NOTICE, notice(lastText), ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE);
      } else {
        startForeground(NOTICE, notice(lastText));
      }
    } catch (IllegalStateException | SecurityException denied) {
      stopSelf();
      return START_NOT_STICKY;
    }
    current = this;
    check();
    return START_STICKY;
  }

  private void check() {
    handler.removeCallbacks(monitor);
    if (current != this) return;
    if (!SyncPolicy.shouldRun(optedIn(this), gate(this))) {
      stopSelf();
      return;
    }
    int text = message();
    if (text != lastText) {
      getSystemService(NotificationManager.class).notify(NOTICE, notice(text));
      lastText = text;
    }
    long delay = 30000;
    if (!PhoneListener.bound) {
      try {
        NotificationListenerService.requestRebind(new ComponentName(this, PhoneListener.class));
      } catch (SecurityException | IllegalStateException ignored) {
        // Recheck the grant before each retry. Never ask Android to grant access here.
      }
      delay = SyncPolicy.retryDelay(retries++);
    } else {
      retries = 0;
    }
    handler.postDelayed(monitor, delay);
  }

  @Override
  public void onDestroy() {
    if (current == this) current = null;
    handler.removeCallbacksAndMessages(null);
    stopForeground(STOP_FOREGROUND_REMOVE);
    super.onDestroy();
  }

  @Override
  public IBinder onBind(Intent intent) {
    return null;
  }
}
