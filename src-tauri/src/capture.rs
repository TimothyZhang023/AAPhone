//! Share one Android encoder for each serial/size/rate. Subscribers join at
//! a fresh encoder configuration, never from a replay of earlier screens.
use crate::lan::compat::Converter;
use aaphone_core::{
    adb::Adb,
    mirror::{Control, StreamInput, TouchAction, Video},
};
use anyhow::{Context, Result};
use axum::body::Bytes;
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
};
use tokio::{
    sync::{Mutex, broadcast},
    task::JoinHandle,
};
use uuid::Uuid;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct Key {
    serial: String,
    size: u16,
    fps: u16,
    jpeg: bool,
}

#[derive(Clone, Default)]
pub struct Pool(Arc<Mutex<HashMap<Key, Weak<Publisher>>>>);

struct Publisher {
    frames: broadcast::WeakSender<Bytes>,
    control: Arc<Mutex<Input>>,
    task: JoinHandle<()>,
}
impl Drop for Publisher {
    fn drop(&mut self) {
        self.task.abort()
    }
}

struct Input {
    channel: Control,
    owner: Option<Uuid>,
}

pub struct Controller {
    input: Arc<Mutex<Input>>,
    id: Uuid,
}
impl Controller {
    pub async fn input(&self, event: StreamInput) -> Result<()> {
        let mut state = self.input.lock().await;
        if let StreamInput::Touch(t) = &event {
            match t.action {
                TouchAction::Down if state.owner.is_none() => state.owner = Some(self.id),
                _ if state.owner != Some(self.id) => return Ok(()),
                _ => {}
            }
        }
        let release = matches!(&event, StreamInput::Touch(t)
            if matches!(t.action, TouchAction::Up | TouchAction::Cancel));
        let result = state.channel.input(event).await;
        if (release || result.is_err()) && state.owner == Some(self.id) {
            if result.is_err() {
                let _ = state.channel.cancel_touch().await;
            }
            state.owner = None;
        }
        result
    }
    pub async fn paste(&self, text: &str) -> Result<()> {
        self.input.lock().await.channel.paste(text).await
    }
}
impl Drop for Controller {
    fn drop(&mut self) {
        if let Ok(rt) = tokio::runtime::Handle::try_current() {
            let input = self.input.clone();
            let id = self.id;
            rt.spawn(async move {
                let mut state = input.lock().await;
                if state.owner == Some(id) {
                    let _ = state.channel.cancel_touch().await;
                    state.owner = None;
                }
            });
        }
    }
}

pub struct Feed {
    _publisher: Arc<Publisher>,
    frames: broadcast::Receiver<Bytes>,
    need_config: bool,
}
impl Feed {
    #[cfg(test)]
    pub fn shares_with(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self._publisher, &other._publisher)
    }

    pub async fn next_packet(&mut self) -> Result<Bytes> {
        loop {
            // Each consumer has its own bounded queue. A slow browser can
            // reconnect without stalling the encoder or the desktop.
            let p = self.frames.recv().await?;
            if self.need_config {
                if p[0] & 0x80 != 0 {
                    return Ok(p);
                }
                if p[0] & 0x40 == 0 {
                    continue;
                }
                self.need_config = false;
            }
            return Ok(p);
        }
    }
}

impl Pool {
    pub async fn subscribe(
        &self,
        adb: &Adb,
        serial: &str,
        size: u16,
        fps: u16,
        jpeg: bool,
    ) -> Result<(Feed, Arc<Controller>)> {
        anyhow::ensure!(aaphone_core::mirror::valid_fps(fps), "不支持的帧率");
        let key = Key {
            serial: serial.to_owned(),
            size,
            fps: if jpeg { fps.min(20) } else { fps },
            jpeg,
        };
        let mut sessions = self.0.lock().await;
        sessions.retain(|_, v| v.strong_count() > 0);
        let (publisher, frames) = if let Some(p) = sessions.get(&key).and_then(Weak::upgrade)
            && let Some(stream) = p.frames.upgrade()
        {
            let frames = stream.subscribe();
            p.control.lock().await.channel.reset_video().await?;
            (p, frames)
        } else {
            let (video, control) = if jpeg {
                Video::compatible(adb, serial, size, fps).await?
            } else {
                Video::open(adb, serial, size, fps).await?
            };
            let converter = jpeg.then(Converter::new).transpose()?;
            let (tx, frames) = broadcast::channel(if jpeg { 4 } else { 24 });
            let publisher = Arc::new(Publisher {
                frames: tx.downgrade(),
                control: Arc::new(Mutex::new(Input {
                    channel: control,
                    owner: None,
                })),
                task: tokio::spawn(async move {
                    let _ = publish(video, tx, converter).await;
                }),
            });
            sessions.insert(key, Arc::downgrade(&publisher));
            (publisher, frames)
        };
        let controller = Arc::new(Controller {
            input: publisher.control.clone(),
            id: Uuid::new_v4(),
        });
        Ok((
            Feed {
                _publisher: publisher,
                frames,
                need_config: !jpeg,
            },
            controller,
        ))
    }
}

async fn publish(
    mut video: Video,
    tx: broadcast::Sender<Bytes>,
    mut converter: Option<Converter>,
) -> Result<()> {
    loop {
        let mut p = video.next_packet().await?;
        if let Some(c) = converter.take() {
            let (next, image) = c.packet(p).await?;
            converter = Some(next);
            let Some(bytes) = image else {
                continue;
            };
            p = bytes;
        }
        tx.send(p.into()).context("all previews closed")?;
    }
}
