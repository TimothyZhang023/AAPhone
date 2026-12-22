package dev.aaphone.bridge;

import android.app.NotificationManager;
import android.content.ComponentName;
import android.content.Context;
import android.os.Build;
import android.provider.Settings;

final class NotificationAccess {
  private NotificationAccess() {}

  static boolean granted(Context context) {
    ComponentName component = new ComponentName(context, PhoneListener.class);
    if (Build.VERSION.SDK_INT >= 27) {
      return context
          .getSystemService(NotificationManager.class)
          .isNotificationListenerAccessGranted(component);
    }
    String raw =
        Settings.Secure.getString(context.getContentResolver(), "enabled_notification_listeners");
    if (raw == null) return false;
    for (String entry : raw.split(":")) {
      if (component.equals(ComponentName.unflattenFromString(entry))) return true;
    }
    return false;
  }
}
