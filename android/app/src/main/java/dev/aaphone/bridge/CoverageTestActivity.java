package dev.aaphone.bridge;

import android.content.SharedPreferences;
import android.graphics.Canvas;
import android.graphics.Color;
import android.graphics.Paint;
import android.graphics.RectF;
import android.os.Bundle;
import android.os.Handler;
import android.os.Looper;
import android.os.SystemClock;
import android.text.InputType;
import android.view.MotionEvent;
import android.view.View;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import java.util.Arrays;
import java.util.Locale;
import java.util.Random;

/** Local-only QA canvas. No global input, accessibility, shell or remote input APIs. */
public final class CoverageTestActivity extends PanelActivity {
  private final Handler handler = new Handler(Looper.getMainLooper());
  private final Random random = new Random();
  private SharedPreferences prefs;
  private EditText interval, count, jitter;
  private TextView status;
  private Button start, stop, full;
  private TestCanvas surface;
  private boolean running;
  private boolean pressed;
  private int total, hits, baseMs, spread;
  private long started;

  private boolean chinese() {
    return AppLanguage.chinese(this);
  }

  private String tr(String en, String zh) {
    return chinese() ? zh : en;
  }

  private EditText number(LinearLayout box, String name, int value) {
    label(box, name, 14, INK, true, 8);
    EditText edit = new EditText(this);
    edit.setSingleLine(true);
    edit.setInputType(InputType.TYPE_CLASS_NUMBER);
    edit.setText(String.format(Locale.ROOT, "%d", value));
    append(box, edit, 0, -2);
    return edit;
  }

  @Override
  protected void onCreate(Bundle state) {
    super.onCreate(state);
    prefs = getSharedPreferences("coverage-self-test", MODE_PRIVATE);
    LinearLayout box = page(R.string.coverage_test, R.string.coverage_back, v -> finish());
    label(
        box,
        tr(
            "Random samples stay on this canvas. Drag to select a region. Darker cells show more"
                + " hits. The red dot marks the latest sample.",
            "仅在本画布随机采样，可拖动框选。热力图颜色越深，采样越多，红点标记最近一次采样。"),
        13,
        MUTED,
        false,
        8);
    interval =
        number(box, tr("Interval (ms, minimum 10)", "间隔（毫秒，最低 10）"), prefs.getInt("interval", 100));
    count = number(box, tr("Samples", "次数"), prefs.getInt("count", 9999));
    jitter = number(box, tr("Timing variation (±%)", "时间浮动（±%）"), prefs.getInt("jitter", 30));
    surface = new TestCanvas();
    append(box, surface, 8, 190);
    full =
        button(
            box,
            tr("Full canvas", "全域"),
            false,
            v -> {
              if (!running) {
                surface.region.set(0, 0, 1, 1);
                surface.save();
                surface.clear();
              }
            });
    start = button(box, tr("Start test", "开始自测"), true, v -> begin());
    stop = button(box, tr("Stop", "停止"), false, v -> end());
    status = label(box, "", 14, INK, true, 8);
    stop.setEnabled(false);
    refresh();
  }

  private int read(EditText control, int min, int max, boolean report) {
    try {
      int value = Integer.parseInt(control.getText().toString().trim());
      if (value >= min && value <= max) return value;
    } catch (NumberFormatException ignored) {
    }
    if (report) control.setError(String.format(Locale.ROOT, "%d–%d", min, max));
    return -1;
  }

  private boolean saveParameters(boolean report) {
    int ms = read(interval, 10, 60000, report);
    int samples = read(count, 1, 9999, report);
    int variation = read(jitter, 0, 100, report);
    SharedPreferences.Editor edit = prefs.edit();
    if (ms >= 0) edit.putInt("interval", ms);
    if (samples >= 0) edit.putInt("count", samples);
    if (variation >= 0) edit.putInt("jitter", variation);
    edit.apply();
    if (ms < 0 || samples < 0 || variation < 0) return false;
    baseMs = ms;
    total = samples;
    spread = variation;
    return true;
  }

  private void begin() {
    if (running || !hasWindowFocus() || surface.getWidth() < 1 || surface.getHeight() < 1) return;
    if (!saveParameters(true)) return;
    surface.clear();
    started = SystemClock.uptimeMillis();
    running = true;
    full.setEnabled(false);
    start.setEnabled(false);
    stop.setEnabled(true);
    interval.setEnabled(false);
    count.setEnabled(false);
    jitter.setEnabled(false);
    refresh();
    handler.postDelayed(tick, Sampling.delay(baseMs, spread, random.nextDouble()));
  }

  static final class Sampling {
    static int delay(int interval, int variation, double sample) {
      return Math.max(10, (int) Math.round(interval * (1 + (sample * 2 - 1) * variation / 100.0)));
    }

    // Match the core's short tap range, leaving time for lift before the next sample.
    static int hold(int gap, Random random) {
      int low = Math.min(65, gap / 2);
      int high = Math.min(105, gap * 4 / 5);
      return low + random.nextInt(high - low + 1);
    }

    // Positions are relative to the selection, independently of its size on the canvas.
    static int cell(float x, float y) {
      return (int) (10 * y) * 10 + (int) (10 * x);
    }
  }

  private final Runnable lift =
      () -> {
        pressed = false;
        surface.invalidate();
        if (hits >= total) end();
      };

  private final Runnable tick =
      new Runnable() {
        @Override
        public void run() {
          if (!running || !hasWindowFocus() || surface == null || !surface.isShown()) {
            end();
            return;
          }
          // Deliver only to the dedicated, private canvas View; never to the activity,
          // system input manager, ADB, or other apps.
          long now = SystemClock.uptimeMillis();
          int gap = Sampling.delay(baseMs, spread, random.nextDouble());
          pressed = true;
          surface.localSample(random.nextFloat(), random.nextFloat());
          hits++;
          refresh();
          handler.postAtTime(lift, now + Sampling.hold(gap, random));
          if (hits < total) handler.postAtTime(this, now + gap);
        }
      };

  private void refresh() {
    if (status == null) return;
    long elapsed = started == 0 ? 0 : SystemClock.uptimeMillis() - started;
    if (started == 0) {
      status.setText(tr("Ready", "准备就绪"));
      return;
    }
    status.setText(
        String.format(
            Locale.ROOT,
            "%s %d / %d  ·  %.1fs\n%s %d / 100",
            running
                ? tr("Running", "测试中")
                : hits == total ? tr("Completed", "已完成") : tr("Stopped", "已停止"),
            hits,
            total,
            elapsed / 1000.0,
            tr("Cells covered", "已覆盖格数"),
            surface.covered));
  }

  private void end() {
    if (!running) return;
    handler.removeCallbacks(tick);
    handler.removeCallbacks(lift);
    pressed = false;
    surface.invalidate();
    running = false;
    if (start != null) {
      full.setEnabled(true);
      start.setEnabled(true);
      stop.setEnabled(false);
      interval.setEnabled(true);
      count.setEnabled(true);
      jitter.setEnabled(true);
      refresh();
    }
  }

  @Override
  protected void onPause() {
    end();
    saveParameters(false);
    super.onPause();
  }

  @Override
  public void onWindowFocusChanged(boolean hasFocus) {
    super.onWindowFocusChanged(hasFocus);
    if (!hasFocus) end();
  }

  private final class TestCanvas extends View {
    final RectF region = new RectF(0, 0, 1, 1);
    final Paint paint = new Paint(Paint.ANTI_ALIAS_FLAG);
    final int[] grid = new int[100];
    int covered;
    float sx, sy;
    float lastX = -1, lastY = -1;

    TestCanvas() {
      super(CoverageTestActivity.this);
      float l = prefs.getFloat("left", 0), t = prefs.getFloat("top", 0);
      float r = prefs.getFloat("right", 1), b = prefs.getFloat("bottom", 1);
      if (0 <= l && l < r && r <= 1 && 0 <= t && t < b && b <= 1) region.set(l, t, r, b);
      setContentDescription(tr("Coverage test canvas", "随机覆盖测试画布"));
    }

    void save() {
      prefs
          .edit()
          .putFloat("left", region.left)
          .putFloat("top", region.top)
          .putFloat("right", region.right)
          .putFloat("bottom", region.bottom)
          .apply();
    }

    void clear() {
      hits = 0;
      started = 0;
      Arrays.fill(grid, 0);
      covered = 0;
      lastX = lastY = -1;
      refresh();
      invalidate();
    }

    void localSample(float x, float y) {
      if (!running || getWidth() <= 0 || getHeight() <= 0) return;
      if (++grid[Sampling.cell(x, y)] == 1) covered++;
      lastX = region.left + x * region.width();
      lastY = region.top + y * region.height();
      invalidate();
    }

    @Override
    protected void onDraw(Canvas c) {
      super.onDraw(c);
      c.drawColor(Color.rgb(233, 240, 242));
      float w = getWidth(), h = getHeight();
      float left = region.left * w, top = region.top * h;
      float dx = region.width() * w / 10, dy = region.height() * h / 10;
      int max = 1;
      for (int n : grid) max = Math.max(max, n);
      for (int i = 0; i < 100; i++) {
        int alpha = grid[i] == 0 ? 10 : 40 + (int) (175.0 * grid[i] / max);
        paint.setColor(Color.argb(alpha, 8, 119, 97));
        float x = left + (i % 10) * dx, y = top + (i / 10) * dy;
        c.drawRect(x, y, x + dx - Math.min(1, dx / 8), y + dy - Math.min(1, dy / 8), paint);
      }
      paint.setColor(GREEN);
      paint.setStyle(Paint.Style.STROKE);
      paint.setStrokeWidth(dp(2));
      c.drawRect(region.left * w, region.top * h, region.right * w, region.bottom * h, paint);
      paint.setStyle(Paint.Style.FILL);
      if (lastX >= 0) {
        paint.setColor(Color.RED);
        c.drawCircle(lastX * w, lastY * h, dp(pressed ? 7 : 4), paint);
      }
    }

    @Override
    public boolean onTouchEvent(MotionEvent event) {
      if (running) return true;
      if (getWidth() <= 0 || getHeight() <= 0) return false;
      float x = Math.max(0, Math.min(1, event.getX() / getWidth()));
      float y = Math.max(0, Math.min(1, event.getY() / getHeight()));
      if (event.getActionMasked() == MotionEvent.ACTION_DOWN) {
        getParent().requestDisallowInterceptTouchEvent(true);
        sx = x;
        sy = y;
        return true;
      }
      if (event.getActionMasked() == MotionEvent.ACTION_UP) {
        getParent().requestDisallowInterceptTouchEvent(false);
        if (Math.abs(x - sx) >= .02f && Math.abs(y - sy) >= .02f) {
          region.set(Math.min(x, sx), Math.min(y, sy), Math.max(x, sx), Math.max(y, sy));
          save();
          clear();
        }
        performClick();
        return true;
      }
      if (event.getActionMasked() == MotionEvent.ACTION_CANCEL) {
        getParent().requestDisallowInterceptTouchEvent(false);
      }
      return true;
    }

    @Override
    public boolean performClick() {
      super.performClick();
      return true;
    }
  }
}
