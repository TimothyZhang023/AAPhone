package dev.aaphone.bridge;

import android.Manifest;
import android.app.AlertDialog;
import android.content.Intent;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.graphics.Color;
import android.os.Build;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.text.InputType;
import android.view.Gravity;
import android.view.KeyCharacterMap;
import android.view.KeyEvent;
import android.view.inputmethod.EditorInfo;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.Switch;
import android.widget.TextView;
import android.widget.Toast;

public final class MainActivity extends PanelActivity {
  private final Handler handler = new Handler(Looper.getMainLooper());
  private SharedPreferences prefs;
  private TextView state, status, queue, filter, background;
  private Button settings, test;
  private Switch sharing, titles;
  private boolean counting;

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
          if ("share".equals(key)) SyncService.restore(this);
          render();
        });
    control.setMinHeight(dp(48));
    append(parent, control, 0, -2);
    return control;
  }

  @Override
  protected void onCreate(Bundle savedInstanceState) {
    super.onCreate(savedInstanceState);
    prefs = getSharedPreferences(PhoneListener.PREFS, MODE_PRIVATE);
    LinearLayout content =
        page(R.string.wide_title, R.string.language_button, view -> chooseLanguage());
    LinearLayout cards = columns(content);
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
    button(
        controls,
        getString(R.string.background_settings),
        false,
        view -> startActivity(new Intent(this, BackgroundActivity.class)));
    button(controls, getString(R.string.coverage_test), false,
        view -> startActivity(new Intent(this, CoverageTestActivity.class)));
    background = label(content, "", 14, GREEN, true, 14);
    label(content, getString(R.string.privacy), 13, MUTED, false, 18);
    label(content, getString(R.string.retention), 13, MUTED, false, 8);
    route(getIntent());
  }

  private void chooseLanguage() {
    boolean chinese = AppLanguage.chinese(this);
    new AlertDialog.Builder(this)
        .setTitle(R.string.choose_language)
        .setSingleChoiceItems(
            new String[] {"English", "简体中文"},
            chinese ? 1 : 0,
            (dialog, index) -> {
              dialog.dismiss();
              if (chinese == (index == 1)) return;
              AppLanguage.save(this, index == 1);
              recreate();
            })
        .setNegativeButton(R.string.cancel, null)
        .show();
  }

  @Override
  protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent);
    route(intent);
  }

  private void route(Intent intent) {
    if (BackgroundActivity.OPEN.equals(intent.getAction())) {
      setIntent(new Intent(this, MainActivity.class));
      startActivity(new Intent(this, BackgroundActivity.class));
    }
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

  private void sendTest() {
    if (Build.VERSION.SDK_INT >= 33
        && checkSelfPermission(Manifest.permission.POST_NOTIFICATIONS)
            != PackageManager.PERMISSION_GRANTED) {
      requestPermissions(new String[] {Manifest.permission.POST_NOTIFICATIONS}, 8);
      return;
    }
    boolean sent = TestNotification.post(this, 0);
    Toast.makeText(this, sent ? R.string.test_sent : R.string.allow_test, Toast.LENGTH_SHORT)
        .show();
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
                : PhoneListener.bridgeError
                    ? getString(R.string.bridge_error)
                    : !PhoneListener.bound
                        ? getString(R.string.status_unbound)
                        : linked
                            ? getString(R.string.status_connected)
                            : getString(R.string.status_waiting));
    long delivered = prefs.getLong("delivered", 0);
    String lastSeen =
        delivered == 0
            ? getString(R.string.never_synced)
            : getString(R.string.last_sync, AppLanguage.time(this, delivered));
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
    boolean ready = BackgroundActivity.exempt(this) && !BackgroundActivity.restricted(this);
    background.setText(
        !active
            ? R.string.setup_inactive
            : !ready
                ? R.string.setup_power
                : SyncService.running() ? R.string.setup_active : R.string.setup_prompt);
    background.setTextColor(active && !ready ? Color.rgb(145, 84, 5) : GREEN);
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
    if (SyncService.optedIn(this)) SyncService.restore(this);
    timer.run();
  }

  @Override
  protected void onPause() {
    handler.removeCallbacks(timer);
    super.onPause();
  }
}
