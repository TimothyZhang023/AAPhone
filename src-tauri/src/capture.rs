//! Share one Android encoder for each device and encoder configuration. Subscribers join at
//! a fresh encoder configuration, never from a replay of earlier screens.
use crate::lan::compat::Converter;
use aaphone_core::{
    adb::Adb,
    mirror::{Control, StreamInput, TouchAction, Video, VideoConfig},
};
use anyhow::{Context, Result};
use axum::body::Bytes;
use std::{
    collections::HashMap,
    sync::{Arc, Weak},
    time::Duration,
};
use tokio::{
    sync::{Mutex, broadcast},
    task::JoinHandle,
    time::{Instant, timeout_at},
};
use uuid::Uuid;

#[derive(Clone, Debug, Hash, PartialEq, Eq)]
struct Key {
    serial: String,
    config: VideoConfig,
}

#[derive(Clone, Default)]
pub struct Pool(Arc<Mutex<HashMap<Key, Weak<Publisher>>>>);

struct Publisher {
    frames: broadcast::WeakSender<Frame>,
    cadence: Arc<std::sync::Mutex<Cadence>>,
    control: Arc<Mutex<Input>>,
    task: JoinHandle<()>,
}
impl Drop for Publisher {
    fn drop(&mut self) {
        self.task.abort()
    }
}

// Measure the encoder before fan-out. A slow viewer can stall its own
// send queue without the Android screen ever becoming idle.
#[derive(Default)]
struct Cadence {
    recent: [Option<Instant>; 3],
    since: Option<Instant>,
}

impl Cadence {
    fn record(&mut self, now: Instant) {
        if self.recent[2].is_none_or(|t| now.duration_since(t) > Duration::from_millis(200)) {
            self.since = None;
            self.recent = [None; 3];
        }
        self.recent.rotate_left(1);
        self.recent[2] = Some(now);
        self.since = self.recent[0]
            .filter(|t| now.duration_since(*t) <= Duration::from_millis(300))
            .map(|first| self.since.unwrap_or(first));
    }

    fn active_since(&self, now: Instant) -> Option<Instant> {
        let last = self.recent[2]?;
        self.since.filter(|first| {
            now.duration_since(last) <= Duration::from_millis(200)
                && last.duration_since(*first) >= Duration::from_millis(160)
        })
    }
}

struct Input {
    channel: Control,
    owner: Option<Uuid>,
    last_reset: Option<Instant>,
}

pub struct Controller {
    input: Arc<Mutex<Input>>,
    id: Uuid,
}
impl Controller {
    pub fn busy(&self) -> bool {
        self.input
            .try_lock()
            .map_or(true, |input| input.owner == Some(self.id))
    }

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

// Retain the small parameter sets with each frame, never an old screen.
// A receiver can lose an entire rotation or encoder restart and still
// initialize from the next keyframe using exactly its own format.
struct Format {
    session: Bytes,
    config: Bytes,
}

#[derive(Clone)]
pub struct Frame {
    data: Bytes,
    format: Option<Arc<Format>>,
    captured: Instant,
}

impl Frame {
    // Only format transitions include a header. Video validated the extents
    // against 1..=8192 before they entered the broadcast channel.
    pub fn dimensions(&self) -> Option<(u16, u16)> {
        let header = &self.format.as_ref()?.session;
        Some((
            u32::from_be_bytes(header.get(4..8)?.try_into().ok()?) as u16,
            u32::from_be_bytes(header.get(8..12)?.try_into().ok()?) as u16,
        ))
    }

    pub fn payload_size(&self) -> usize {
        self.data.len().saturating_sub(12)
    }

    pub fn packets(self) -> impl Iterator<Item = Bytes> {
        let (session, config) = match self.format {
            Some(f) => (Some(f.session.clone()), Some(f.config.clone())),
            None => (None, None),
        };
        [session, config, Some(self.data)].into_iter().flatten()
    }
}

const MAX_AGE: Duration = Duration::from_millis(210);

#[derive(Default)]
struct Cursor {
    current: Option<Arc<Format>>,
    waiting: Option<Instant>,
    skipped: u64,
}

impl Cursor {
    fn accept(&mut self, mut frame: Frame, newer: bool, now: Instant) -> Option<Frame> {
        let Some(format) = &frame.format else {
            // JPEGs are independent. Nothing is gained by sending old ones.
            if newer {
                self.skipped += 1;
                return None;
            }
            return Some(frame);
        };
        let changed = self
            .current
            .as_ref()
            .is_none_or(|f| !Arc::ptr_eq(f, format));
        let key = frame.data[0] & 0x20 != 0;
        // A lone frame can be the final update before a static screen.
        let stale = newer && now.duration_since(frame.captured) > MAX_AGE;
        if stale || (!key && (changed || self.waiting.is_some())) {
            if self.current.is_some() {
                self.skipped += 1;
            }
            self.waiting.get_or_insert(now);
            return None;
        }
        self.waiting = None;
        if changed {
            self.current = Some(format.clone());
        } else {
            frame.format = None;
        }
        Some(frame)
    }
}

pub struct Feed {
    publisher: Arc<Publisher>,
    frames: broadcast::Receiver<Frame>,
    cursor: Cursor,
    jpeg: bool,
}
impl Feed {
    #[cfg(test)]
    pub fn shares_with(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.publisher, &other.publisher)
    }

    pub fn skipped(&self) -> u64 {
        self.cursor.skipped
    }

    pub fn active_since(&self, now: Instant) -> Option<Instant> {
        self.publisher.cadence.lock().ok()?.active_since(now)
    }

    pub fn resync(&mut self) {
        if !self.jpeg {
            self.cursor.waiting.get_or_insert_with(Instant::now);
        }
    }

    pub async fn next_frame(&mut self) -> Result<Frame> {
        loop {
            let packet = if let Some(since) = self.cursor.waiting {
                // A restart can produce a much larger first frame than a
                // regular keyframe, and affects other subscribers. Prefer
                // natural sync on moving screens. A static screen may never
                // emit another frame, so ask for a refresh after a short gap.
                let now = Instant::now();
                let deadline =
                    (now + Duration::from_millis(260)).min(since + Duration::from_millis(2500));
                if now >= deadline && self.frames.is_empty() {
                    self.refresh().await?;
                    continue;
                }
                match timeout_at(deadline, self.frames.recv()).await {
                    Ok(frame) => frame,
                    Err(_) => {
                        self.refresh().await?;
                        continue;
                    }
                }
            } else {
                self.frames.recv().await
            };
            match packet {
                Ok(frame) => {
                    if let Some(f) =
                        self.cursor
                            .accept(frame, !self.frames.is_empty(), Instant::now())
                    {
                        return Ok(f);
                    }
                }
                Err(broadcast::error::RecvError::Lagged(n)) => {
                    self.cursor.skipped += n;
                    self.resync();
                }
                Err(e) => return Err(e.into()),
            }
        }
    }

    async fn refresh(&mut self) -> Result<()> {
        let mut input = self.publisher.control.lock().await;
        let now = Instant::now();
        if input
            .last_reset
            .is_none_or(|t| now.duration_since(t) >= Duration::from_millis(1500))
        {
            input.channel.reset_video().await?;
            input.last_reset = Some(now);
        }
        self.cursor.waiting = Some(now);
        Ok(())
    }
}

impl Pool {
    pub async fn subscribe(
        &self,
        adb: &Adb,
        serial: &str,
        config: VideoConfig,
    ) -> Result<(Feed, Arc<Controller>)> {
        let jpeg = config.jpeg();
        let key = Key {
            serial: serial.to_owned(),
            config,
        };
        let mut sessions = self.0.lock().await;
        sessions.retain(|_, v| v.strong_count() > 0);
        let (publisher, frames) = if let Some(p) = sessions.get(&key).and_then(Weak::upgrade)
            && let Some(stream) = p.frames.upgrade()
        {
            let frames = stream.subscribe();
            // A late subscriber needs a fresh screen, even when the
            // phone has stopped emitting updates on a static display.
            {
                let mut input = p.control.lock().await;
                input.channel.reset_video().await?;
                input.last_reset = Some(Instant::now());
            }
            (p, frames)
        } else {
            let (video, control) = Video::with_config(adb, serial, config).await?;
            let converter = jpeg.then(Converter::new).transpose()?;
            let (tx, frames) = broadcast::channel(if jpeg { 2 } else { 16 });
            let cadence = Arc::new(std::sync::Mutex::new(Cadence::default()));
            let publisher = Arc::new(Publisher {
                cadence: cadence.clone(),
                frames: tx.downgrade(),
                control: Arc::new(Mutex::new(Input {
                    channel: control,
                    owner: None,
                    last_reset: None,
                })),
                task: tokio::spawn(async move {
                    let _ = publish(video, tx, converter, cadence).await;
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
                publisher,
                frames,
                cursor: Cursor::default(),
                jpeg,
            },
            controller,
        ))
    }
}

async fn publish(
    mut video: Video,
    tx: broadcast::Sender<Frame>,
    mut converter: Option<Converter>,
    cadence: Arc<std::sync::Mutex<Cadence>>,
) -> Result<()> {
    let mut session = None;
    let mut format = None;
    loop {
        let packet = video.next_packet().await?;
        let captured = Instant::now();
        let data = if let Some(c) = converter.take() {
            let (next, image) = c.packet(packet).await?;
            converter = Some(next);
            let Some(bytes) = image else {
                continue;
            };
            bytes
        } else if packet[0] & 0x80 != 0 {
            session = Some(Bytes::from(packet));
            format = None;
            continue;
        } else if packet[0] & 0x40 != 0 {
            format = Some(Arc::new(Format {
                session: session.clone().context("missing scrcpy session")?,
                config: packet.into(),
            }));
            continue;
        } else {
            if format.is_none() {
                continue;
            }
            packet
        };
        if let Ok(mut cadence) = cadence.lock() {
            cadence.record(captured);
        }
        tx.send(Frame {
            data: data.into(),
            format: format.clone(),
            captured,
        })
        .map_err(|_| anyhow::anyhow!("all previews closed"))?;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sparse_refreshes_and_the_first_burst_do_not_prove_network_load() {
        let start = Instant::now();
        let t = |ms| start + Duration::from_millis(ms);
        let mut source = Cadence::default();
        for ms in [0, 800, 1600, 1750, 1950, 2200, 3000, 3016, 3032] {
            source.record(t(ms));
            assert_eq!(source.active_since(t(ms)), None);
        }
        assert_eq!(source.active_since(t(3180)), None);
        for interval in [67, 33, 16] {
            let at = t(4000 + interval * 200);
            let mut source = Cadence::default();
            for n in 0..=20 {
                source.record(at + Duration::from_millis(interval * n));
            }
            let last = at + Duration::from_millis(interval * 20);
            assert_eq!(source.active_since(last), Some(at));
            let idle = last + Duration::from_millis(450);
            assert_eq!(source.active_since(idle), None);
            for n in 0..=3 {
                source.record(idle + Duration::from_millis(67 * n));
            }
            assert_eq!(
                source.active_since(idle + Duration::from_millis(201)),
                Some(idle)
            );
        }
    }

    fn format(size: u8) -> Arc<Format> {
        Arc::new(Format {
            session: Bytes::from(vec![0x80, size]),
            config: Bytes::from(vec![0x40, size]),
        })
    }

    fn frame(format: Option<&Arc<Format>>, flags: u8, captured: Instant) -> Frame {
        Frame {
            data: Bytes::from(vec![flags]),
            format: format.cloned(),
            captured,
        }
    }

    #[test]
    fn lagged_consumer_never_uses_a_missing_reference_or_the_old_orientation() {
        let now = Instant::now();
        let earlier = now - Duration::from_secs(1);
        let portrait = format(1);
        let landscape = format(2);
        let mut slow = Cursor::default();
        let mut fast = Cursor::default();
        let key = frame(Some(&portrait), 0x20, earlier);
        let delta = frame(Some(&portrait), 0, earlier);
        for cursor in [&mut fast, &mut slow] {
            assert_eq!(
                cursor
                    .accept(key.clone(), false, earlier)
                    .unwrap()
                    .packets()
                    .count(),
                3
            );
        }
        assert!(slow.accept(delta.clone(), true, now).is_none());
        assert!(fast.accept(delta.clone(), false, earlier).is_some());
        assert!(
            slow.accept(frame(Some(&portrait), 0, now), false, now)
                .is_none()
        );
        assert!(
            slow.accept(frame(Some(&landscape), 0, now), false, now)
                .is_none()
        );
        let new = slow
            .accept(frame(Some(&landscape), 0x20, now), false, now)
            .unwrap();
        let wire: Vec<_> = new.packets().map(|b| b.to_vec()).collect();
        assert_eq!(wire, [vec![0x80, 2], vec![0x40, 2], vec![0x20]]);
        assert_eq!(slow.skipped, 3);
        assert!(slow.waiting.is_none());
        assert_eq!(fast.skipped, 0);
        // Deliver the final update of a static screen even when it is old.
        assert_eq!(fast.accept(delta, false, now).unwrap().packets().count(), 1);
    }

    #[test]
    fn jpeg_only_emits_the_latest_whole_image() {
        let mut c = Cursor::default();
        let now = Instant::now();
        assert!(c.accept(frame(None, 0xff, now), true, now).is_none());
        assert!(c.accept(frame(None, 0xff, now), false, now).is_some());
        assert_eq!(c.skipped, 1);
        assert!(c.waiting.is_none());
    }
}
