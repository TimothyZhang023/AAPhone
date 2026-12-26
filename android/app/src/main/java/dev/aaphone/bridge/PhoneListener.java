package dev.aaphone.bridge;

import android.app.Notification;
import android.content.Context;
import android.content.SharedPreferences;
import android.content.pm.PackageManager;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Bundle;
import android.service.notification.NotificationListenerService;
import android.service.notification.StatusBarNotification;
import android.system.Os;
import android.system.OsConstants;
import android.util.Log;
import java.io.BufferedInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.UUID;
import org.json.JSONObject;

public final class PhoneListener extends NotificationListenerService {
  static final String PREFS = "bridge";
  static final String SOCKET = "aaphone_notifications_v1";
  static volatile boolean connected;
  static volatile boolean bound;
  static volatile String error;
  private static volatile PhoneListener current;
  private volatile int generation;
  private volatile LocalServerSocket server;
  private volatile LocalSocket client;
  private SharedPreferences prefs;
  private Outbox outbox;

  @Override
  public void onCreate() {
    super.onCreate();
    prefs = getSharedPreferences(PREFS, Context.MODE_PRIVATE);
    outbox = Outbox.get(this);
  }

  @Override
  public void onListenerConnected() {
    super.onListenerConnected();
    current = this;
    bound = true;
    restart(false);
  }

  @Override
  public void onListenerDisconnected() {
    disconnect();
    super.onListenerDisconnected();
  }

  @Override
  public void onDestroy() {
    disconnect();
    super.onDestroy();
  }

  private void disconnect() {
    if (current != this) return;
    current = null;
    bound = false;
    stopBridge();
    if (!NotificationAccess.granted(this)) Outbox.execute(() -> outbox.clear());
  }

  static void settingsChanged(Context context) {
    PhoneListener listener = current;
    if (listener != null) listener.restart(true);
    else Outbox.execute(Outbox.get(context)::clear);
  }

  private synchronized void restart(boolean clearQueue) {
    stopBridge();
    if (clearQueue) Outbox.execute(outbox::clear);
    error = null;
    if (!prefs.getBoolean("share", true)) return;
    final int id = generation;
    Thread thread = new Thread(() -> listen(id), "aaphone-local-bridge");
    thread.setDaemon(true);
    // A policy change must remove old content before any new socket can read it.
    Outbox.execute(
        () -> {
          if (id == generation) thread.start();
        });
  }

  private synchronized void stopBridge() {
    generation++;
    connected = false;
    SyncService.connectionChanged();
    LocalSocket active = client;
    LocalServerSocket listening = server;
    if (active != null) {
      try {
        active.shutdownInput();
      } catch (Exception ignored) {
      }
      try {
        active.close();
      } catch (IOException ignored) {
      }
    }
    if (listening != null) {
      try {
        Os.shutdown(listening.getFileDescriptor(), OsConstants.SHUT_RDWR);
      } catch (Exception ignored) {
      }
      try {
        listening.close();
      } catch (IOException ignored) {
      }
    }
    client = null;
    server = null;
  }

  private void listen(int id) {
    while (id == generation) {
      try (LocalServerSocket socket = new LocalServerSocket(SOCKET)) {
        synchronized (this) {
          if (id != generation) return;
          server = socket;
        }
        error = null;
        while (id == generation) {
          try (LocalSocket peer = socket.accept()) {
            int uid = peer.getPeerCredentials().getUid();
            // adbd connects as shell (or root on a userdebug build). No network permission.
            if (uid != 2000 && uid != 0) continue;
            synchronized (this) {
              if (id != generation) return;
              client = peer;
            }
            serve(peer, id);
          } catch (Exception ex) {
            if (id != generation) return;
            if (client == null) throw ex;
          } finally {
            synchronized (this) {
              if (id == generation) {
                client = null;
                connected = false;
                SyncService.connectionChanged();
              }
            }
          }
        }
      } catch (Exception ex) {
        if (id != generation) return;
        error = getString(R.string.bridge_error);
        Log.w("AAPhone", "Bridge unavailable: " + ex.getClass().getSimpleName());
        try {
          Thread.sleep(2500);
        } catch (InterruptedException ignored) {
          return;
        }
      }
    }
  }

  private String statusFrame(String kind) throws Exception {
    JSONObject background =
        new JSONObject()
            .put("running", SyncService.running())
            .put("battery_exempt", BackgroundActivity.exempt(this))
            .put("restricted", BackgroundActivity.restricted(this));
    return new JSONObject().put("kind", kind).put("v", 1).put("background", background).toString();
  }

  private void serve(LocalSocket peer, int id) throws Exception {
    peer.setSoTimeout(10000);
    // readLine bounds each reply to 64 bytes. Buffer the socket so an ACK
    // does not require a separate kernel read for every character.
    InputStream input = new BufferedInputStream(peer.getInputStream(), 128);
    OutputStream output = peer.getOutputStream();
    send(output, statusFrame("hello"));
    if (!"READY 1".equals(readLine(input))) return;
    synchronized (this) {
      if (id != generation) return;
      connected = true;
      SyncService.connectionChanged();
    }
    while (id == generation) {
      String next = outbox.peek();
      if (id != generation) return;
      if (next == null) {
        send(output, statusFrame("ping"));
        if (!"PONG".equals(readLine(input))) return;
      } else {
        String key = new JSONObject(next).getString("id");
        send(output, next);
        if (!("ACK " + key).equals(readLine(input))) return;
        outbox.ack(key);
        TestNotification.delivered(prefs, key);
      }
    }
  }

  private static String readLine(InputStream in) throws IOException {
    StringBuilder buf = new StringBuilder();
    while (buf.length() < 64) {
      int ch = in.read();
      if (ch == '\n') return buf.toString();
      if (ch < 32 || ch > 126) break;
      buf.append((char) ch);
    }
    throw new IOException("Invalid reply");
  }

  private static void send(OutputStream out, String data) throws IOException {
    out.write((data + "\n").getBytes(StandardCharsets.UTF_8));
    out.flush();
  }

  @Override
  public void onNotificationPosted(StatusBarNotification sbn) {
    if (sbn == null || current != this || !bound || !prefs.getBoolean("share", true)) return;
    Notification notification = sbn.getNotification();
    if (sbn.isOngoing()
        || (notification.flags
                & (Notification.FLAG_GROUP_SUMMARY | Notification.FLAG_FOREGROUND_SERVICE))
            != 0
        || (getPackageName().equals(sbn.getPackageName())
            && SyncService.CHANNEL.equals(notification.getChannelId()))) return;
    int id = generation;
    Outbox.execute(() -> collect(sbn, id));
  }

  private void collect(StatusBarNotification sbn, int id) {
    try {
      String pkg = sbn.getPackageName();
      String allowed = prefs.getString("packages", "");
      if (!NotificationPolicy.allows(allowed, pkg, getPackageName())) return;
      Notification n = sbn.getNotification();
      Bundle extras = n.extras;
      if (extras == null) return;
      NotificationPolicy.Preview preview =
          NotificationPolicy.preview(
              extras.getCharSequence(Notification.EXTRA_TITLE),
              extras.getCharSequence(Notification.EXTRA_BIG_TEXT),
              extras.getCharSequence(Notification.EXTRA_TEXT),
              n.visibility == Notification.VISIBILITY_SECRET,
              prefs.getBoolean("titles", false));
      if (preview == null) return;
      String app = pkg;
      try {
        PackageManager pm = getPackageManager();
        app = NotificationPolicy.clean(pm.getApplicationLabel(pm.getApplicationInfo(pkg, 0)), 96);
      } catch (PackageManager.NameNotFoundException ignored) {
      }
      String key = UUID.randomUUID().toString();
      String payload =
          new JSONObject()
              .put("kind", "posted")
              .put("id", key)
              .put("posted_at", sbn.getPostTime())
              .put("package", pkg)
              .put("app", app)
              .put("title", preview.title)
              .put("body", preview.body)
              .put("redacted", preview.redacted)
              .toString();
      synchronized (this) {
        if (id == generation && bound && prefs.getBoolean("share", true)) {
          TestNotification.track(prefs, sbn, getPackageName(), key);
          outbox.push(key, payload);
        }
      }
    } catch (Exception e) {
      Log.w("AAPhone", "Notification skipped: " + e.getClass().getSimpleName());
    }
  }
}
