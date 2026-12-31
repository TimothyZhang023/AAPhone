use crate::adb::{endpoint, unsupported_serial, valid_package};
use anyhow::{Context, Result, ensure};
use regex::Regex;
use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};
use std::{
    path::{Path, PathBuf},
    sync::{Arc, LazyLock, Mutex, MutexGuard},
    time::{Duration, SystemTime, UNIX_EPOCH},
};
use uuid::Uuid;

pub fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

const RETAIN: i64 = 7 * 24 * 60 * 60 * 1000;
const LIMIT: i64 = 5000;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Incoming {
    pub id: String,
    pub posted_at: i64,
    pub package: String,
    pub app: String,
    pub title: String,
    pub body: String,
    pub redacted: bool,
}

impl Incoming {
    pub fn sanitize(&mut self) -> Result<()> {
        ensure!(
            Uuid::try_parse(&self.id)?.to_string() == self.id,
            "Invalid notification ID."
        );
        ensure!(valid_package(&self.package), "Invalid source package name.");
        ensure!(
            self.posted_at >= 0 && self.posted_at <= 9_000_000_000_000_000,
            "Invalid notification timestamp."
        );
        self.app = clean(&self.app, 96);
        self.title = clean(&self.title, 256);
        self.body = clean(&self.body, 2048);
        self.redacted |= sensitive(&self.title)
            || sensitive(&self.body)
            || sensitive(&format!("{} {}", self.title, self.body));
        if self.redacted {
            self.title = "Sensitive notification content hidden".into();
            self.body.clear();
        }
        Ok(())
    }
}

pub(crate) fn clean(s: &str, limit: usize) -> String {
    s.chars()
        .filter(|c| {
            !matches!(c,'\u{202a}'..='\u{202e}' | '\u{2066}'..='\u{2069}')
                && (!c.is_control() || matches!(c, '\n' | '\t'))
        })
        .take(limit)
        .collect()
}

pub(crate) fn sensitive(s: &str) -> bool {
    static MATCHER: LazyLock<Regex> = LazyLock::new(|| {
        Regex::new(
        r"(?i)验证码|校验码|动态(码|密码|口令)|一次性(密码|口令|代码)|登录码|安全码|支付(码|密码)|取件码|提取码|已隐藏敏感|sensitive notification content hidden|\b(otp|passcode|password|2fa|pin)\b|(verification|security|access|login|one[ -]time|sign[ -]in|auth(entication)?)[ -]?(code|pin|password)|\bcode\s*(is|:|=)?\s*\d{4,8}"
    ).expect("notification regex")
    });
    MATCHER.is_match(s)
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Notification {
    pub id: i64,
    pub serial: String,
    pub posted_at: i64,
    pub received_at: i64,
    pub package: String,
    pub app: String,
    pub title: String,
    pub body: String,
    pub redacted: bool,
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
#[serde(default, deny_unknown_fields)]
pub struct Query {
    pub serial: Option<String>,
    pub package: Option<String>,
    pub keyword: Option<String>,
    pub since_ms: Option<i64>,
    pub after_id: Option<i64>,
    pub before_id: Option<i64>,
    pub limit: Option<u32>,
    pub exclude_redacted: bool,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct Page {
    pub items: Vec<Notification>,
    pub next_cursor: i64,
    pub next_before: Option<i64>,
    pub has_more: bool,
}

#[derive(Default, Serialize, Deserialize, Clone, Debug)]
pub struct Settings {
    pub selected: Option<String>,
    pub wireless: Option<String>,
}

#[derive(Debug, Serialize, Deserialize, PartialEq, Clone, Copy)]
pub struct Background {
    pub running: bool,
    pub battery_exempt: bool,
    pub restricted: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
pub struct Link {
    pub serial: Option<String>,
    pub state: String,
    pub updated_at: i64,
    pub detail: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub background: Option<Background>,
}

#[derive(Clone)]
pub struct Store {
    conn: Arc<Mutex<Connection>>,
    pub dir: Arc<PathBuf>,
}

impl Store {
    pub fn local() -> Result<Self> {
        let dir = std::env::var_os("AAPHONE_DATA_DIR")
            .filter(|s| !s.is_empty())
            .map(PathBuf::from)
            .or_else(|| dirs::data_local_dir().map(|d| d.join("AAPhone")))
            .context("Could not locate the application data folder.")?;
        Self::open(&dir)
    }

    pub fn open(dir: &Path) -> Result<Self> {
        let path = dir.join("notifications.sqlite3");
        let mut folders = std::fs::DirBuilder::new();
        folders.recursive(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::DirBuilderExt;
            folders.mode(0o700);
        }
        folders.create(dir)?;
        // SQLite derives journal and WAL permissions from the database file.
        // Set the initial mode even in an existing user-selected data directory.
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            std::fs::OpenOptions::new()
                .write(true)
                .create(true)
                .truncate(false)
                .mode(0o600)
                .open(&path)?;
        }
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.execute_batch(
            "
            PRAGMA journal_mode=WAL;
            PRAGMA synchronous=FULL;
            PRAGMA secure_delete=ON;
            CREATE TABLE IF NOT EXISTS events(
                id INTEGER PRIMARY KEY AUTOINCREMENT, event_key TEXT UNIQUE NOT NULL,
                serial TEXT NOT NULL, posted_at INTEGER NOT NULL, received_at INTEGER NOT NULL,
                package TEXT NOT NULL, app TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL,
                redacted INTEGER NOT NULL
            );
            CREATE INDEX IF NOT EXISTS events_serial_id ON events(serial,id);
            CREATE INDEX IF NOT EXISTS events_package_id ON events(package,id);
            CREATE INDEX IF NOT EXISTS events_receive ON events(received_at);
            CREATE TABLE IF NOT EXISTS config(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        ",
        )?;
        let store = Self {
            conn: Arc::new(Mutex::new(conn)),
            dir: Arc::new(dir.into()),
        };
        store.prune()?;
        Ok(store)
    }

    fn lock(&self) -> Result<MutexGuard<'_, Connection>> {
        self.conn
            .lock()
            .map_err(|_| anyhow::anyhow!("Could not lock the notification database."))
    }

    pub(crate) fn setting<T: serde::de::DeserializeOwned + Default>(
        &self,
        name: &str,
    ) -> Result<T> {
        // Live input checks the current selection for every gesture. Reuse
        // the compiled statement, never cache the selected device itself.
        let raw = self
            .lock()?
            .prepare_cached("SELECT value FROM config WHERE key=?1")?
            .query_row([name], |row| row.get::<_, String>(0))
            .optional()?;
        Ok(match raw {
            Some(value) => serde_json::from_str(&value)?,
            None => T::default(),
        })
    }

    pub(crate) fn set<T: Serialize>(&self, name: &str, value: &T) -> Result<()> {
        self.lock()?.execute(
            "INSERT OR REPLACE INTO config VALUES(?1,?2)",
            [name, &serde_json::to_string(value)?],
        )?;
        Ok(())
    }

    pub fn settings(&self) -> Result<Settings> {
        // Upgrades can leave stale test targets. Never reconnect to those addresses.
        let mut settings: Settings = self.setting("settings")?;
        settings.selected = settings.selected.filter(|s| !unsupported_serial(s));
        settings.wireless = settings.wireless.filter(|s| endpoint(s).is_ok());
        Ok(settings)
    }
    pub fn save_settings(&self, value: &Settings) -> Result<()> {
        self.set("settings", value)
    }
    pub fn link(&self) -> Result<Link> {
        let mut link: Link = self.setting("link")?;
        if now().abs_diff(link.updated_at) > 16000 {
            link.state = "offline".to_owned();
            link.detail = None;
            link.background = None;
        }
        Ok(link)
    }
    pub(crate) fn mark(
        &self,
        serial: Option<&str>,
        state: &str,
        detail: Option<String>,
        background: Option<Background>,
    ) -> Result<()> {
        self.set(
            "link",
            &Link {
                serial: serial.map(String::from),
                state: state.into(),
                updated_at: now(),
                detail,
                background,
            },
        )
    }

    pub fn prune(&self) -> Result<()> {
        let conn = self.lock()?;
        conn.execute(
            "DELETE FROM events WHERE received_at < ?1",
            [now() - RETAIN],
        )?;
        conn.execute("DELETE FROM events WHERE id <= (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?1)", [LIMIT])?;
        Ok(())
    }

    pub fn clear(&self, serial: Option<&str>) -> Result<usize> {
        let conn = self.lock()?;
        let count = conn.execute(
            "DELETE FROM events WHERE ?1 IS NULL OR serial = ?1",
            [serial],
        )?;
        let _ = conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)");
        Ok(count)
    }

    pub fn record(&self, serial: &str, mut event: Incoming) -> Result<bool> {
        event.sanitize()?;
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let created = tx.execute("INSERT INTO events(event_key,serial,posted_at,received_at,package,app,title,body,redacted)
            SELECT ?1,?2,?3,?4,?5,?6,?7,?8,?9 WHERE NOT EXISTS (SELECT 1 FROM events WHERE event_key=?1)",
            params![event.id,serial,event.posted_at,now(),event.package,event.app,event.title,event.body,event.redacted])? > 0;
        if created {
            tx.execute("DELETE FROM events WHERE id <= (SELECT id FROM events ORDER BY id DESC LIMIT 1 OFFSET ?1)", [LIMIT])?;
        }
        tx.commit()?;
        Ok(created)
    }

    /// Compare only on this connection. SQLite data_version catches commits
    /// by other receivers, total_changes catches local writes (including
    /// clears), and the indexed lower bound changes as records expire.
    pub fn inbox_revision(&self) -> Result<(i64, i64, Option<i64>)> {
        Ok(self
            .lock()?
            .prepare_cached(
                "SELECT data_version, total_changes(),
             (SELECT min(received_at) FROM events WHERE received_at >= ?1)
             FROM pragma_data_version",
            )?
            .query_row([now() - RETAIN], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))?)
    }

    pub fn cursor(&self) -> Result<i64> {
        high_water(&*self.lock()?)
    }

    /// A single SQLite snapshot covers both the high watermark and rows. Never skip a matching
    /// item that raced with a wake-up or advance past a truncated forward page.
    pub fn query(&self, q: &Query) -> Result<Page> {
        let limit = q.limit.unwrap_or(20);
        ensure!(
            (1..=100).contains(&limit),
            "Set limit to a value from 1 to 100."
        );
        ensure!(
            q.keyword.as_ref().is_none_or(|s| s.len() <= 512),
            "The search term is too long."
        );
        ensure!(
            q.package.as_deref().is_none_or(valid_package),
            "Enter the full Android package name."
        );
        ensure!(
            q.after_id.unwrap_or(0) >= 0
                && q.before_id.unwrap_or(0) >= 0
                && q.since_ms.unwrap_or(0) >= 0,
            "Cursors and timestamps must be nonnegative."
        );
        ensure!(
            q.before_id.is_none() || q.after_id.is_none(),
            "Choose one pagination direction."
        );
        let mut conn = self.lock()?;
        let tx = conn.transaction()?;
        let high = high_water(&tx)?;
        let forward = q.after_id.is_some();
        let order = if forward { "ASC" } else { "DESC" };
        let sql = format!("SELECT id,serial,posted_at,received_at,package,app,title,body,redacted FROM events
            WHERE (?1 IS NULL OR serial=?1) AND (?2 IS NULL OR package=?2)
            AND (?3 IS NULL OR instr(lower(app||char(10)||package||char(10)||title||char(10)||body),lower(?3))>0)
            AND received_at>=?4 AND id>?5 AND (?6=0 OR redacted=0) AND (?8 IS NULL OR id<?8)
            ORDER BY id {order} LIMIT ?7");
        let mut items = tx
            .prepare_cached(&sql)?
            .query_map(
                params![
                    q.serial,
                    q.package,
                    q.keyword,
                    q.since_ms.unwrap_or(0).max(now() - RETAIN),
                    q.after_id.unwrap_or(0),
                    q.exclude_redacted,
                    limit + 1,
                    q.before_id
                ],
                |r| {
                    Ok(Notification {
                        id: r.get(0)?,
                        serial: r.get(1)?,
                        posted_at: r.get(2)?,
                        received_at: r.get(3)?,
                        package: r.get(4)?,
                        app: r.get(5)?,
                        title: r.get(6)?,
                        body: r.get(7)?,
                        redacted: r.get(8)?,
                    })
                },
            )?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let has_more = items.len() > limit as usize;
        items.truncate(limit as usize);
        let next_cursor = if forward && has_more {
            items.last().unwrap().id
        } else {
            high.max(q.after_id.unwrap_or(0))
        };
        let next_before = if !forward && has_more {
            items.last().map(|n| n.id)
        } else {
            None
        };
        Ok(Page {
            items,
            next_cursor,
            next_before,
            has_more,
        })
    }
}

fn high_water(conn: &Connection) -> Result<i64> {
    Ok(conn.query_row(
        "SELECT coalesce((SELECT seq FROM sqlite_sequence WHERE name='events'),0)",
        [],
        |r| r.get(0),
    )?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn new_notification_files_are_private_without_changing_the_parent() -> Result<()> {
        use std::os::unix::fs::PermissionsExt;
        let parent = tempfile::tempdir()?;
        let original = parent.path().metadata()?.permissions().mode();
        let dir = parent.path().join("data");
        let db = Store::open(&dir)?;
        assert_eq!(parent.path().metadata()?.permissions().mode(), original);
        assert_eq!(dir.metadata()?.permissions().mode() & 0o077, 0);
        for file in std::fs::read_dir(&dir)? {
            assert_eq!(file?.metadata()?.permissions().mode() & 0o077, 0);
        }
        drop(db);
        Ok(())
    }

    fn sample(body: &str) -> Incoming {
        Incoming {
            id: Uuid::new_v4().to_string(),
            posted_at: now(),
            package: "com.example".into(),
            app: "测试".into(),
            title: "晚餐".into(),
            body: body.into(),
            redacted: false,
        }
    }

    #[test]
    fn ignore_obsolete_targets_and_keep_phone_settings() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Store::open(dir.path())?;
        db.save_settings(&Settings {
            selected: Some("emulator-5554".into()),
            wireless: Some("127.0.0.1:5555".into()),
        })?;
        let loaded = db.settings()?;
        assert!(loaded.selected.is_none() && loaded.wireless.is_none());
        let phone = Settings {
            selected: Some("USB-PHONE".into()),
            wireless: Some("192.168.50.1:32321".into()),
        };
        db.save_settings(&phone)?;
        let loaded = db.settings()?;
        assert_eq!(loaded.selected, phone.selected);
        assert_eq!(loaded.wireless, phone.wireless);
        Ok(())
    }
    #[test]
    fn inbox_revision_tracks_local_external_and_expiring_rows() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = Store::open(dir.path())?;
        let b = Store::open(dir.path())?;
        let empty = a.inbox_revision()?;
        assert_eq!(empty.2, None);
        let _ = a.query(&Query::default())?;
        assert_eq!(empty, a.inbox_revision()?);
        a.record("A", sample("one"))?;
        let local = a.inbox_revision()?;
        assert_ne!(empty, local);
        assert!(local.2.is_some());
        b.record("B", sample("two"))?;
        let remote = a.inbox_revision()?;
        assert_ne!(local.0, remote.0);
        let cursor = a.cursor()?;
        b.clear(Some("B"))?;
        assert_ne!(remote, a.inbox_revision()?);
        assert_eq!(a.cursor()?, cursor);
        a.lock()?.execute("UPDATE events SET received_at=1", [])?;
        assert_eq!(a.inbox_revision()?.2, None);
        let expired = a.inbox_revision()?;
        a.clear(None)?;
        assert_ne!(expired, a.inbox_revision()?);
        Ok(())
    }

    #[test]
    fn durable_dedupe_and_cursor() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let a = Store::open(dir.path())?;
        let b = Store::open(dir.path())?;
        let event = sample("Kitchen %_");
        assert!(a.record("A", event.clone())?);
        let cursor = a.cursor()?;
        assert!(!b.record("B", event)?);
        assert_eq!(b.cursor()?, cursor, "a retry must not trigger subscribers");
        let first = b.query(&Query::default())?;
        assert_eq!(first.items.len(), 1);
        assert_eq!(
            b.query(&Query {
                keyword: Some("%_".into()),
                ..Default::default()
            })?
            .items
            .len(),
            1
        );
        assert!(a.record("A", sample("您的验证码 123456"))?);
        assert!(a.record("A", sample("Soon"))?);
        assert!(a.record("A", sample("Late"))?);
        let mut query = Query {
            after_id: Some(first.next_cursor),
            limit: Some(1),
            ..Default::default()
        };
        let second = b.query(&query)?;
        assert!(second.has_more && second.items[0].redacted);
        assert!(second.items[0].body.is_empty());
        query.after_id = Some(second.next_cursor);
        let third = b.query(&query)?;
        assert_eq!(third.items[0].body, "Soon");
        query.after_id = Some(third.next_cursor);
        assert_eq!(a.query(&query)?.items[0].body, "Late");
        let high = a.cursor()?;
        assert_eq!(b.clear(Some("A"))?, 4);
        assert_eq!(a.cursor()?, high);
        assert_eq!(a.query(&Query::default())?.items.len(), 0);
        Ok(())
    }

    #[test]
    fn older_pages_stay_stable_while_new_rows_arrive() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Store::open(dir.path())?;
        for value in ["first", "second", "third"] {
            db.record("A", sample(value))?;
        }
        let first = db.query(&Query {
            limit: Some(2),
            ..Default::default()
        })?;
        db.record("A", sample("fourth"))?;
        let older = db.query(&Query {
            before_id: first.next_before,
            ..Default::default()
        })?;
        assert_eq!(older.items.len(), 1);
        assert_eq!(older.items[0].body, "first");
        let newer = db.query(&Query {
            after_id: Some(first.next_cursor),
            ..Default::default()
        })?;
        assert_eq!(newer.items[0].body, "fourth");
        assert!(
            db.query(&Query {
                after_id: Some(0),
                before_id: first.next_before,
                ..Default::default()
            })
            .is_err()
        );
        Ok(())
    }
    #[test]
    fn filter_and_retention() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let db = Store::open(dir.path())?;
        db.record("one", sample("Go 🥣"))?;
        db.record("two", sample("GO"))?;
        db.record("one", sample("OTP: 1234"))?;
        let page = db.query(&Query {
            serial: Some("one".into()),
            exclude_redacted: true,
            keyword: Some("go".into()),
            ..Default::default()
        })?;
        assert_eq!(page.items.len(), 1);
        db.lock()?
            .execute("UPDATE events SET received_at=1 WHERE serial='one'", [])?;
        assert_eq!(db.query(&Query::default())?.items.len(), 1);
        db.prune()?;
        assert_eq!(db.clear(None)?, 1);
        Ok(())
    }
}
