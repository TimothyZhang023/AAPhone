package dev.aaphone.bridge;

import android.app.Activity;
import android.content.ComponentName;
import android.content.Context;
import android.content.Intent;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Build;
import android.provider.Settings;
import android.view.Gravity;
import android.view.View;
import android.view.WindowInsets;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import android.widget.Toast;

abstract class PanelActivity extends Activity {
  static final int INK = Color.rgb(24, 39, 46);
  static final int MUTED = Color.rgb(87, 105, 115);
  static final int GREEN = Color.rgb(8, 119, 97);
  static final int PALE = Color.rgb(224, 244, 237);

  @Override
  protected void attachBaseContext(Context base) {
    super.attachBaseContext(AppLanguage.localized(base));
  }

  final int dp(int units) {
    return Math.round(getResources().getDisplayMetrics().density * units);
  }

  final GradientDrawable shape(int color, int radius) {
    GradientDrawable bg = new GradientDrawable();
    bg.setCornerRadius(dp(radius));
    bg.setColor(color);
    return bg;
  }

  final void append(LinearLayout parent, View view, int top, int height) {
    LinearLayout.LayoutParams lp =
        new LinearLayout.LayoutParams(-1, height == -2 ? -2 : dp(height));
    lp.topMargin = dp(top);
    parent.addView(view, lp);
  }

  final LinearLayout card(LinearLayout parent) {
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

  final TextView label(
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

  final Button button(
      LinearLayout parent, String text, boolean primary, View.OnClickListener listener) {
    Button button = new Button(this);
    button.setText(text);
    button.setTextSize(15);
    button.setTextColor(primary ? Color.WHITE : GREEN);
    button.setBackground(shape(primary ? GREEN : PALE, 12));
    button.setAllCaps(false);
    button.setStateListAnimator(null);
    button.setOnClickListener(listener);
    button.setMinHeight(dp(48));
    button.setPadding(dp(10), dp(8), dp(10), dp(8));
    append(parent, button, 12, -2);
    return button;
  }

  boolean wide;

  final LinearLayout page(int title, int action, View.OnClickListener onClick) {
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
    wide = getResources().getConfiguration().screenWidthDp >= 650;
    content.setPadding(dp(20), dp(wide ? 12 : 20), dp(20), dp(30));
    scroll.addView(content, new ScrollView.LayoutParams(-1, -2));

    LinearLayout head = new LinearLayout(this);
    head.setGravity(Gravity.CENTER_VERTICAL);
    append(content, head, 0, -2);
    if (!wide && title == R.string.wide_title) title = R.string.app_name;
    TextView name = label(head, getString(title), wide ? 21 : 23, INK, true, 0);
    name.setLayoutParams(new LinearLayout.LayoutParams(0, -2, 1));
    Button control = button(head, getString(action), false, onClick);
    control.setMaxWidth(dp(165));
    control.setLayoutParams(new LinearLayout.LayoutParams(-2, -2));
    setContentView(scroll);
    return content;
  }

  final LinearLayout columns(LinearLayout parent) {
    LinearLayout row = new LinearLayout(this);
    row.setOrientation(wide ? LinearLayout.HORIZONTAL : LinearLayout.VERTICAL);
    append(parent, row, 0, -2);
    return row;
  }

  final void openSettings() {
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
}
