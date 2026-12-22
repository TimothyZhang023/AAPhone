package dev.aaphone.bridge;

import android.content.BroadcastReceiver;
import android.content.Context;
import android.content.Intent;

/** Only restore a user-enabled session after unlock or replacement of this package. */
public final class SyncReceiver extends BroadcastReceiver {
  static final String STOP = "dev.aaphone.bridge.STOP_FOREGROUND";

  @Override
  public void onReceive(Context context, Intent intent) {
    String action = intent.getAction();
    if (STOP.equals(action)) SyncService.setEnabled(context, false);
    else if (Intent.ACTION_BOOT_COMPLETED.equals(action)
        || Intent.ACTION_MY_PACKAGE_REPLACED.equals(action)) {
      SyncService.restore(context);
    }
  }
}
