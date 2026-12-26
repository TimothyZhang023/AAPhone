package dev.aaphone.bridge;

import android.content.ContentValues;
import android.content.Context;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import java.util.concurrent.Executor;
import java.util.concurrent.Executors;

/** At-least-once delivery. Only the event currently acknowledged by the host is removed. */
final class Outbox extends SQLiteOpenHelper {
  // Serialize policy changes, collection and UI reads without blocking Android's main thread.
  private static final Executor IO = Executors.newSingleThreadExecutor();
  private static Outbox instance;

  // All writes go through this process and this monitor. Unknown on startup
  // so unacknowledged rows survive a process restart. Never cache a payload.
  private boolean knownEmpty;

  static void execute(Runnable work) {
    IO.execute(work);
  }

  private static final long RETAIN_MS = 24L * 60 * 60 * 1000;

  static synchronized Outbox get(Context context) {
    if (instance == null) instance = new Outbox(context.getApplicationContext());
    return instance;
  }

  private Outbox(Context context) {
    super(context, "outbox.db", null, 1);
  }

  @Override
  public void onCreate(SQLiteDatabase db) {
    db.execSQL(
        "CREATE TABLE queue (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL,"
            + " created INTEGER NOT NULL, payload TEXT NOT NULL)");
  }

  @Override
  public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
    throw new IllegalStateException("Unsupported queue schema");
  }

  private void prune(SQLiteDatabase db) {
    db.delete(
        "queue",
        "created < ?",
        new String[] {String.valueOf(System.currentTimeMillis() - RETAIN_MS)});
  }

  synchronized void push(String id, String payload) {
    SQLiteDatabase db = getWritableDatabase();
    db.beginTransaction();
    try {
      ContentValues row = new ContentValues();
      row.put("id", id);
      row.put("created", System.currentTimeMillis());
      row.put("payload", payload);
      db.insertOrThrow("queue", null, row);
      prune(db);
      db.execSQL(
          "DELETE FROM queue WHERE seq <= (SELECT seq FROM queue ORDER BY seq DESC LIMIT 1 OFFSET"
              + " 300)");
      db.setTransactionSuccessful();
    } finally {
      db.endTransaction();
    }
    knownEmpty = false;
    notifyAll();
  }

  synchronized String peek() throws InterruptedException {
    String next = first();
    if (next != null) return next;
    wait(3000);
    return first();
  }

  private String first() {
    if (knownEmpty) return null;
    SQLiteDatabase db = getWritableDatabase();
    prune(db);
    try (Cursor row = db.rawQuery("SELECT payload FROM queue ORDER BY seq LIMIT 1", null)) {
      if (row.moveToFirst()) return row.getString(0);
      knownEmpty = true;
      return null;
    }
  }

  synchronized void ack(String id) {
    getWritableDatabase().delete("queue", "id = ?", new String[] {id});
  }

  synchronized void clear() {
    getWritableDatabase().delete("queue", null, null);
    knownEmpty = true;
    notifyAll();
  }

  synchronized long count() {
    if (knownEmpty) return 0;
    SQLiteDatabase db = getWritableDatabase();
    prune(db);
    try (Cursor row = db.rawQuery("SELECT count(*) FROM queue", null)) {
      row.moveToFirst();
      long size = row.getLong(0);
      knownEmpty = size == 0;
      return size;
    }
  }
}
