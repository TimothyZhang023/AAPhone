//! Share one Android encoder for each device and encoder configuration. Subscribers join at
//! a fresh encoder configuration, never from a replay of earlier screens.
use crate::lan::compat::Converter;
use aaphone_core::{
    adb::Adb,
    mirror::{Control, Displays, StreamInput, TouchAction, Video, VideoConfig},
};
use anyhow::{Context, Result};
use axum::body::Bytes;
use std::{
    collections::HashMap,
    sync::{
        Arc, Weak,
        atomic::{AtomicUsize, Ordering},
    },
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
pub struct Pool {
    sessions: Arc<Mutex<Sessions>>,
    pub displays: Displays,
    // Android output redirection is exclusive across LAN and local players.
    pub audio: Arc<Mutex<()>>,
}

struct Publisher {
    frames: broadcast::WeakSender<Frame>,
    remote_viewers: AtomicUsize,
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
    pub async fn input(&self, event: StreamInput) -> Result<()> {
        let mut state = self.input.lock().await;
        let tap = event.tap_sequence().is_some();
        if tap {
            anyhow::ensure!(state.owner.is_none(), "A gesture is already in progress.");
            // A disconnect can interrupt a timed tap between Down and Up.
            state.owner = Some(self.id);
        }
        if let StreamInput::Touch(t) = &event {
            match t.action {
                TouchAction::Down if state.owner.is_none() => state.owner = Some(self.id),
                _ if state.owner != Some(self.id) => return Ok(()),
                _ => {}
            }
        }
        let release = tap
            || matches!(&event, StreamInput::Touch(t)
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

pub struct RtcSample {
    pub config: Option<Bytes>,
    pub timestamp: u64,
    pub key: bool,
    pub data: Arc<[u8]>,
}
impl Frame {
    pub fn payload_size(&self) -> usize {
        self.data.len().saturating_sub(12)
    }
    pub fn into_sample(self, previous: &[u8]) -> RtcSample {
        let key = self.is_keyframe();
        let config = self.format.map(|f| f.config.slice(12..));
        let timestamp = u64::from_be_bytes(self.data[..8].try_into().unwrap()) & ((1 << 61) - 1);
        let data = if key {
            let prefix = config.as_deref().unwrap_or(previous);
            prefix
                .iter()
                .chain(&self.data[12..])
                .copied()
                .collect::<Vec<u8>>()
                .into()
        } else {
            Arc::from(&self.data[12..])
        };
        RtcSample {
            config,
            timestamp,
            key,
            data,
        }
    }

    // Only format transitions include a header. Video validated the extents
    // against 1..=8192 before they entered the broadcast channel.
    pub fn dimensions(&self) -> Option<(u16, u16)> {
        let header = &self.format.as_ref()?.session;
        Some((
            u32::from_be_bytes(header.get(4..8)?.try_into().ok()?) as u16,
            u32::from_be_bytes(header.get(8..12)?.try_into().ok()?) as u16,
        ))
    }

    pub fn is_keyframe(&self) -> bool {
        self.data[0] & 0x20 != 0
    }

    /// One binary IPC response per video frame. The configuration and session
    /// belong to the first keyframe only. A normal frame can hand its owned
    /// allocation straight to Tauri once the last broadcast receiver reads it.
    pub fn into_desktop(self) -> Vec<u8> {
        let Some(format) = self.format else {
            return self.data.into();
        };
        let mut bytes =
            Vec::with_capacity(format.session.len() + format.config.len() + self.data.len());
        bytes.extend_from_slice(&format.session);
        bytes.extend_from_slice(&format.config);
        bytes.extend_from_slice(&self.data);
        bytes
    }

    pub fn packets(self) -> impl Iterator<Item = Bytes> {
        let (session, config) = match self.format {
            Some(f) => (Some(f.session.clone()), Some(f.config.clone())),
            None => (None, None),
        };
        [session, config, Some(self.data)].into_iter().flatten()
    }
}

// Once a TCP viewer has fallen behind, more queued deltas only move the
// bottleneck downstream into an ordered byte stream we cannot retract.
const TCP_MAX_AGE: Duration = Duration::from_millis(95);
const MAX_AGE: Duration = Duration::from_millis(210);

#[derive(Default)]
struct Cursor {
    tcp: bool,
    synced: Option<Instant>,
    drained: Option<Instant>,
    stalled: Option<Instant>,
    low_rate_hevc: bool,
    large_start: bool,
    current: Option<Arc<Format>>,
    waiting: Option<Instant>,
    skipped: u64,
}

impl Cursor {
    fn starting(&self, now: Instant) -> bool {
        self.synced.is_some_and(|t| {
            now.saturating_duration_since(t)
                < Duration::from_millis(if self.large_start { 650 } else { 350 })
        })
    }

    fn monitor_queue(&self, now: Instant) -> bool {
        // A single keyframe can leave predictions waiting for a moment.
        // If the last chain already expired, don't let repeated encoder
        // resets hide a persistent capacity deficit.
        self.waiting.is_none()
            && (!self.starting(now)
                || self
                    .stalled
                    .is_some_and(|t| now.saturating_duration_since(t) < Duration::from_secs(2)))
    }

    // Keep a single deadline even if the phone is producing deltas at 60 FPS.
    // A late viewer often gets a natural keyframe during this grace period.
    fn refresh_deadline(&self) -> Option<Instant> {
        let delay = if self.tcp || self.current.is_none() {
            100
        } else {
            260
        };
        self.waiting
            .map(|since| since + Duration::from_millis(delay))
    }

    fn wait_for_natural_key(&self, now: Instant) -> bool {
        self.tcp
            && self.large_start
            && self
                .synced
                .is_some_and(|t| now.duration_since(t) < Duration::from_millis(1800))
    }

    fn accept(&mut self, mut frame: Frame, newer: bool, now: Instant) -> Option<Frame> {
        let Some(format) = &frame.format else {
            // JPEGs are independent. Nothing is gained by sending old ones.
            if newer {
                self.skipped += 1;
                return None;
            }
            self.waiting = None;
            return Some(frame);
        };
        let changed = self
            .current
            .as_ref()
            .is_none_or(|f| !Arc::ptr_eq(f, format));
        let key = frame.is_keyframe();
        // A lone frame can be the final update before a static screen.
        // The first few predictions behind a large keyframe can catch
        // up. Discarding them immediately causes an endless IDR cycle.
        let max_age = if !self.tcp || self.starting(now) {
            MAX_AGE
        } else if self
            .drained
            .is_some_and(|t| now.duration_since(t) < Duration::from_millis(80))
        {
            // One short catch-up window after a confirmed drain. Keep the
            // dependency chain intact without growing the send queue.
            Duration::from_millis(145)
        } else {
            TCP_MAX_AGE
        };
        let stale = newer && now.duration_since(frame.captured) > max_age;
        if self.tcp && stale && !changed && self.waiting.is_none() {
            self.stalled = Some(now);
        }
        if stale || (!key && (changed || self.waiting.is_some())) {
            if self.current.is_some() {
                self.skipped += 1;
            }
            self.waiting.get_or_insert(now);
            return None;
        }
        if key {
            self.synced = Some(now);
            if changed {
                self.large_start =
                    self.low_rate_hevc && frame.data.len().saturating_sub(12) >= 96 * 1024;
            }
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

/// Explicit resolution and bitrate selections are hard limits. Only an
/// untouched desktop preset can reuse a larger web stream for the same phone.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum PreviewPolicy {
    Fixed,
    AutoBitrate,
    AutoSize,
}

impl PreviewPolicy {
    fn accepts(self, requested: VideoConfig, other: VideoConfig) -> bool {
        if self == Self::Fixed || !requested.same_format(other) || other.jpeg() {
            return false;
        }
        requested.size() == other.size()
            || (self == Self::AutoSize
                && requested.size() != 0
                && (other.size() == 0 || other.size() > requested.size()))
    }
}

#[derive(Clone, Copy)]
enum Viewer {
    Desktop(PreviewPolicy),
    Direct,
}

pub struct Feed {
    publisher: Arc<Publisher>,
    frames: broadcast::Receiver<Frame>,
    cursor: Cursor,
    config: VideoConfig,
    viewer: Viewer,
}
impl Drop for Feed {
    fn drop(&mut self) {
        if !matches!(self.viewer, Viewer::Desktop(_)) {
            self.publisher
                .remote_viewers
                .fetch_sub(1, Ordering::Relaxed);
        }
    }
}
impl Feed {
    #[cfg(test)]
    pub fn shares_with(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.publisher, &other.publisher)
    }

    pub fn config(&self) -> VideoConfig {
        self.config
    }

    pub fn skipped(&self) -> u64 {
        self.cursor.skipped
    }

    // At least two predictions and 40 ms of unread video at the requested
    // FPS. JPEG viewers already discard all but the latest independent frame.
    pub fn backlogged(&self, at: Instant) -> bool {
        !self.config.jpeg()
            && self.cursor.monitor_queue(at)
            && self.frames.len() >= usize::from(self.config.fps()).div_ceil(25).max(2)
    }

    // Count unread frames once, as this viewer switches publishers. The
    // previous controller may stay alive to finish an ongoing gesture.
    pub fn discarded_on_switch(&self) -> u64 {
        self.skipped() + self.frames.len() as u64
    }

    pub fn active_since(&self, now: Instant) -> Option<Instant> {
        self.publisher.cadence.lock().ok()?.active_since(now)
    }

    pub fn drained_burst(&mut self, at: Instant) {
        self.cursor.drained = Some(at);
    }

    pub fn set_tcp(&mut self, enabled: bool) {
        self.cursor.tcp = enabled;
    }
    pub fn resync(&mut self) {
        if !self.config.jpeg() {
            self.cursor.waiting.get_or_insert_with(Instant::now);
        }
    }

    pub async fn next_frame(&mut self) -> Result<Frame> {
        loop {
            let packet = if let Some(deadline) = self.cursor.refresh_deadline() {
                // Drain whole frames, including any natural keyframe, first.
                if Instant::now() >= deadline && self.frames.is_empty() {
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
        // Some HEVC encoders start with a much larger IDR than they use
        // after rate control settles. Resetting before the next natural
        // keyframe can keep a TCP viewer stuck in that startup burst.
        let now = Instant::now();
        if self.cursor.wait_for_natural_key(now) && self.active_since(now).is_some() {
            self.cursor.waiting = Some(now);
            return Ok(());
        }
        let mut input = self.publisher.control.lock().await;
        // The controller may have been finishing a gesture. Check for a
        // fresh keyframe again before interrupting every other viewer.
        if !self.frames.is_empty() {
            return Ok(());
        }
        let now = Instant::now();
        // An encoder reset also touches fast subscribers of this publisher.
        // Coalesce simultaneous requests and limit keyframe storms.
        let cooldown = Duration::from_millis(if self.cursor.tcp { 800 } else { 1500 });
        if input
            .last_reset
            .is_none_or(|t| now.duration_since(t) >= cooldown)
        {
            input.channel.reset_video().await?;
            input.last_reset = Some(now);
        }
        self.cursor.waiting = Some(now);
        Ok(())
    }
}

// A web viewer always gets the requested configuration. Adapt only the
// local preview, preferring an existing compatible stream over a second
// hardware encoder. If two browsers disagree, choose deterministically.
fn for_desktop(
    requested: VideoConfig,
    policy: PreviewPolicy,
    active: impl Iterator<Item = VideoConfig>,
) -> VideoConfig {
    let mut competing = false;
    let mut shared: Option<VideoConfig> = None;
    for other in active {
        if other == requested {
            return requested;
        }
        competing |= other.full_rate();
        let rank = |v: VideoConfig| (v.size() == requested.size(), v.bitrate(), v.size());
        if policy.accepts(requested, other) && shared.is_none_or(|s| rank(other) > rank(s)) {
            shared = Some(other);
        }
    }
    shared.unwrap_or_else(|| {
        if competing {
            requested.background_preview()
        } else {
            requested
        }
    })
}

type Sessions = HashMap<Key, Weak<Publisher>>;

fn desktop_config(
    sessions: &Sessions,
    serial: &str,
    requested: VideoConfig,
    policy: PreviewPolicy,
) -> VideoConfig {
    for_desktop(
        requested,
        policy,
        sessions.iter().filter_map(|(k, weak)| {
            if k.serial != serial {
                return None;
            }
            let publisher = weak.upgrade()?;
            (publisher.remote_viewers.load(Ordering::Relaxed) > 0).then_some(k.config)
        }),
    )
}

impl Pool {
    // The desktop already refreshes its status periodically. Skip a tick
    // if the pool is busy opening a new stream, rather than blocking it.
    pub fn desktop_changed(
        &self,
        serial: &str,
        requested: VideoConfig,
        policy: PreviewPolicy,
        actual: VideoConfig,
    ) -> bool {
        self.sessions
            .try_lock()
            .is_ok_and(|s| desktop_config(&s, serial, requested, policy) != actual)
    }

    pub async fn subscribe(
        &self,
        adb: &Adb,
        serial: &str,
        config: VideoConfig,
        policy: PreviewPolicy,
    ) -> Result<(Feed, Arc<Controller>)> {
        self.acquire(adb, serial, config, Viewer::Desktop(policy))
            .await
    }

    pub async fn viewer(
        &self,
        adb: &Adb,
        serial: &str,
        config: VideoConfig,
    ) -> Result<(Feed, Arc<Controller>)> {
        self.acquire(adb, serial, config, Viewer::Direct).await
    }

    async fn acquire(
        &self,
        adb: &Adb,
        serial: &str,
        mut config: VideoConfig,
        viewer: Viewer,
    ) -> Result<(Feed, Arc<Controller>)> {
        let mut sessions = self.sessions.lock().await;
        sessions.retain(|_, v| v.strong_count() > 0);
        if let Viewer::Desktop(policy) = viewer {
            config = desktop_config(&sessions, serial, config, policy);
        }
        let jpeg = config.jpeg();
        let key = Key {
            serial: serial.to_owned(),
            config,
        };
        let (publisher, frames, waiting) = if let Some(p) =
            sessions.get(&key).and_then(Weak::upgrade)
            && let Some(stream) = p.frames.upgrade()
        {
            // Never reset the encoder while holding the pool lock. Wait for
            // fresh output first, then share the normal recovery cooldown.
            // This also gives static displays a deadline to produce a frame.
            (p, stream.subscribe(), Some(Instant::now()))
        } else {
            let (video, control) = Video::with_config(adb, serial, config).await?;
            let converter = jpeg.then(Converter::new).transpose()?;
            let (tx, frames) = broadcast::channel(if jpeg { 2 } else { 16 });
            let cadence = Arc::new(std::sync::Mutex::new(Cadence::default()));
            let publisher = Arc::new(Publisher {
                remote_viewers: AtomicUsize::new(0),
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
            (publisher, frames, None)
        };
        if !matches!(viewer, Viewer::Desktop(_)) {
            publisher.remote_viewers.fetch_add(1, Ordering::Relaxed);
        }
        let controller = Arc::new(Controller {
            input: publisher.control.clone(),
            id: Uuid::new_v4(),
        });
        Ok((
            Feed {
                publisher,
                viewer,
                frames,
                cursor: Cursor {
                    waiting,
                    tcp: matches!(viewer, Viewer::Direct),
                    low_rate_hevc: config.low_rate_hevc(),
                    ..Default::default()
                },
                config,
            },
            controller,
        ))
    }
}

async fn publish(
    mut video: Video,
    tx: broadcast::Sender<Frame>,
    converter: Option<Converter>,
    cadence: Arc<std::sync::Mutex<Cadence>>,
) -> Result<()> {
    let publish_frame = move |data, format| {
        let captured = Instant::now();
        if let Ok(mut cadence) = cadence.lock() {
            cadence.record(captured);
        }
        tx.send(Frame {
            data,
            format,
            captured,
        })
        .map(|_| ())
        .map_err(|_| anyhow::anyhow!("all previews closed"))
    };
    if let Some(converter) = converter {
        return converter
            .stream(video, |jpeg| publish_frame(jpeg.into(), None))
            .await;
    }
    let mut session = None;
    let mut format: Option<Arc<Format>> = None;
    loop {
        let packet = video.next_packet().await?;
        if packet[0] & 0x80 != 0 {
            session = Some(Bytes::from(packet));
            format = None;
        } else if packet[0] & 0x40 != 0 {
            format = Some(Arc::new(Format {
                session: session.clone().context("missing scrcpy session")?,
                config: packet.into(),
            }));
        } else if format.is_some() {
            publish_frame(packet.into(), format.clone())?;
        }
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

    #[test]
    fn desktop_yields_to_web_without_changing_explicit_bitrate_or_resolution() {
        use aaphone_core::mirror::{VideoCodec, VideoOptions};
        let settings = VideoOptions::avc(0, 60);
        let full = settings.resolve(false).unwrap();
        let web = full.for_bandwidth(16_000_000, false);
        let lower = full.for_bandwidth(4_000_000, false);
        let scaled = full.for_bandwidth(4_000_000, true);
        let hevc = VideoOptions {
            codec: VideoCodec::H265,
            ..settings
        }
        .resolve(false)
        .unwrap();
        let pick = |auto, set: &[VideoConfig]| {
            for_desktop(
                full,
                if auto {
                    PreviewPolicy::AutoBitrate
                } else {
                    PreviewPolicy::Fixed
                },
                set.iter().copied(),
            )
        };
        assert_eq!(pick(true, &[web]), web);
        assert_eq!(pick(true, &[web, lower]), web);
        assert_eq!(pick(true, &[lower, web]), web);
        assert_eq!(pick(true, &[lower, full]), full);
        assert_eq!(pick(true, &[]), full);
        assert_eq!(pick(true, &[scaled]), full);
        for v in [pick(false, &[web]), pick(true, &[hevc])] {
            assert_eq!(v.bitrate(), full.bitrate());
            assert_eq!(v.fps(), 30);
        }
        assert_eq!(web.fps(), 60);
        assert_eq!(web.bitrate(), 16_000_000);
    }

    #[test]
    fn only_an_untouched_preset_can_follow_a_larger_remote_stream() {
        use aaphone_core::mirror::{VideoCodec, VideoOptions};
        let avc = |size| VideoOptions::avc(size, 60).resolve(false).unwrap();
        let requested = avc(1600);
        let native = avc(0);
        let larger = avc(1920);
        let exact = requested.for_bandwidth(8_000_000, false);
        let hevc = VideoOptions {
            codec: VideoCodec::H265,
            ..VideoOptions::avc(1920, 60)
        }
        .resolve(false)
        .unwrap();
        let auto = PreviewPolicy::AutoSize;
        let choose =
            |streams: &[VideoConfig]| for_desktop(requested, auto, streams.iter().copied());
        assert_eq!(choose(&[larger]), larger);
        assert_eq!(choose(&[native]), native);
        assert_eq!(choose(&[native, exact]), exact);
        assert_eq!(choose(&[exact, native]), exact);
        assert_eq!(choose(&[larger, requested]), requested);
        assert!(!auto.accepts(native, requested));
        assert!(!auto.accepts(requested, avc(1080)));
        assert!(!auto.accepts(requested, hevc));
        assert!(!auto.accepts(
            requested,
            VideoOptions::avc(1920, 30).resolve(false).unwrap()
        ));
        assert!(!PreviewPolicy::AutoBitrate.accepts(requested, native));
        assert!(!PreviewPolicy::Fixed.accepts(requested, exact));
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
    fn desktop_ipc_matches_wire_records_and_reuses_the_owned_delta_buffer() {
        let at = Instant::now();
        let mut cursor = Cursor::default();
        let f = format(1);
        let g = format(2);
        for (encoding, header) in [(&f, true), (&f, false), (&g, true)] {
            let key = cursor
                .accept(frame(Some(encoding), 0x20, at), false, at)
                .unwrap();
            assert_eq!(key.format.is_some(), header);
            let wire: Vec<u8> = key.clone().packets().flatten().collect();
            assert_eq!(key.into_desktop(), wire);
        }
        let delta = cursor.accept(frame(Some(&g), 0, at), false, at).unwrap();
        let allocation = delta.data.as_ptr();
        let body = delta.into_desktop();
        assert_eq!(body, [0]);
        assert_eq!(body.as_ptr(), allocation);
    }

    #[test]
    fn late_join_accepts_a_natural_key_and_never_extends_recovery_on_deltas() {
        let at = Instant::now();
        let mut c = Cursor {
            waiting: Some(at),
            ..Default::default()
        };
        let f = format(1);
        for elapsed in [0, 16, 33, 50, 66, 83] {
            let now = at + Duration::from_millis(elapsed);
            assert!(c.accept(frame(Some(&f), 0, now), false, now).is_none());
            assert_eq!(c.refresh_deadline(), Some(at + Duration::from_millis(100)));
        }
        let now = at + Duration::from_millis(95);
        assert!(c.accept(frame(Some(&f), 0x20, now), false, now).is_some());
        assert!(c.refresh_deadline().is_none());
        c.waiting = Some(now);
        assert_eq!(c.refresh_deadline(), Some(now + Duration::from_millis(260)));
        let mut jpeg = Cursor {
            waiting: Some(at),
            ..Default::default()
        };
        assert!(jpeg.accept(frame(None, 0, now), false, now).is_some());
        assert!(jpeg.refresh_deadline().is_none());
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
    fn tcp_skips_a_stale_chain_but_preserves_a_lone_final_frame() {
        let now = Instant::now();
        let f = format(1);
        let old = now - Duration::from_millis(115);
        let initial = now - Duration::from_secs(1);
        let mut tcp = Cursor {
            tcp: true,
            ..Default::default()
        };
        let mut desktop = Cursor::default();
        for cursor in [&mut tcp, &mut desktop] {
            cursor
                .accept(frame(Some(&f), 0x20, initial), false, initial)
                .unwrap();
        }
        assert!(desktop.accept(frame(Some(&f), 0, old), true, now).is_some());
        for (flags, time) in [(0, old), (0x20, old), (0, now)] {
            assert!(
                tcp.accept(frame(Some(&f), flags, time), true, now)
                    .is_none()
            );
        }
        assert_eq!(tcp.skipped, 3);
        // Keep the same deadline even while new dependent frames arrive.
        assert_eq!(tcp.waiting, Some(now));
        assert!(!tcp.monitor_queue(now));
        assert!(tcp.accept(frame(Some(&f), 0x20, now), true, now).is_some());
        assert!(tcp.waiting.is_none());
        assert!(tcp.monitor_queue(now));
        let later = now + Duration::from_secs(3);
        tcp.accept(frame(Some(&f), 0x20, later), true, later)
            .unwrap();
        assert!(!tcp.monitor_queue(later));
        assert!(tcp.monitor_queue(later + Duration::from_millis(350)));
        assert!(
            tcp.accept(
                frame(Some(&f), 0, later),
                false,
                later + Duration::from_secs(1)
            )
            .is_some()
        );
    }

    #[test]
    fn confirmed_tcp_drain_allows_only_a_short_bounded_catch_up() {
        let now = Instant::now();
        let f = format(1);
        for (elapsed, age, keep) in [
            (0, 123, true),
            (60, 130, true),
            (0, 165, false),
            (81, 115, false),
        ] {
            let mut cursor = Cursor {
                tcp: true,
                current: Some(f.clone()),
                drained: Some(now),
                ..Default::default()
            };
            let at = now + Duration::from_millis(elapsed);
            let delta = frame(Some(&f), 0, at - Duration::from_millis(age));
            assert_eq!(cursor.accept(delta, true, at).is_some(), keep);
            assert_eq!(cursor.waiting.is_none(), keep);
        }
    }

    #[test]
    fn tcp_can_catch_up_behind_a_large_keyframe_without_another_reset() {
        let f = format(1);
        let t = Instant::now();
        let mut cursor = Cursor {
            tcp: true,
            ..Default::default()
        };
        assert!(cursor.accept(frame(Some(&f), 0x20, t), true, t).is_some());
        let after_key = t + Duration::from_millis(140);
        assert!(
            cursor
                .accept(frame(Some(&f), 0, t), true, after_key)
                .is_some()
        );
        assert_eq!(cursor.skipped, 0);
        assert!(
            cursor
                .accept(frame(Some(&f), 0, t), true, t + Duration::from_millis(220))
                .is_none()
        );
    }

    #[test]
    fn expensive_hevc_start_waits_for_one_natural_key_but_has_a_deadline() {
        let t = Instant::now();
        let f = format(1);
        let opening = Frame {
            data: Bytes::from(vec![0x20; 170 * 1024]),
            ..frame(Some(&f), 0x20, t)
        };
        for (tcp, low_rate_hevc) in [(true, true), (true, false), (false, true)] {
            let mut client = Cursor {
                tcp,
                low_rate_hevc,
                ..Default::default()
            };
            client.accept(opening.clone(), false, t).unwrap();
            let next = t + Duration::from_millis(400);
            assert_eq!(client.wait_for_natural_key(next), tcp && low_rate_hevc);
            assert!(!client.wait_for_natural_key(t + Duration::from_millis(1800)));
            let newer = next - Duration::from_millis(145);
            assert_eq!(
                client
                    .accept(frame(Some(&f), 0, newer), true, next)
                    .is_some(),
                !tcp || low_rate_hevc
            );
            client
                .accept(frame(Some(&f), 0x20, next), false, next)
                .unwrap();
            assert!(client.waiting.is_none());
            // A new encoder or rotation with a small opening frame clears the exception.
            let other = format(2);
            client
                .accept(frame(Some(&other), 0x20, next), false, next)
                .unwrap();
            assert!(!client.wait_for_natural_key(next));
        }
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
