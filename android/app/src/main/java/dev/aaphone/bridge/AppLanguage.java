package dev.aaphone.bridge;

import android.content.Context;
import android.content.res.Configuration;
import java.text.DateFormat;
import java.util.Date;
import java.util.Locale;

/** The companion has its own preference. Do not change Android or notification source locales. */
final class AppLanguage {
  private static final String KEY = "language";

  private AppLanguage() {}

  static boolean chinese(Context context) {
    return "zh-CN".equals(SyncService.prefs(context).getString(KEY, "en"));
  }

  static void save(Context context, boolean chinese) {
    SyncService.prefs(context).edit().putString(KEY, chinese ? "zh-CN" : "en").apply();
    SyncService.languageChanged();
  }

  static Context localized(Context context) {
    Configuration override = new Configuration();
    override.setLocale(chinese(context) ? Locale.SIMPLIFIED_CHINESE : Locale.ENGLISH);
    return context.createConfigurationContext(override);
  }

  static String time(Context localized, long millis) {
    Locale locale = localized.getResources().getConfiguration().getLocales().get(0);
    return DateFormat.getTimeInstance(DateFormat.MEDIUM, locale).format(new Date(millis));
  }
}
