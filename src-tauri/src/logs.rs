//! The desktop journal accepts only static event descriptions. Never send
//! external strings, process output, credentials or phone contents to it.
use aaphone_core::preferences::{LogLevel, Preferences};
use std::{
    fs::{self, OpenOptions},
    io::{self, Write},
    path::{Path, PathBuf},
    sync::{
        Arc, OnceLock,
        atomic::{AtomicBool, AtomicU8, Ordering::Relaxed},
        mpsc,
    },
    time::Duration,
};
use time::{OffsetDateTime, format_description::well_known::Rfc3339};

const FILES: [&str; 3] = ["aaphone.log", "aaphone.1.log", "aaphone.2.log"];
static JOURNAL: OnceLock<Journal> = OnceLock::new();

struct Journal {
    sender: mpsc::SyncSender<Record>,
    level: AtomicU8,
    size_mb: AtomicU8,
    problem: Arc<AtomicBool>,
}
enum Record {
    Event(OffsetDateTime, LogLevel, &'static str, u8),
    Flush(mpsc::Sender<()>),
}

fn append(dir: &Path, text: &str, limit: u64) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let file = dir.join(FILES[0]);
    if fs::metadata(&file).is_ok_and(|m| m.len() + text.len() as u64 > limit) {
        for pair in FILES.windows(2).rev() {
            let from = dir.join(pair[0]);
            if from.try_exists()? {
                fs::rename(from, dir.join(pair[1]))?;
            }
        }
    }
    let mut options = OpenOptions::new();
    options.append(true).create(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(file)?.write_all(text.as_bytes())
}

impl Journal {
    fn start(dir: PathBuf, prefs: Preferences) -> io::Result<Self> {
        let (sender, receiver) = mpsc::sync_channel(256);
        let problem = Arc::new(AtomicBool::new(false));
        let flag = problem.clone();
        std::thread::Builder::new()
            .name("local-log".into())
            .spawn(move || {
                for record in receiver {
                    match record {
                        Record::Event(at, level, event, size) => {
                            let stamp = at.format(&Rfc3339).unwrap_or_default();
                            let line = format!("{stamp} [{level:?}] {event}\n");
                            flag.store(
                                append(&dir, &line, u64::from(size) * 1024 * 1024).is_err(),
                                Relaxed,
                            );
                        }
                        Record::Flush(done) => {
                            let _ = done.send(());
                        }
                    }
                }
            })?;
        Ok(Self {
            sender,
            level: AtomicU8::new(prefs.log_level as u8),
            size_mb: AtomicU8::new(prefs.log_size_mb),
            problem,
        })
    }

    fn update(&self, prefs: Preferences) {
        self.level.store(prefs.log_level as u8, Relaxed);
        self.size_mb.store(prefs.log_size_mb, Relaxed);
    }
    fn send(&self, level: LogLevel, event: &'static str) {
        if level != LogLevel::Off && level as u8 <= self.level.load(Relaxed) {
            let size = self.size_mb.load(Relaxed);
            // Do not stall input or video if disk I/O is temporarily slow.
            let _ =
                self.sender
                    .try_send(Record::Event(OffsetDateTime::now_utc(), level, event, size));
        }
    }
    fn flush(&self) {
        let (sender, receiver) = mpsc::channel();
        if self.sender.try_send(Record::Flush(sender)).is_ok() {
            let _ = receiver.recv_timeout(Duration::from_millis(800));
        }
    }
}

pub fn configure(dir: &Path, prefs: Preferences) {
    if let Some(journal) = JOURNAL.get() {
        journal.update(prefs);
    } else if let Ok(journal) = Journal::start(dir.join("logs"), prefs) {
        let _ = JOURNAL.set(journal);
    }
}

pub fn problem() -> bool {
    JOURNAL.get().is_none_or(|j| j.problem.load(Relaxed))
}

pub fn record(level: LogLevel, event: &'static str) {
    if let Some(journal) = JOURNAL.get() {
        journal.send(level, event);
    }
}

pub fn shutdown() {
    record(LogLevel::Info, "app.exit");
    if let Some(journal) = JOURNAL.get() {
        journal.flush();
    }
}

pub fn connection(healthy: bool, active: bool, live: bool) {
    use LogLevel::*;
    static PREVIOUS: AtomicU8 = AtomicU8::new(0);
    let (state, level, event) = if !healthy {
        (1, Warn, "adb.unavailable")
    } else if !active {
        (2, Info, "phone.disconnected_or_unselected")
    } else if live {
        (3, Info, "phone.connected receiver.live")
    } else {
        (4, Info, "phone.connected receiver.inactive")
    };
    if PREVIOUS.swap(state, Relaxed) != state {
        record(level, event);
    } else {
        record(Trace, "status.poll");
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn default_info_can_be_changed_without_restart() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        let journal = Journal::start(dir.path().into(), Preferences::default())?;
        journal.send(LogLevel::Debug, "hidden");
        journal.send(LogLevel::Info, "started");
        journal.update(Preferences {
            log_level: LogLevel::Debug,
            ..Preferences::default()
        });
        journal.send(LogLevel::Debug, "visible");
        journal.update(Preferences {
            log_level: LogLevel::Off,
            ..Preferences::default()
        });
        journal.send(LogLevel::Error, "disabled");
        journal.flush();
        let contents = fs::read_to_string(dir.path().join(FILES[0]))?;
        assert_eq!(contents.lines().count(), 2);
        assert!(contents.contains("[Info] started") && contents.contains("[Debug] visible"));
        Ok(())
    }

    #[test]
    fn rotation_is_bounded() -> io::Result<()> {
        let dir = tempfile::tempdir()?;
        for line in ["A", "B", "C", "D"] {
            append(dir.path(), line, 1)?;
        }
        for (file, expected) in FILES.iter().zip(["D", "C", "B"]) {
            assert_eq!(fs::read_to_string(dir.path().join(file))?, expected);
        }
        assert_eq!(fs::read_dir(dir.path())?.count(), FILES.len());
        Ok(())
    }
}
