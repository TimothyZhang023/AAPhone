package dev.aaphone.bridge;

import android.Manifest;
import android.app.Activity;
import android.app.AlertDialog;
import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.provider.Settings;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.View;
import android.view.WindowInsets;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;
import java.text.DateFormat;
import java.util.Date;

public final class MainActivity extends Activity {
  private static final int INK = Color.rgb(24, 39, 46);
  private static final int MUTED = Color.rgb(87, 105, 115);
  private static final int GREEN = Color.rgb(8, 119, 97);
  private static final int PALE = Color.rgb(224, 244, 237);
  private static final String CHANNEL = "test";
  private final Handler handler = new Handler(Looper.getMainLooper());
  private SharedPreferences prefs;
  private TextView state, status, queue, filter;
  private Button settings, test;
  private Switch sharing, titles;
  private boolean counting;

  private int dp(int units) {
    return Math.round(getResources().getDisplayMetrics().density * units);
  }

  private GradientDrawable shape(int color, int radius) {
    GradientDrawable bg = new GradientDrawable();
    bg.setCornerRadius(dp(radius));
    bg.setColor(color);
    return bg;
  }

  private void append(LinearLayout parent, View view, int top, int height) {
    LinearLayout.LayoutParams lp =
        new LinearLayout.LayoutParams(-1, height == -2 ? -2 : dp(height));
    lp.topMargin = dp(top);
    parent.addView(view, lp);
  }

  private LinearLayout card(LinearLayout parent) {
    LinearLayout layout = new LinearLayout(this);
    layout.setOrientation(LinearLayout.VERTICAL);
    layout.setBackground(shape(Color.WHITE, 20));
    layout.setPadding(dp(18), dp(16), dp(18), dp(16));
    if (parent.getOrientation() == LinearLayout.HORIZONTAL) {
      LinearLayout.LayoutParams size = new LinearLayout.LayoutParams(0, -2, 1f);
      size.topMargin = dp(12);
      if (parent.getChildCount() > 0) size.setMarginStart(dp(14));
      parent.addView(layout, size);
    } else {
      append(parent, layout, 14, -2);
    }
    return layout;
  }

  private TextView label(
      LinearLayout parent, String text, int size, int color, boolean bold, int top) {
    TextView label = new TextView(this);
    label.setText(text);
    label.setTextSize(size);
    label.setTextColor(color);
    label.setLineSpacing(dp(2), 1f);
    if (bold) label.setTypeface(Typeface.DEFAULT_BOLD);
    append(parent, label, top, -2);
    return label;
  }

  private Button button(
      LinearLayout parent, String text, boolean primary, View.OnClickListener listener) {
    Button button = new Button(this);
    button.setText(text);
    button.setTextSize(15);
    button.setTextColor(primary ? Color.WHITE : GREEN);
    button.setBackground(shape(primary ? GREEN : PALE, 12));
    button.setAllCaps(false);
    button.setStateListAnimator(null);
    button.setOnClickListener(listener);
    append(parent, button, 12, 48);
    return button;
  }

  private Switch toggle(LinearLayout parent, String title, String key, boolean fallback) {
    Switch control = new Switch(this);
    control.setText(title);
    control.setTextSize(15);
    control.setTextColor(INK);
    control.setGravity(Gravity.CENTER_VERTICAL);
    control.setChecked(prefs.getBoolean(key, fallback));
    control.setOnCheckedChangeListener(
        (v, value) -> {
          prefs.edit().putBoolean(key, value).apply();
          PhoneListener.settingsChanged(this);
          render();
        });
    append(parent, control, 0, 48);
    return control;
  }

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    prefs = getSharedPreferences(PhoneListener.PREFS, MODE_PRIVATE);
    ScrollView scroll = new ScrollView(this);
    scroll.setClipToPadding(true);
    scroll.setOnApplyWindowInsetsListener(
        (view, insets) -> {
          if (Build.VERSION.SDK_INT >= 30) {
            android.graphics.Insets bars =
                insets.getInsets(
                    WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
            view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
          }
          return insets;
        });
    LinearLayout content = new LinearLayout(this);
    content.setOrientation(LinearLayout.VERTICAL);
    boolean wide = getResources().getConfiguration().screenWidthDp >= 650;
    content.setPadding(dp(20), dp(wide ? 12 : 20), dp(20), dp(30));
    scroll.addView(content, new ScrollView.LayoutParams(-1, -2));
    if (wide) {
      label(content, getString(R.string.wide_title), 21, GREEN, true, 0);
    } else {
      label(content, getString(R.string.app_name), 19, GREEN, true, 0);
      label(content, getString(R.string.screen_title), 30, INK, true, 10);
    }
    LinearLayout cards = new LinearLayout(this);
    cards.setOrientation(wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
    append(content, cards, 0, -2);
    LinearLayout summary = card(cards);
    state = label(summary, "", 19, GREEN, true, 0);
    status = label(summary, "", 14, MUTED, false, 6);
    queue = label(summary, "", 13, MUTED, false, 12);
    settings = button(summary, getString(R.string.enable_access), true, view -> openSettings());
    test = button(summary, getString(R.string.send_test), false, view -> sendTest());

    LinearLayout controls = card(cards);
    sharing = toggle(controls, getString(R.string.sync_via_adb), "share", true);
    titles = toggle(controls, getString(R.string.titles_only), "titles", false);
    filter = label(controls, "", 14, MUTED, false, 4);
    button(controls, getString(R.string.select_sources), false, view -> chooseApps());
    label(content, getString(R.string.privacy), 13, MUTED, false, 18);
    label(content, getString(R.string.retention), 13, MUTED, false, 8);
    setContentView(scroll);
  }

  private void chooseApps() {
    EditText input =
        new EditText(this) {
          @Override
          public boolean onKeyPreIme(int keyCode, KeyEvent event) {
            // Some Pinyin keyboards ignore FORCE_ASCII and compose words from virtual
            // ADB key presses. Route plain printable keys to this package editor only.
            int c = event.getUnicodeChar();
            if (event.getDeviceId() == KeyCharacterMap.VIRTUAL_KEYBOARD
                && !event.isCtrlPressed()
                && !event.isAltPressed()
                && !event.isMetaPressed()
                && c >= 32
                && c <= 126) {
              if (event.getAction() == KeyEvent.ACTION_DOWN) return onKeyDown(keyCode, event);
              if (event.getAction() == KeyEvent.ACTION_UP) return true;
            }
            return super.onKeyPreIme(keyCode, event);
          }
        };
    input.setInputType(
        InputType.TYPE_CLASS_TEXT
            | InputType.TYPE_TEXT_VARIATION_URI
            | InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
            | InputType.TYPE_TEXT_FLAG_MULTI_LINE);
    input.setImeOptions(
        EditorInfo.IME_FLAG_FORCE_ASCII
            | EditorInfo.IME_FLAG_NO_EXTRACT_UI
            | EditorInfo.IME_FLAG_NO_FULLSCREEN);
    input.setHint(getString(R.string.package_hint));
    input.setText(prefs.getString("packages", ""));
    input.setMinLines(2);
    input.setMaxLines(6);
    input.setTextSize(14);
    AlertDialog dialog =
        new AlertDialog.Builder(this)
            .setTitle(getString(R.string.package_title))
            .setMessage(getString(R.string.package_help))
            .setView(input)
            .setNegativeButton(getString(R.string.cancel), null)
            .setPositiveButton(getString(R.string.save), null)
            .show();
    dialog
        .getButton(AlertDialog.BUTTON_POSITIVE)
        .setOnClickListener(
            v -> {
              String saved;
              try {
                saved = NotificationPolicy.packages(input.getText().toString());
              } catch (IllegalArgumentException invalid) {
                input.setError(getString(R.string.package_error));
                return;
              }
              if (!saved.equals(prefs.getString("packages", ""))) {
                prefs.edit().putString("packages", saved).apply();
                PhoneListener.settingsChanged(this);
              }
              dialog.dismiss();
              render();
            });
  }

  private void openSettings() {
    Intent intent = new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS);
    if (Build.VERSION.SDK_INT >= 30) {
      intent =
          new Intent(Settings.ACTION_NOTIFICATION_LISTENER_DETAIL_SETTINGS)
              .putExtra(
                  Settings.EXTRA_NOTIFICATION_LISTENER_COMPONENT_NAME,
                  new ComponentName(this, PhoneListener.class).flattenToString());
    }
    try {
      startActivity(intent);
    } catch (android.content.ActivityNotFoundException | SecurityException ignored) {
      try {
        startActivity(new Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS));
      } catch (android.content.ActivityNotFoundException | SecurityException unavailable) {
        Toast.makeText(this, R.string.manual_access, Toast.LENGTH_LONG).show();
      }
    }
  }

  private void sendTest() {
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 8);
      return;
    }
    NotificationManager manager = getSystemService(NotificationManager.class);
    manager.createNotificationChannel(
        new NotificationChannel(
            CHANNEL, getString(R.string.channel_name), NotificationManager.IMPORTANCE_DEFAULT));
    if (!manager.areNotificationsEnabled()
        || manager.getNotificationChannel(CHANNEL).getImportance()
            == NotificationManager.IMPORTANCE_NONE) {
      Toast.makeText(this, getString(R.string.allow_test), Toast.LENGTH_LONG).show();
      return;
    }
    manager.notify(
        42,
        new Notification.Builder(this, CHANNEL)
            .setSmallIcon(R.drawable.ic_status)
            .setContentTitle(getString(R.string.test_title))
            .setContentText(
                getString(R.string.test_body, DateFormat.getTimeInstance().format(new Date())))
            .setAutoCancel(true)
            .build());
    Toast.makeText(this, getString(R.string.test_sent), Toast.LENGTH_SHORT).show();
  }

  @Override
  public void onRequestPermissionsResult(int requestCode, String[] permissions, int[] results) {
    super.onRequestPermissionsResult(requestCode, permissions, results);
    if (requestCode == 8 && results.length > 0 && results[0] == PackageManager.PERMISSION_GRANTED)
      sendTest();
    else if (requestCode == 8)
      Toast.makeText(this, getString(R.string.test_denied), Toast.LENGTH_LONG).show();
  }

  private void render() {
    boolean access = NotificationAccess.granted(this);
    boolean active = sharing.isChecked() && access;
    boolean linked = active && PhoneListener.connected;
    state.setText(
        !access
            ? getString(R.string.state_unauthorized)
            : !active
                ? getString(R.string.state_paused)
                : linked ? getString(R.string.state_connected) : getString(R.string.state_waiting));
    state.setTextColor(linked ? GREEN : INK);
    status.setText(
        !access
            ? getString(R.string.status_unauthorized)
            : !active
                ? getString(R.string.status_paused)
                : PhoneListener.error != null
                    ? PhoneListener.error
                    : !PhoneListener.bound
                        ? getString(R.string.status_unbound)
                        : linked
                            ? getString(R.string.status_connected)
                            : getString(R.string.status_waiting));
    long delivered = prefs.getLong("delivered", 0);
    String lastSeen =
        delivered == 0
            ? getString(R.string.never_synced)
            : getString(
                R.string.last_sync, DateFormat.getTimeInstance().format(new Date(delivered)));
    if (!counting) {
      counting = true;
      Outbox box = Outbox.get(this);
      Outbox.execute(
          () -> {
            long count = box.count();
            handler.post(
                () -> {
                  counting = false;
                  if (!isDestroyed())
                    queue.setText(getString(R.string.queue_status, count, lastSeen));
                });
          });
    }
    settings.setText(
        access ? getString(R.string.manage_access) : getString(R.string.enable_access));
    test.setEnabled(active);
    test.setAlpha(active ? 1f : 0.45f);
    titles.setEnabled(sharing.isChecked());
    String packages = prefs.getString("packages", "");
    filter.setText(
        getString(
            R.string.source_filter, packages.isEmpty() ? getString(R.string.all_apps) : packages));
  }

  private final Runnable timer =
      new Runnable() {
        public void run() {
          render();
          handler.postDelayed(this, 2000);
        }
      };

  @Override
  protected void onResume() {
    super.onResume();
    timer.run();
  }

  @Override
  protected void onPause() {
    handler.removeCallbacks(timer);
    super.onPause();
  }
}
