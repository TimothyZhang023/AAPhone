//! Output from the selected phone only. One outstanding read and a bounded
//! queue keep a stalled WebView from accumulating seconds of stale sound.
use super::{MirrorSlot, Reply, message};
use aaphone_core::{
    Host,
    mirror::{Audio, AudioCodec},
};
use std::{sync::Arc, time::Duration};
use tauri::{State, ipc::Response};
use tokio::{
    sync::{Mutex, mpsc},
    task::JoinHandle,
    time::{Instant, timeout},
};

const IDLE: Duration = Duration::from_secs(5);
const MAX_AGE: Duration = Duration::from_millis(120);
const QUEUE: usize = 8;

struct Packet {
    at: Instant,
    bytes: Vec<u8>,
}
impl Packet {
    fn header(&self) -> bool {
        self.bytes[0] & 0x40 != 0
    }
}

#[derive(Default)]
pub(super) struct OutputSlot(Mutex<Option<Playback>>);
struct Playback {
    serial: String,
    id: u32,
    reader: Arc<Mutex<mpsc::Receiver<Packet>>>,
    task: JoinHandle<()>,
}
impl Drop for Playback {
    fn drop(&mut self) {
        self.task.abort();
    }
}
impl OutputSlot {
    pub(super) async fn retain(&self, target: Option<&str>) {
        let mut slot = self.0.lock().await;
        if slot
            .as_ref()
            .is_some_and(|s| Some(s.serial.as_str()) != target)
        {
            slot.take();
        }
    }

    async fn close(&self, serial: &str, id: u32) {
        let mut slot = self.0.lock().await;
        if slot
            .as_ref()
            .is_some_and(|s| s.id == id && s.serial == serial)
        {
            slot.take();
        }
    }

    async fn read(&self, serial: &str, id: u32) -> Reply<Vec<u8>> {
        let reader = self
            .0
            .lock()
            .await
            .as_ref()
            .filter(|s| s.id == id && s.serial == serial)
            .map(|s| s.reader.clone())
            .ok_or("The audio session ended.")?;
        let mut rx = reader
            .try_lock()
            .map_err(|_| "An audio packet is already being read.")?;
        while let Some(packet) = rx.recv().await {
            if packet.header() || packet.at.elapsed() < MAX_AGE {
                return Ok(packet.bytes);
            }
        }
        Err("The audio connection was interrupted.".into())
    }
}

async fn produce(host: Host, serial: String, codec: AudioCodec, tx: mpsc::Sender<Packet>) {
    let Ok(Ok(mut stream)) = timeout(
        Duration::from_secs(7),
        Audio::open(&host.adb, &serial, codec),
    )
    .await
    else {
        return;
    };
    let mut delivered = Instant::now();
    while let Ok(Ok(bytes)) = timeout(IDLE, stream.next_packet()).await {
        let now = Instant::now();
        match tx.try_send(Packet { at: now, bytes }) {
            Ok(()) => delivered = now,
            Err(mpsc::error::TrySendError::Full(packet))
                if !packet.header() && now.duration_since(delivered) < IDLE => {}
            _ => break,
        }
    }
}

// false means an existing player owns the output. Never displace it.
#[tauri::command]
pub async fn audio_start(
    window: tauri::Window,
    host: State<'_, Host>,
    mirror: State<'_, MirrorSlot>,
    serial: String,
    id: u32,
    codec: AudioCodec,
) -> Reply<bool> {
    let mut slot = mirror.sound.0.lock().await;
    host.require_selected(&serial).await.map_err(message)?;
    if !window.is_visible().unwrap_or(false) || window.is_minimized().unwrap_or(true) {
        return Err("Show the preview window first.".into());
    }
    let Ok(lease) = mirror.pool.audio.clone().try_lock_owned() else {
        return Ok(false);
    };
    let (tx, rx) = mpsc::channel(QUEUE);
    let host = host.inner().clone();
    let target = serial.clone();
    let task = tokio::spawn(async move {
        let _lease = lease;
        produce(host, target, codec, tx).await;
    });
    *slot = Some(Playback {
        serial,
        id,
        reader: Arc::new(Mutex::new(rx)),
        task,
    });
    Ok(true)
}

#[tauri::command]
pub async fn audio_frame(
    mirror: State<'_, MirrorSlot>,
    serial: String,
    id: u32,
) -> Reply<Response> {
    mirror.sound.read(&serial, id).await.map(Response::new)
}

#[tauri::command]
pub async fn audio_stop(mirror: State<'_, MirrorSlot>, serial: String, id: u32) -> Reply<()> {
    mirror.sound.close(&serial, id).await;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::Pool;
    #[tokio::test]
    async fn local_and_web_outputs_are_exclusive_and_a_stale_stop_does_not_cut_sound() {
        let pool = Pool::default();
        let mirror = MirrorSlot::new(pool.clone());
        let lease = mirror.pool.audio.clone().try_lock_owned().unwrap();
        let (tx, rx) = mpsc::channel(QUEUE);
        let at = Instant::now() - MAX_AGE - Duration::from_millis(1);
        for first in [0x40, 0] {
            tx.try_send(Packet {
                at,
                bytes: vec![first],
            })
            .unwrap();
        }
        tx.try_send(Packet {
            at: Instant::now(),
            bytes: vec![1],
        })
        .unwrap();
        let task = tokio::spawn(async move {
            let _lease = lease;
            tx.closed().await;
        });
        *mirror.sound.0.lock().await = Some(Playback {
            serial: "test".into(),
            id: 7,
            reader: Arc::new(Mutex::new(rx)),
            task,
        });
        assert!(pool.audio.try_lock().is_err());
        mirror.sound.close("test", 6).await;
        mirror.sound.close("other", 7).await;
        assert!(mirror.sound.read("other", 7).await.is_err());
        assert!(mirror.sound.read("test", 6).await.is_err());
        assert_eq!(mirror.sound.read("test", 7).await.unwrap(), [0x40]);
        assert_eq!(mirror.sound.read("test", 7).await.unwrap(), [1]);
        mirror.retain_target(Some("test")).await;
        assert!(pool.audio.try_lock().is_err());
        let wait = mirror.sound.read("test", 7);
        let close = async {
            tokio::task::yield_now().await;
            mirror.retain_target(Some("other")).await;
        };
        let (result, ()) = tokio::join!(wait, close);
        assert!(result.is_err());
        assert!(pool.audio.try_lock().is_ok());
    }
}
