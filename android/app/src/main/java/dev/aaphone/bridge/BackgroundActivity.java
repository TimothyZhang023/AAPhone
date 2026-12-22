package dev.aaphone.bridge;

import android.Manifest;
import android.app.ActivityManager;
import android.content.ActivityNotFoundException;
import android.content.Context;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.PowerManager;
import android.provider.Settings;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;
import java.text.DateFormat;
import java.util.Date;
import java.util.Locale;

public final class BackgroundActivity extends PanelActivity {
  static final String OPEN = "dev.aaphone.bridge.BACKGROUND_SETTINGS";
  private final Handler handler = new Handler(Looper.getMainLooper());
  private TextView serviceState, powerState, testState;
  private Button start, test;
  private boolean starting;

  static boolean exempt(Context context) {
    return context
        .getSystemService(PowerManager.class)
        .isIgnoringBatteryOptimizations(context.getPackageName());
  }

  static boolean restricted(Context context) {
    return Build.VERSION.SDK_INT >= 28
        && context.getSystemService(ActivityManager.class).isBackgroundRestricted();
  }

  private static boolean xiaomi() {
    String brand = (Build.MANUFACTURER + " " + Build.BRAND).toLowerCase(Locale.ROOT);
    return brand.contains("xiaomi") || brand.contains("redmi") || brand.contains("poco");
  }

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    LinearLayout content = page(R.string.background_settings, R.string.guide_back, v -> finish());
    LinearLayout row = columns(content);
    LinearLayout relay = card(row);
    label(relay, getString(R.string.guide_relay), 18, INK, true, 0);
    serviceState = label(relay, "", 14, GREEN, true, 6);
    label(relay, getString(R.string.guide_relay_detail), 14, MUTED, false, 6);
    start = button(relay, "", true, v -> toggle());
    test = button(relay, getString(R.string.guide_test), false, v -> test());
    testState = label(relay, "", 13, MUTED, false, 8);

    LinearLayout battery = card(row);
    label(battery, getString(R.string.guide_power), 18, INK, true, 0);
    powerState = label(battery, "", 14, GREEN, true, 6);
    label(
        battery,
        getString(xiaomi() ? R.string.guide_xiaomi : R.string.guide_general),
        14,
        MUTED,
        false,
        6);
    button(battery, getString(R.string.guide_battery_button), false, v -> batterySettings());
    button(
        battery,
        getString(xiaomi() ? R.string.guide_startup_button : R.string.guide_details_button),
        false,
        v -> launch(details()));
    label(
        battery,
        getString(xiaomi() ? R.string.guide_xiaomi_check : R.string.guide_general_check),
        13,
        MUTED,
        false,
        8);
    label(content, getString(R.string.guide_limits), 13, MUTED, false, 16);
  }

  private Intent details() {
    return new Intent(
        Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:" + getPackageName()));
  }

  private void batterySettings() {
    Intent standard = new Intent(Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS);
    if (xiaomi()) {
      Intent miui =
          new Intent()
              .setClassName(
                  "com.miui.powerkeeper", "com.miui.powerkeeper.ui.HiddenAppsConfigActivity")
              .putExtra("package_name", getPackageName())
              .putExtra("package_label", getString(R.string.app_name));
      launch(miui, details(), standard);
    } else {
      launch(standard, details());
    }
  }

  private void launch(Intent... options) {
    for (Intent intent : options) {
      try {
        startActivity(intent);
        return;
      } catch (ActivityNotFoundException | SecurityException ignored) {
        // Vendor settings screens may change between versions.
      }
    }
    Toast.makeText(this, R.string.guide_manual, Toast.LENGTH_LONG).show();
  }

  private void notificationSettings(String channel) {
    Intent all =
        new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName());
    launch(
        new Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS)
            .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName())
            .putExtra(Settings.EXTRA_CHANNEL_ID, channel),
        all,
        details());
  }

  private void toggle() {
    if (SyncService.running()) {
      SyncService.setEnabled(this, false);
      return;
    }
    switch (SyncService.gate(this)) {
      case PAUSED -> finish();
      case LISTENER -> openSettings();
      case NOTIFICATIONS -> {
        if (Build.VERSION.SDK_INT >= 33
            && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            && !SyncService.prefs(this).getBoolean("askedPost", false)) {
          SyncService.prefs(this).edit().putBoolean("askedPost", true).apply();
          requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 9);
        } else {
          launch(
              new Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS)
                  .putExtra(Settings.EXTRA_APP_PACKAGE, getPackageName()),
              details());
        }
      }
      case CHANNEL -> notificationSettings(SyncService.CHANNEL);
      case READY -> {
        starting = SyncService.setEnabled(this, true);
        if (!starting) Toast.makeText(this, R.string.guide_blocked, Toast.LENGTH_LONG).show();
        handler.postDelayed(() -> starting = false, 2500);
        render();
      }
    }
  }

  private void test() {
    if (!TestNotification.allowed(this)) {
      notificationSettings(TestNotification.CHANNEL);
      return;
    }
    if (!SyncService.testInBackground()) {
      Toast.makeText(this, R.string.guide_not_running, Toast.LENGTH_SHORT).show();
      return;
    }
    Toast.makeText(this, R.string.guide_testing, Toast.LENGTH_SHORT).show();
    moveTaskToBack(true);
  }

  private void render() {
    boolean running = SyncService.running();
    int detail, action;
    if (running) {
      starting = false;
      detail =
          !PhoneListener.bound
              ? R.string.background_rebinding
              : PhoneListener.connected
                  ? R.string.background_connected
                  : R.string.background_waiting;
      action = R.string.background_stop;
    } else {
      switch (SyncService.gate(this)) {
        case PAUSED -> {
          detail = R.string.status_paused;
          action = R.string.guide_back;
        }
        case LISTENER -> {
          detail = R.string.status_unauthorized;
          action = R.string.enable_access;
        }
        case NOTIFICATIONS, CHANNEL -> {
          detail = R.string.guide_permission;
          action = R.string.guide_allow;
        }
        default -> {
          detail =
              starting
                  ? R.string.guide_starting
                  : SyncService.optedIn(this) ? R.string.guide_blocked : R.string.guide_not_running;
          action = R.string.background_start;
        }
      }
    }
    serviceState.setText(detail);
    start.setText(action);
    start.setEnabled(!starting);
    powerState.setText(
        restricted(this)
            ? R.string.guide_restricted
            : exempt(this) ? R.string.guide_unlimited : R.string.guide_optimized);
    SharedPreferences prefs = SyncService.prefs(this);
    long requested = prefs.getLong(TestNotification.STARTED, 0);
    long delivered = prefs.getLong(TestNotification.DELIVERED, 0);
    SyncPolicy.TestState result =
        SyncPolicy.testState(requested, delivered, System.currentTimeMillis());
    test.setEnabled(running && result != SyncPolicy.TestState.WAITING);
    test.setAlpha(test.isEnabled() ? 1f : 0.48f);
    switch (result) {
      case NONE -> testState.setText(R.string.guide_test_help);
      case WAITING -> testState.setText(R.string.guide_test_wait);
      case UNCONFIRMED -> testState.setText(R.string.guide_test_missing);
      case DELIVERED ->
          testState.setText(
              getString(
                  R.string.guide_test_ack,
                  DateFormat.getTimeInstance().format(new Date(delivered))));
    }
  }

  private final Runnable refresh =
      new Runnable() {
        @Override
        public void run() {
          render();
          handler.postDelayed(this, 1000);
        }
      };

  @Override
  protected void onResume() {
    super.onResume();
    refresh.run();
  }

  @Override
  protected void onPause() {
    handler.removeCallbacks(refresh);
    super.onPause();
  }
}
