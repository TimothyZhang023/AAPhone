use aaphone_core::{Host, adb::is_apk};
use serde::Serialize;
use std::{
    path::PathBuf,
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{DragDropEvent, Emitter, Manager, State, Window, ipc::Channel};
use uuid::Uuid;

const MAX_FILES: usize = 100;

struct Batch {
    id: Uuid,
    created: Instant,
    paths: Vec<PathBuf>,
}

// IPC can claim a native drop once. It cannot supply arbitrary local paths.
#[derive(Default)]
pub struct Drops {
    pending: Mutex<Option<Batch>>,
    busy: tokio::sync::Mutex<()>,
}

impl Drops {
    pub fn exclusive(&self) -> Result<tokio::sync::MutexGuard<'_, ()>, String> {
        self.busy.try_lock().map_err(|_| {
            "A transfer, installation or reconnection is in progress. Try again later.".into()
        })
    }
    fn claim(&self, id: Uuid) -> Result<Vec<PathBuf>, String> {
        self.pending
            .lock()
            .unwrap()
            .take_if(|b| b.id == id)
            .filter(|b| b.created.elapsed() < Duration::from_secs(15))
            .map(|b| b.paths)
            .ok_or_else(|| "The drop expired. Drop the files again.".into())
    }
}

#[derive(Clone, Serialize)]
#[serde(tag = "type", rename_all = "snake_case")]
enum Drag {
    Enter { count: usize, apks: usize },
    Leave,
    Drop { id: Uuid, count: usize },
    Rejected { message: &'static str },
}

pub fn handle(window: &Window, event: &DragDropEvent) {
    if window.label() != "main" {
        return;
    }
    let drops = window.state::<Drops>();
    let message = match event {
        DragDropEvent::Enter { paths, .. } => Drag::Enter {
            count: paths.len(),
            apks: paths.iter().filter(|p| is_apk(p)).count(),
        },
        DragDropEvent::Leave => Drag::Leave,
        DragDropEvent::Drop { paths, .. } => {
            if paths.is_empty() || paths.len() > MAX_FILES {
                Drag::Rejected {
                    message: "Drop 1–100 files at a time.",
                }
            } else if drops.busy.try_lock().is_err() {
                Drag::Rejected {
                    message: "A transfer is in progress. Drop the files again later.",
                }
            } else {
                let id = Uuid::new_v4();
                *drops.pending.lock().unwrap() = Some(Batch {
                    id,
                    created: Instant::now(),
                    paths: paths.clone(),
                });
                Drag::Drop {
                    id,
                    count: paths.len(),
                }
            }
        }
        _ => return,
    };
    let _ = window.emit("phone-drop", message);
}

#[derive(Serialize)]
pub struct Progress {
    index: usize,
    name: String,
    apk: bool,
}

#[derive(Serialize)]
struct TransferError {
    name: Option<String>,
    message: String,
}

#[derive(Serialize)]
pub struct Report {
    saved: Vec<String>,
    installed: Vec<String>,
    errors: Vec<TransferError>,
}

#[tauri::command]
pub async fn transfer_drop(
    host: State<'_, Host>,
    drops: State<'_, Drops>,
    serial: String,
    id: Uuid,
    progress: Channel<Progress>,
) -> Result<Report, String> {
    if !cfg!(windows) {
        return Err("File drop is available on Windows desktop only.".into());
    }
    let _busy = drops.exclusive()?;
    let paths = drops.claim(id)?;
    let mut report = Report {
        saved: vec![],
        installed: vec![],
        errors: vec![],
    };
    for (index, path) in paths.iter().enumerate() {
        if host.require_selected(&serial).await.is_err() {
            report.errors.push(TransferError {
                name: None,
                message: format!(
                    "The phone disconnected or changed. Items skipped · {}",
                    paths.len() - index
                ),
            });
            break;
        }
        let apk = is_apk(path);
        let name = path
            .file_name()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        progress
            .send(Progress {
                index: index + 1,
                name: name.clone(),
                apk,
            })
            .map_err(|_| "The transfer window closed.")?;
        match host.adb.transfer_file(&serial, path).await {
            Ok(file) if apk => report.installed.push(file),
            Ok(file) => report.saved.push(file),
            Err(e) => report.errors.push(TransferError {
                name: Some(name),
                message: e.to_string(),
            }),
        }
    }
    if report.errors.is_empty() {
        crate::logs::record(
            aaphone_core::preferences::LogLevel::Info,
            "transfer.completed",
        );
    } else {
        crate::logs::record(
            aaphone_core::preferences::LogLevel::Warn,
            "transfer.incomplete",
        );
    }
    Ok(report)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_drop_is_bound_to_its_id_and_consumed_once() {
        let state = Drops::default();
        let id = Uuid::new_v4();
        *state.pending.lock().unwrap() = Some(Batch {
            id,
            created: Instant::now(),
            paths: vec!["sample.apk".into()],
        });
        assert!(state.claim(Uuid::new_v4()).is_err());
        assert_eq!(state.claim(id).unwrap(), [PathBuf::from("sample.apk")]);
        assert!(state.claim(id).is_err());
    }
}
