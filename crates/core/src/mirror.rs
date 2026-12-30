//! scrcpy 5.0.1 is pinned: 5.x has session records and 61-bit PTS.
//! Only individually scoped ADB tunnels are used. Clipboard sync is disabled.
mod audio;
pub use audio::{Audio, AudioCodec};
mod display;
pub use display::{DisplayOff, Displays};
mod keyboard;
use keyboard::Typing;
mod packet;
use crate::{
    adb::Adb,
    android::{Edit, Key, tap_hold_ms},
};
use anyhow::{Context, Result, bail, ensure};
use serde::Deserialize;
use std::{
    io::Write,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpStream,
    process::Child,
    time::{sleep, timeout},
};
use uuid::Uuid;

const SERVER: &[u8] = include_bytes!("../assets/scrcpy-server");
const VERSION: &str = "5.0.1";
const MAX_PACKET: usize = 8 * 1024 * 1024;
pub(crate) const PASTE_BYTE_LIMIT: usize = 8 * 1024;

pub struct Video {
    socket: TcpStream,
    _child: Child,
}

pub struct Control {
    socket: TcpStream,
    adb: Adb,
    serial: String,
    last_touch: Option<Instant>,
    typing: Typing,
    clipboard_sequence: u64,
    finger: Option<Finger>,
    warmup: Option<tokio::task::JoinHandle<Option<Instant>>>,
    last_probe: Option<Instant>,
}

#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum TouchAction {
    Down,
    Move,
    Up,
    Cancel,
}

#[derive(Debug, Copy, Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Touch {
    pub action: TouchAction,
    pub x: u16,
    pub y: u16,
    pub width: u16,
    pub height: u16,
    #[serde(default)]
    pub elapsed_ms: u32,
}

#[derive(Debug, Deserialize)]
#[serde(untagged)]
pub enum StreamInput {
    Touch(Touch),
    Command(StreamCommand),
}

#[derive(Debug, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case", deny_unknown_fields)]
pub enum StreamCommand {
    Prepare,
    Tap {
        seq: u32,
        interval_ms: Option<u32>,
        x: u16,
        y: u16,
        width: u16,
        height: u16,
    },
    Key {
        key: Key,
    },
    Edit(Edit),
    Text {
        text: String,
    },
}

impl StreamInput {
    pub fn tap_sequence(&self) -> Option<u32> {
        match self {
            Self::Command(StreamCommand::Tap { seq, .. }) => Some(*seq),
            _ => None,
        }
    }

    pub fn requires_selection(&self) -> bool {
        matches!(
            self,
            Self::Touch(Touch {
                action: TouchAction::Down,
                ..
            }) | Self::Command(
                StreamCommand::Tap { .. }
                    | StreamCommand::Key { .. }
                    | StreamCommand::Edit(_)
                    | StreamCommand::Text { .. }
            )
        )
    }
}

#[derive(Clone, Copy)]
struct Finger {
    last: Touch,
    down: Instant,
    sent: Instant,
    due: Instant,
}

impl Touch {
    fn distance(self, previous: Self) -> u32 {
        self.x
            .abs_diff(previous.x)
            .max(self.y.abs_diff(previous.y))
            .into()
    }

    // Lift can move the reported fingertip slightly. Preserve the real Up
    // coordinate, but don't feed a tiny correction to the velocity tracker
    // as a new, very fast Move.
    fn resting_lift(self, previous: Self) -> bool {
        matches!(self.action, TouchAction::Up)
            && self.distance(previous) * 100 < u32::from(self.width.min(self.height))
    }

    /// A pause at the endpoint should stop Android's inertial scrolling.
    pub fn stopped_after(self, previous: Self) -> bool {
        matches!(previous.action, TouchAction::Move)
            && (self.width, self.height) == (previous.width, previous.height)
            && self.resting_lift(previous)
            && self.elapsed_ms.saturating_sub(previous.elapsed_ms) > 40
    }

    fn packet(&self) -> Result<[u8; 32]> {
        ensure!(
            self.x < self.width
                && self.y < self.height
                && self.width <= 8192
                && self.height <= 8192,
            "Touch coordinates are outside the video frame."
        );
        let mut packet = [0u8; 32];
        packet[0] = 2;
        packet[1] = match self.action {
            TouchAction::Down => 0,
            TouchAction::Up => 1,
            TouchAction::Move => 2,
            TouchAction::Cancel => 3,
        };
        // scrcpy's special -2 id forces a single-finger gesture instead of a mouse cursor.
        packet[2..10].copy_from_slice(&(-2i64).to_be_bytes());
        packet[10..14].copy_from_slice(&(self.x as u32).to_be_bytes());
        packet[14..18].copy_from_slice(&(self.y as u32).to_be_bytes());
        packet[18..20].copy_from_slice(&self.width.to_be_bytes());
        packet[20..22].copy_from_slice(&self.height.to_be_bytes());
        if matches!(self.action, TouchAction::Down | TouchAction::Move) {
            packet[22..24].copy_from_slice(&u16::MAX.to_be_bytes());
        }
        Ok(packet)
    }
}

struct Session {
    video: Option<TcpStream>,
    control: Control,
    child: Child,
}

/// Lower bound on automatic encoder targets, independent of optional resizing.
/// Measured throughput and explicit manual targets may be lower.
pub const MIN_AUTO_BITRATE: u32 = 4_000_000;

// Zero is scrcpy's native-resolution mode, independent of device orientation.
pub fn valid_size(size: u16) -> bool {
    matches!(size, 0 | 720 | 1080 | 1600 | 1920)
}

pub fn valid_fps(fps: u16) -> bool {
    matches!(fps, 15 | 30 | 60)
}

/// The wire id is part of the scrcpy protocol, not a user-supplied encoder name.
#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, Hash, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum VideoCodec {
    #[default]
    H264,
    H265,
}
impl VideoCodec {
    fn name(self) -> &'static str {
        match self {
            Self::H264 => "h264",
            Self::H265 => "h265",
        }
    }
    fn wire_id(self) -> u32 {
        u32::from_be_bytes(match self {
            Self::H264 => *b"h264",
            Self::H265 => *b"h265",
        })
    }
}

/// Requested limits. A zero bitrate selects the size/FPS-based preset.
#[derive(Clone, Copy, Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct VideoOptions {
    pub size: u16,
    pub fps: u16,
    #[serde(default)]
    pub codec: VideoCodec,
    #[serde(default)]
    pub mbps: u16,
}

/// Canonical encoder parameters double as the capture pool key. For example,
/// 24 Mbps and automatic 1080x2400 at 60 FPS can share the same native stream.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct VideoConfig {
    codec: VideoCodec,
    size: u16,
    fps: u16,
    bitrate: u32,
    jpeg: bool,
    short_gop: bool,
    baseline: bool,
}

impl VideoOptions {
    pub fn avc(size: u16, fps: u16) -> Self {
        Self {
            size,
            fps,
            codec: VideoCodec::H264,
            mbps: 0,
        }
    }

    pub fn resolve(self, jpeg: bool) -> Result<VideoConfig> {
        ensure!(valid_size(self.size), "Unsupported preview size.");
        ensure!(valid_fps(self.fps), "Unsupported frame rate.");
        ensure!(self.mbps <= 48, "Set the bitrate to Auto or 1–48 Mbps.");
        ensure!(
            !jpeg || (self.codec == VideoCodec::H264 && self.mbps == 0),
            "JPEG compatibility mode requires H.264 with automatic bitrate."
        );
        let fps = if jpeg { self.fps.min(20) } else { self.fps };
        let bitrate = if self.mbps != 0 {
            u32::from(self.mbps) * 1_000_000
        } else {
            let base = match self.size {
                0 => 16_000_000,
                1920 => 12_000_000,
                1600 => 9_000_000,
                1080 => 6_000_000,
                _ => 3_000_000,
            };
            let target = if fps == 60 { base * 3 / 2 } else { base };
            target.max(MIN_AUTO_BITRATE)
        };
        Ok(VideoConfig {
            codec: self.codec,
            size: self.size,
            fps,
            bitrate,
            jpeg,
            short_gop: false,
            baseline: false,
        })
    }
}
impl VideoConfig {
    pub fn h264_baseline(mut self) -> Self {
        self.baseline = self.codec == VideoCodec::H264 && !self.jpeg;
        self
    }
    pub fn jpeg(self) -> bool {
        self.jpeg
    }

    pub fn bitrate(self) -> u32 {
        self.bitrate
    }

    pub fn size(self) -> u16 {
        self.size
    }

    pub fn fps(self) -> u16 {
        self.fps
    }

    // Two distinct full-size 60 fps sessions can saturate a phone's
    // encoder and buffer several hundred milliseconds before ADB sees it.
    pub fn full_rate(self) -> bool {
        self.size == 0 && self.fps == 60
    }

    pub fn low_rate_hevc(self) -> bool {
        self.codec == VideoCodec::H265 && self.bitrate <= 4_000_000
    }

    /// Sharing cannot change the decoder type or the requested frame rate.
    pub fn same_format(self, other: Self) -> bool {
        self.codec == other.codec && self.fps == other.fps && self.jpeg == other.jpeg
    }

    /// Keep the viewer's requested rate. Only an incompatible, extra
    /// full-resolution desktop encoder should give up some capacity.
    pub fn background_preview(mut self) -> Self {
        if self.full_rate() {
            self.fps = 30;
        }
        self
    }

    /// Only auto streams can downshift.
    pub fn for_bandwidth(self, bits_per_second: u32, scale: bool) -> Self {
        let bitrate = bits_per_second.max(MIN_AUTO_BITRATE).min(self.bitrate);
        let mut size = self.size;
        if scale && bitrate < self.bitrate {
            // At the floor the two smaller resizable presets can still
            // opt into one step down. Further pressure only skips frames.
            let limit = match bitrate {
                MIN_AUTO_BITRATE if size == 1080 => 720,
                MIN_AUTO_BITRATE if size == 1600 => 1080,
                ..=7_000_000 => 1600,
                7_000_001..=12_000_000 => 1920,
                _ => 0,
            };
            if size == 0 || (limit != 0 && limit < size) {
                size = limit;
            }
        }
        let mut next = Self {
            bitrate,
            size,
            ..self
        };
        // A phone producing more data than the route can carry will lose
        // prediction chains. Bound the wait for the next independent frame
        // only on an automatic cut. Leave explicit 4 Mbps streams alone.
        if bitrate < self.bitrate && bitrate == MIN_AUTO_BITRATE && !self.jpeg {
            next.short_gop = true;
        }
        // Some HEVC encoders overshoot a low target at full resolution.
        // Prefer fewer fresh frames over resetting the stream repeatedly.
        // Only automatic downshifts may lower the requested FPS ceiling.
        if bitrate < self.bitrate && next.low_rate_hevc() && (size == 0 || size >= 1600) {
            next.fps = next.fps.min(30);
        }
        next
    }

    pub fn standard_keyframes(self) -> Self {
        Self {
            short_gop: false,
            ..self
        }
    }

    fn arguments(self) -> String {
        // Make regular random access possible after a lost prediction chain.
        // The JPEG converter always decodes the full chain locally.
        let profile = if self.jpeg {
            "profile=1,"
        } else if self.baseline {
            "profile=1,i-frame-interval=1,"
        } else if self.short_gop {
            // With a 30 FPS HEVC cap, 0.4 s leaves room for roughly
            // the same number of predictions as 0.2 s at 60 FPS.
            match self.codec {
                VideoCodec::H264 => "bitrate-mode=2,i-frame-interval:float=0.2,",
                VideoCodec::H265 => "bitrate-mode=2,i-frame-interval:float=0.4,",
            }
        } else if self.bitrate <= 8_000_000 {
            "i-frame-interval=1,"
        } else {
            "i-frame-interval=2,"
        };
        // scrcpy advertises 60 fps to MediaCodec even with a lower
        // max_fps. Match the hint to keep natural keyframes near 1 s.
        let frame_rate = if self.low_rate_hevc() && self.fps < 60 {
            format!("frame-rate={},", self.fps)
        } else {
            String::new()
        };
        format!(
            "video_codec={} max_size={} max_fps={} video_bit_rate={} video_codec_options={frame_rate}{profile}max-bframes=0,latency=0",
            self.codec.name(),
            self.size,
            self.fps,
            self.bitrate
        )
    }
}

// A viewer can disconnect or cancel a bitrate change between the upload
// and scrcpy startup. Keep cleanup armed until the early unlink succeeds.
struct ServerJar {
    adb: Adb,
    serial: String,
    path: String,
    removed: bool,
}

impl ServerJar {
    async fn upload(adb: &Adb, serial: &str, scid: u32) -> Result<Self> {
        let remote = Self {
            adb: adb.clone(),
            serial: serial.to_owned(),
            path: format!("/data/local/tmp/aaphone-{scid:08x}.jar"),
            removed: false,
        };
        let mut jar = tempfile::Builder::new()
            .prefix("aaphone-")
            .suffix(".jar")
            .tempfile()?;
        jar.write_all(SERVER)?;
        jar.flush()?;
        adb.push_server(serial, jar.path(), &remote.path).await?;
        Ok(remote)
    }

    async fn unlink(&mut self) {
        self.removed = self
            .adb
            .shell(&self.serial, &["rm", "-f", &self.path])
            .await
            .is_ok();
    }
}

impl Drop for ServerJar {
    fn drop(&mut self) {
        if !self.removed
            && let Ok(rt) = tokio::runtime::Handle::try_current()
        {
            let adb = self.adb.clone();
            let serial = self.serial.clone();
            let path = self.path.clone();
            rt.spawn(async move {
                let _ = adb.shell(&serial, &["rm", "-f", &path]).await;
            });
        }
    }
}

// Audio has its own output-only server, so replacing an encoder or rotating
// the screen never interrupts sound. A control-only command never routes it.
#[derive(Clone, Copy)]
enum Channels {
    Mirror(Option<VideoConfig>),
    Output(AudioCodec),
    Display,
}

impl Channels {
    fn arguments(self) -> String {
        match self {
            Self::Mirror(Some(video)) => {
                format!("audio=false video=true {} control=true", video.arguments())
            }
            Self::Mirror(None) | Self::Display => "audio=false video=false control=true".to_owned(),
            Self::Output(codec) => format!(
                "audio=true video=false control=false audio_source=output audio_dup=false audio_codec={} audio_bit_rate=96000",
                codec.name()
            ),
        }
    }

    async fn connect(
        self,
        adb: &Adb,
        serial: &str,
    ) -> Result<(Option<TcpStream>, TcpStream, Child)> {
        let scid = Uuid::new_v4().as_fields().0 & 0x7fff_ffff;
        let socket_name = format!("scrcpy_{scid:08x}");
        let mut jar = ServerJar::upload(adb, serial, scid).await?;
        let remote = &jar.path;
        // All shell arguments here are generated constants, including the unique hex filename.
        let options = self.arguments();
        let cleanup = matches!(self, Self::Display);
        let shell = format!(
            "trap 'rm -f {remote}' EXIT; CLASSPATH={remote} app_process / com.genymobile.scrcpy.Server {VERSION} scid={scid:08x} log_level=warn tunnel_forward=true {options} send_device_meta=false power_on=false clipboard_autosync=false cleanup={cleanup}"
        );
        let mut process = adb.launch(serial, &["shell", &shell])?;
        let result = timeout(Duration::from_secs(12), async {
            // Wait until app_process is ready and emits the scrcpy dummy byte.
            let mut first = loop {
                if let Some(exit) = process.try_wait()? {
                    bail!("The scrcpy server on the phone exited · {exit}");
                }
                if let Ok(mut socket) = crate::transport::open(adb.port, serial, &socket_name).await
                    && let Ok(0) = socket.read_u8().await
                {
                    break socket;
                }
                sleep(Duration::from_millis(65)).await;
            };
            let mut sockets = if let Self::Mirror(Some(config)) = self {
                let second = crate::transport::open(adb.port, serial, &socket_name).await?;
                let codec = first.read_u32().await?;
                ensure!(
                    codec == config.codec.wire_id(),
                    "The phone could not start the encoder · {} (codec {codec:#x})",
                    config.codec.name()
                );
                (Some(first), second)
            } else {
                (None, first)
            };
            sockets.1.set_nodelay(true)?;
            if let Self::Output(codec) = self {
                codec.verify(sockets.1.read_u32().await?)?;
            }
            if cleanup {
                // scrcpy's Android cleanup process unlinks its own jar once loaded.
                // Never blank a panel before that process can restore it on disconnect.
                while adb
                    .shell(serial, &["test", "!", "-e", remote])
                    .await
                    .is_err()
                {
                    ensure!(
                        process.try_wait()?.is_none(),
                        "The display control service stopped."
                    );
                    sleep(Duration::from_millis(80)).await;
                }
                jar.removed = true;
            }
            Ok::<_, anyhow::Error>(sockets)
        })
        .await;
        // The server has loaded its classes. Keep the first video frame
        // off the critical path of a separate adb cleanup process. Short
        // control-only calls and startup failures still await cleanup.
        if !matches!(self, Self::Mirror(None) | Self::Display) && matches!(result, Ok(Ok(_))) {
            tokio::spawn(async move { jar.unlink().await });
        } else if !jar.removed {
            jar.unlink().await;
        }
        let (video, socket) = result.context("Timed out starting scrcpy.")??;
        Ok((video, socket, process))
    }
}

impl Session {
    async fn open(adb: &Adb, serial: &str, config: Option<VideoConfig>) -> Result<Self> {
        let (video, socket, child) = Channels::Mirror(config).connect(adb, serial).await?;
        Ok(Self {
            video,
            control: Control::new(socket, adb.clone(), serial.to_owned()),
            child,
        })
    }
}

impl Video {
    pub async fn open(
        adb: &Adb,
        serial: &str,
        max_size: u16,
        max_fps: u16,
    ) -> Result<(Self, Control)> {
        let config = VideoOptions::avc(max_size, max_fps).resolve(false)?;
        Self::with_config(adb, serial, config).await
    }

    /// The desktop converter only accepts Baseline AVC.
    pub async fn compatible(
        adb: &Adb,
        serial: &str,
        max_size: u16,
        max_fps: u16,
    ) -> Result<(Self, Control)> {
        let config = VideoOptions::avc(max_size, max_fps).resolve(true)?;
        Self::with_config(adb, serial, config).await
    }

    pub async fn with_config(
        adb: &Adb,
        serial: &str,
        config: VideoConfig,
    ) -> Result<(Self, Control)> {
        let mut session = Session::open(adb, serial, Some(config)).await?;
        session.control.warmup();
        Ok((
            Self {
                socket: session.video.context("No video received from scrcpy.")?,
                _child: session.child,
            },
            session.control,
        ))
    }

    /// Keep the wire header intact for the WebCodecs decoder. A session header has no payload.
    pub async fn next_packet(&mut self) -> Result<Vec<u8>> {
        packet::read_video(&mut self.socket).await
    }
}

fn payload_size(header: &[u8; 12]) -> Result<usize> {
    let value = u32::from_be_bytes(header[8..12].try_into().unwrap()) as usize;
    if header[0] & 0x80 != 0 {
        let width = u32::from_be_bytes(header[4..8].try_into().unwrap());
        ensure!(
            (1..=8192).contains(&width) && (1..=8192).contains(&value),
            "Invalid video dimensions."
        );
        return Ok(0);
    }
    ensure!(
        (1..=MAX_PACKET).contains(&value),
        "Invalid video packet length."
    );
    Ok(value)
}

// scrcpy timestamps the events when Android receives them. Keep the source timeline
// even if a brightness probe or a network burst queues several points at once.
struct Motion {
    from: Touch,
    to: Touch,
    resume: bool,
    steps: u32,
    start: Instant,
    duration: Duration,
}

impl Finger {
    fn lift_deadline(self, up: Touch, now: Instant) -> Instant {
        let mut deadline = now;
        if up.stopped_after(self.last) {
            // A queued Up can arrive alongside the final Move. Leave a
            // short margin over the platform's stopped-pointer threshold.
            deadline = deadline.max(self.sent + Duration::from_millis(50));
        }
        if up.elapsed_ms >= 450 {
            // Keep a long press from becoming a click after delayed Down,
            // without letting a client block the writer indefinitely.
            let source = self.down + Duration::from_millis(u64::from(up.elapsed_ms));
            deadline = deadline.max(source.min(now + Duration::from_millis(250)));
        }
        deadline
    }

    fn motion(self, to: Touch, now: Instant) -> Motion {
        let distance = to.distance(self.last);
        let short_edge = u32::from(to.width.min(to.height)).max(1);
        let interval = to.elapsed_ms.saturating_sub(self.last.elapsed_ms);
        let first = matches!(self.last.action, TouchAction::Down);
        let up = matches!(to.action, TouchAction::Up);
        let gap = now.saturating_duration_since(self.sent);
        let sparse = (first && (up || distance * 8 >= short_edge)) || interval > 40;
        let steps = if distance == 0 || to.resting_lift(self.last) {
            0
        } else if sparse {
            let min = if first && distance * 20 >= short_edge {
                3
            } else {
                1
            };
            (distance * 10).div_ceil(short_edge).clamp(min, 6)
        } else if !first && distance >= 2 && interval >= 26 {
            // Bridge sparse sampling without stretching the whole interval.
            2
        } else {
            1
        };
        // If packets stopped but the finger did not, Android may have
        // reset its velocity estimate. Start again at the last real point
        // and use a full sample interval, not a pair of bunched half steps.
        let resume = !first
            && steps == 1
            && (12..26).contains(&interval)
            && gap >= Duration::from_millis(36);
        let floor = Duration::from_millis(6 * u64::from(steps));
        // Keep recent points on their source cadence, even if a burst
        // reaches us in a single read. Do not replay a long gap in a
        // compacted prefix when that part of the gesture is already late.
        let (start, duration) = if sparse {
            let start = if steps > 1 { now } else { self.sent };
            let source = self.down + Duration::from_millis(u64::from(to.elapsed_ms));
            let duration = source
                .saturating_duration_since(start)
                .min(Duration::from_millis(48))
                .max(floor);
            (start, duration)
        } else {
            let duration = Duration::from_millis(u64::from(interval)).max(floor);
            let start = if resume {
                now.max(self.sent + Duration::from_millis(46))
            } else {
                self.due.max(now - duration / steps.max(1))
            };
            (start, duration)
        };
        Motion {
            from: self.last,
            to,
            resume,
            steps,
            start,
            duration,
        }
    }
}

impl Motion {
    fn samples(&self) -> impl Iterator<Item = (Instant, Touch)> + '_ {
        let first = if self.resume { 0 } else { 1 };
        (first..=self.steps).map(|i| self.point(i))
    }

    fn point(&self, index: u32) -> (Instant, Touch) {
        let blend = |a: u16, b: u16| {
            let sum = u32::from(a) * (self.steps - index) + u32::from(b) * index;
            ((sum + self.steps / 2) / self.steps) as u16
        };
        let at = self.start + self.duration * index / self.steps;
        (
            at,
            Touch {
                action: TouchAction::Move,
                x: blend(self.from.x, self.to.x),
                y: blend(self.from.y, self.to.y),
                ..self.to
            },
        )
    }
}

// The regular Windows async timer can round a sub-frame wait up to
// a full display interval. Sleep off the runtime workers with the
// standard library's high-resolution wait and an absolute deadline.
async fn wait_for_sample(at: Instant) {
    if at <= Instant::now() {
        return;
    }
    #[cfg(windows)]
    let _ = tokio::task::spawn_blocking(move || {
        let remaining = at.saturating_duration_since(Instant::now());
        if !remaining.is_zero() {
            std::thread::sleep(remaining);
        }
    })
    .await;
    #[cfg(not(windows))]
    tokio::time::sleep_until(at.into()).await;
}

impl Control {
    fn new(socket: TcpStream, adb: Adb, serial: String) -> Self {
        Self {
            socket,
            adb,
            serial,
            last_touch: None,
            typing: Typing::default(),
            clipboard_sequence: 0,
            finger: None,
            warmup: None,
            last_probe: None,
        }
    }

    fn warmup(&mut self) {
        if self.finger.is_some()
            || self
                .last_probe
                .is_some_and(|t| t.elapsed() < Duration::from_secs(3))
        {
            return;
        }
        let adb = self.adb.clone();
        let serial = self.serial.clone();
        self.last_probe = Some(Instant::now());
        self.warmup = Some(tokio::spawn(async move {
            let start = Instant::now();
            adb.screen_bright(&serial).await.then_some(start)
        }));
    }

    async fn prepare(&mut self) -> Result<()> {
        let fresh = |t: Instant| t.elapsed() < Duration::from_secs(4);
        if self.last_touch.is_some_and(fresh) {
            return Ok(());
        }
        if let Some(task) = self.warmup.take()
            && task.await.ok().flatten().is_some_and(fresh)
        {
            return Ok(());
        }
        self.adb.prepare_touch(&self.serial).await
    }

    async fn write(&mut self, bytes: &[u8]) -> Result<()> {
        timeout(Duration::from_secs(2), self.socket.write_all(bytes)).await??;
        Ok(())
    }

    /// scrcpy 5.0.1 TYPE_RESET_VIDEO. A late subscriber needs fresh codec headers.
    pub async fn reset_video(&mut self) -> Result<()> {
        self.write(&[17]).await
    }

    pub async fn cancel_touch(&mut self) -> Result<()> {
        if let Some(f) = self.finger.take() {
            self.write(
                &Touch {
                    action: TouchAction::Cancel,
                    ..f.last
                }
                .packet()?,
            )
            .await?;
        }
        Ok(())
    }

    pub async fn input(&mut self, input: StreamInput) -> Result<()> {
        match input {
            StreamInput::Touch(event) => self.touch(event).await,
            StreamInput::Command(StreamCommand::Tap {
                x,
                y,
                width,
                height,
                interval_ms,
                ..
            }) => {
                ensure!(self.finger.is_none(), "A gesture is already in progress.");
                let hold = tap_hold_ms(interval_ms)?;
                let down = Touch {
                    action: TouchAction::Down,
                    x,
                    y,
                    width,
                    height,
                    elapsed_ms: 0,
                };
                let up = Touch {
                    action: TouchAction::Up,
                    elapsed_ms: hold,
                    ..down
                };
                // Keep the contact registered across the wait so a disconnected
                // viewer can cancel it. Acknowledge the tap only after lift.
                self.touch(down).await?;
                wait_for_sample(Instant::now() + Duration::from_millis(hold.into())).await;
                self.touch(up).await
            }
            StreamInput::Command(StreamCommand::Prepare) => {
                self.warmup();
                Ok(())
            }
            StreamInput::Command(StreamCommand::Key { key }) => self.send_key(key).await,
            StreamInput::Command(StreamCommand::Edit(edit)) => self.send_edit(edit).await,
            StreamInput::Command(StreamCommand::Text { text }) => self.send_text(&text).await,
        }
    }

    async fn touch(&mut self, touch: Touch) -> Result<()> {
        let packet = touch.packet()?;
        if matches!(touch.action, TouchAction::Down) {
            self.finger = None;
            self.prepare().await?;
            self.write(&packet).await?;
            let now = Instant::now();
            self.finger = Some(Finger {
                last: touch,
                down: now,
                sent: now,
                due: now,
            });
            self.last_touch = Some(now);
            return Ok(());
        }
        // Retain the active contact across awaits. If a viewer disconnects
        // during interpolation, the shared controller still has to send Cancel.
        let Some(finger) = self.finger else {
            return Ok(());
        };
        if matches!(touch.action, TouchAction::Cancel)
            || (touch.width, touch.height) != (finger.last.width, finger.last.height)
        {
            return self.cancel_touch().await;
        }
        let path = finger.motion(touch, Instant::now());
        for (at, point) in path.samples() {
            wait_for_sample(at).await;
            self.write(&point.packet()?).await?;
        }
        if matches!(touch.action, TouchAction::Up) {
            if path.steps == 0 {
                wait_for_sample(finger.lift_deadline(touch, Instant::now())).await;
            }
            self.write(&packet).await?;
            self.finger = None;
        } else {
            let sent = Instant::now();
            let due = (path.start + path.duration).clamp(sent - Duration::from_millis(1), sent);
            self.finger = Some(Finger {
                last: touch,
                sent,
                due,
                ..finger
            });
        }
        self.last_touch = Some(Instant::now());
        Ok(())
    }

    pub async fn paste(&mut self, text: &str) -> Result<()> {
        const SET_CLIPBOARD: u8 = 9;
        const ACK_CLIPBOARD: u8 = 1;
        const HEADER_SIZE: usize = 1 + size_of::<u64>() + 1 + size_of::<u32>();
        const ACK_SIZE: usize = 1 + size_of::<u64>();
        validate_paste(text)?;
        self.typing.boundary(None).await;
        // Sequence numbers belong to the socket. A late ACK from a previous
        // draft must never count as confirmation for the current request.
        self.clipboard_sequence += 1;
        let sequence = self.clipboard_sequence.to_be_bytes();
        let mut packet = Vec::with_capacity(HEADER_SIZE + text.len());
        packet.push(SET_CLIPBOARD);
        packet.extend_from_slice(&sequence);
        packet.push(1); // Paste after setting the clipboard.
        packet.extend_from_slice(&(text.len() as u32).to_be_bytes());
        packet.extend_from_slice(text.as_bytes());
        timeout(Duration::from_secs(4), async {
            self.socket.write_all(&packet).await?;
            let mut ack = [0; ACK_SIZE];
            self.socket.read_exact(&mut ack).await?;
            ensure!(
                ack[0] == ACK_CLIPBOARD && ack[1..] == sequence,
                "The phone did not confirm the clipboard change."
            );
            Ok::<(), anyhow::Error>(())
        })
        .await
        .context("Paste confirmation timed out. Check the text field before trying again.")?
    }
}

pub(crate) fn validate_paste(text: &str) -> Result<()> {
    ensure!(
        !text.is_empty() && text.len() <= PASTE_BYTE_LIMIT && !text.contains('\0'),
        "Paste between 1 and 8,192 bytes."
    );
    Ok(())
}

// Keep the control socket and its server alive for the entire draft.
pub(crate) struct ClipboardSession(Session);

impl ClipboardSession {
    pub(crate) async fn open(adb: &Adb, serial: &str) -> Result<Self> {
        Ok(Self(Session::open(adb, serial, None).await?))
    }

    pub(crate) async fn paste(&mut self, text: &str) -> Result<()> {
        self.0.control.paste(text).await
    }
}

/// Standalone paste also works while the desktop is closed.
pub async fn paste(adb: &Adb, serial: &str, value: &str) -> Result<()> {
    validate_paste(value)?;
    ClipboardSession::open(adb, serial)
        .await?
        .paste(value)
        .await
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    #[ignore = "requires an explicitly selected physical phone"]
    async fn cancelled_encoder_start_removes_its_own_upload() -> Result<()> {
        let requested = std::env::var("AAPHONE_PHONE_SERIAL")?;
        ensure!(!requested.trim().is_empty(), "Select a phone first.");
        let adb = Adb::discover();
        let serial = crate::adb::resolve(&adb.devices().await?, Some(&requested))?;
        let id = Uuid::new_v4().as_fields().0 & 0x7fff_ffff;
        let jar = ServerJar::upload(&adb, &serial, id).await?;
        let path = jar.path.clone();
        adb.shell(&serial, &["test", "-f", &path]).await?;
        drop(jar);
        timeout(Duration::from_secs(5), async {
            while adb
                .shell(&serial, &["test", "!", "-e", &path])
                .await
                .is_err()
            {
                sleep(Duration::from_millis(80)).await;
            }
        })
        .await?;
        Ok(())
    }

    #[test]
    fn encoder_presets_are_independent_of_manual_bitrate() {
        let auto = VideoOptions {
            size: 0,
            fps: 60,
            codec: VideoCodec::H264,
            mbps: 0,
        };
        let base = auto.resolve(false).unwrap();
        assert_eq!(
            base,
            VideoOptions { mbps: 24, ..auto }.resolve(false).unwrap()
        );
        assert_eq!(base.bitrate, 24_000_000);
        assert_eq!(base.codec.wire_id(), 0x68323634);
        assert_eq!(VideoCodec::H265.wire_id(), 0x68323635);
        for (size, mbps) in [(0, 16), (1920, 12), (1600, 9), (1080, 6), (720, 3)] {
            for fps in [15, 30, 60] {
                let options = VideoOptions { size, fps, ..auto };
                let avc = options.resolve(false).unwrap();
                assert_eq!(
                    avc.bitrate,
                    (mbps * if fps == 60 { 1_500_000 } else { 1_000_000 }).max(4_000_000)
                );
                let hevc = VideoOptions {
                    codec: VideoCodec::H265,
                    ..options
                }
                .resolve(false)
                .unwrap();
                assert_ne!(avc, hevc);
                assert_eq!(hevc.bitrate, avc.bitrate);
                assert!(hevc.arguments().starts_with("video_codec=h265 "));
                let fixed = VideoOptions {
                    mbps: 8,
                    codec: VideoCodec::H265,
                    ..options
                }
                .resolve(false)
                .unwrap();
                assert_eq!(fixed.bitrate, 8_000_000);
                assert_ne!(hevc, fixed);
                assert_eq!(
                    fixed.arguments(),
                    format!(
                        "video_codec=h265 max_size={size} max_fps={fps} video_bit_rate=8000000 video_codec_options=i-frame-interval=1,max-bframes=0,latency=0"
                    )
                );
            }
        }
        let jpeg = auto.resolve(true).unwrap();
        assert_eq!(base.for_bandwidth(u32::MAX, false), base);
        assert_eq!(base.for_bandwidth(base.bitrate(), false), base);
        assert_eq!(base.for_bandwidth(4_000_000, true).size, 1600);
        assert_eq!(base.for_bandwidth(8_000_000, true).size, 1920);
        assert_eq!(base.for_bandwidth(base.bitrate(), true), base);
        let small = VideoOptions::avc(720, 60).resolve(false).unwrap();
        assert_eq!(small.for_bandwidth(2_000_000, true).size, 720);
        assert!(!jpeg.arguments().contains("i-frame-interval"));
        assert!(jpeg.arguments().contains("profile=1,"));
        assert_eq!(jpeg.fps, 20);
        assert_ne!(jpeg, base);
        assert_eq!(
            jpeg,
            VideoOptions { fps: 30, ..auto }.resolve(true).unwrap()
        );
        assert!(
            VideoOptions {
                codec: VideoCodec::H265,
                ..auto
            }
            .resolve(true)
            .is_err()
        );
        assert!(VideoOptions { mbps: 8, ..auto }.resolve(true).is_err());
        assert!(VideoOptions { mbps: 48, ..auto }.resolve(false).is_ok());
        assert!(VideoOptions { mbps: 49, ..auto }.resolve(false).is_err());
        assert!(VideoOptions { size: 1, ..auto }.resolve(false).is_err());
        assert!(VideoOptions { fps: 90, ..auto }.resolve(false).is_err());
    }

    #[test]
    fn every_auto_preset_stops_at_four_even_with_resizing() {
        for codec in [VideoCodec::H264, VideoCodec::H265] {
            for (size, scaled_size) in [
                (0, 1600),
                (1920, 1600),
                (1600, 1080),
                (1080, 720),
                (720, 720),
            ] {
                for fps in [15, 30, 60] {
                    let options = VideoOptions {
                        size,
                        fps,
                        codec,
                        mbps: 0,
                    };
                    let base = options.resolve(false).unwrap();
                    for scale in [false, true] {
                        let floor = base.for_bandwidth(4_000_000, scale);
                        assert_eq!(floor.bitrate(), 4_000_000);
                        assert_eq!(floor.size, if scale { scaled_size } else { size });
                        assert_eq!(floor.codec, codec);
                        assert!(floor.arguments().contains("video_bit_rate=4000000 "));
                        for hint in [0, 500_000, 1_000_000, 3_999_999] {
                            assert_eq!(base.for_bandwidth(hint, scale), floor);
                            assert_eq!(floor.for_bandwidth(hint, scale), floor);
                        }
                        for mbps in [1, 2, 3, 4] {
                            let manual = VideoOptions { mbps, ..options }.resolve(false).unwrap();
                            assert_eq!(manual.for_bandwidth(0, scale), manual);
                            assert_eq!(manual.bitrate(), u32::from(mbps) * 1_000_000);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn short_avc_keyframes_only_apply_during_automatic_floor_recovery() {
        let options = VideoOptions::avc(0, 60);
        let base = options.resolve(false).unwrap();
        let floor = base.for_bandwidth(MIN_AUTO_BITRATE, false);
        let fixed = VideoOptions { mbps: 4, ..options }.resolve(false).unwrap();
        assert_ne!(floor, fixed);
        assert_eq!(floor.standard_keyframes(), fixed);
        assert_eq!(floor.fps(), base.fps());
        assert_eq!(floor.size(), base.size());
        assert!(
            floor
                .arguments()
                .contains("bitrate-mode=2,i-frame-interval:float=0.2,")
        );
        assert!(!fixed.arguments().contains("bitrate-mode="));
        for preset in [
            base,
            base.for_bandwidth(4_500_000, false),
            VideoOptions::avc(720, 15).resolve(false).unwrap(),
            options.resolve(true).unwrap(),
            VideoOptions {
                codec: VideoCodec::H265,
                ..options
            }
            .resolve(false)
            .unwrap()
            .for_bandwidth(4_500_000, false),
        ] {
            assert_eq!(preset, preset.standard_keyframes());
        }
    }

    #[test]
    fn weak_hevc_avoids_full_rate_bursts_without_changing_manual_settings() {
        let options = VideoOptions {
            codec: VideoCodec::H265,
            ..VideoOptions::avc(0, 60)
        };
        let requested = options.resolve(false).unwrap();
        let weak = requested.for_bandwidth(2_000_000, false);
        assert_eq!((weak.size, weak.fps), (0, 30));
        assert!(
            weak.arguments()
                .contains("frame-rate=30,bitrate-mode=2,i-frame-interval:float=0.4,")
        );
        assert!(
            weak.standard_keyframes()
                .arguments()
                .contains("frame-rate=30,i-frame-interval=1,")
        );
        let manual = VideoOptions { mbps: 4, ..options }.resolve(false).unwrap();
        assert_eq!(manual.fps(), 60);
        assert_eq!(manual, manual.standard_keyframes());
        assert!(!manual.arguments().contains("bitrate-mode="));
        assert_eq!(requested.for_bandwidth(4_500_000, false).fps, 60);
        assert_eq!(
            requested.for_bandwidth(requested.bitrate(), false),
            requested
        );
        let smaller = VideoOptions {
            size: 1600,
            ..options
        }
        .resolve(false)
        .unwrap()
        .for_bandwidth(4_000_000, true);
        assert_eq!((smaller.size, smaller.fps), (1080, 60));
        let fixed = VideoOptions { mbps: 2, ..options }.resolve(false).unwrap();
        assert_eq!(fixed.for_bandwidth(2_000_000, false).fps, 60);
        let slow = VideoOptions { fps: 15, ..options }
            .resolve(false)
            .unwrap()
            .for_bandwidth(2_000_000, false);
        assert_eq!(slow.fps, 15);
        assert!(slow.arguments().contains("frame-rate=15,"));
    }

    #[test]
    fn native_video_and_sizes_are_bounded() {
        for fps in [15, 30, 60] {
            assert!(valid_fps(fps));
        }
        for fps in [0, 1, 59, 120, u16::MAX] {
            assert!(!valid_fps(fps));
        }
        for size in [0, 720, 1080, 1600, 1920] {
            assert!(valid_size(size));
        }
        for size in [1, 480, 1081, 8192, u16::MAX] {
            assert!(!valid_size(size));
        }
    }

    fn finger() -> Finger {
        let now = Instant::now();
        Finger {
            last: Touch {
                action: TouchAction::Down,
                x: 810,
                y: 1200,
                width: 1080,
                height: 2400,
                elapsed_ms: 0,
            },
            down: now,
            sent: now,
            due: now,
        }
    }

    #[test]
    fn sparse_drag_always_crosses_touch_slop_before_lift() {
        let f = finger();
        for (x, y) in [(270, 1200), (670, 1200), (810, 370), (0, 0), (1079, 2399)] {
            let up = Touch {
                action: TouchAction::Up,
                x,
                y,
                elapsed_ms: 120,
                ..f.last
            };
            let now = f.down + Duration::from_millis(130);
            let path = f.motion(up, now);
            assert!((3..=6).contains(&path.steps));
            let mut previous = now;
            for i in 1..=path.steps {
                let (time, p) = path.point(i);
                assert!(time > previous);
                previous = time;
                assert!(matches!(p.action, TouchAction::Move));
                assert!(p.packet().is_ok());
                if i == path.steps {
                    assert_eq!((p.x, p.y), (x, y));
                }
            }
            assert!(previous.duration_since(now) <= Duration::from_millis(48));
        }
    }

    #[test]
    fn taps_stay_taps_and_network_bursts_preserve_timing() {
        let f = finger();
        let tap = Touch {
            action: TouchAction::Up,
            elapsed_ms: 90,
            ..f.last
        };
        assert_eq!(f.motion(tap, f.sent).steps, 0);
        let point = Touch {
            action: TouchAction::Move,
            elapsed_ms: 30,
            x: 790,
            ..f.last
        };
        let single = f.motion(point, f.sent);
        assert_eq!(single.steps, 1);
        assert_eq!(single.point(1).0 - f.sent, Duration::from_millis(30));
        let now = f.sent + Duration::from_millis(100);
        assert!(f.motion(point, now).point(1).0 <= now);
        let extreme = Touch {
            elapsed_ms: u32::MAX,
            ..point
        };
        assert_eq!(
            f.motion(extreme, f.sent).duration,
            Duration::from_millis(48)
        );
    }

    #[test]
    fn fast_motion_uses_source_spacing_even_after_a_delayed_sample() {
        let mut f = finger();
        let mut event = Touch {
            action: TouchAction::Move,
            y: 1150,
            elapsed_ms: 16,
            ..f.last
        };
        let delayed = f.sent + Duration::from_millis(95);
        let path = f.motion(event, delayed);
        assert_eq!(path.steps, 1);
        assert_eq!(path.point(1).0, delayed);
        f.last = event;
        f.sent = delayed + Duration::from_micros(450);
        f.due = delayed;
        for (interval, distance) in [(8, 120), (16, 230), (17, 300)] {
            event.elapsed_ms += interval;
            event.y -= distance;
            let path = f.motion(event, f.sent);
            assert_eq!(path.steps, 1);
            let (due, point) = path.point(1);
            assert_eq!(due - f.due, Duration::from_millis(interval.into()));
            assert_eq!(point.y, event.y);
            f.due = due;
            f.sent = due + Duration::from_micros(500);
            f.last = event;
        }
    }

    #[test]
    fn a_stalled_flick_restarts_at_the_measured_position_without_extra_travel() {
        let mut f = finger();
        f.last.action = TouchAction::Move;
        f.last.elapsed_ms = 32;
        let to = Touch {
            elapsed_ms: 48,
            y: 1060,
            ..f.last
        };
        let now = f.sent + Duration::from_millis(40);
        let path = f.motion(to, now);
        let mut samples = path.samples();
        let (at, first) = samples.next().unwrap();
        let (end, last) = samples.next().unwrap();
        assert!(samples.next().is_none());
        assert!(at >= now);
        assert_eq!(end - at, Duration::from_millis(16));
        assert_eq!((first.x, first.y), (f.last.x, f.last.y));
        assert_eq!((last.x, last.y), (to.x, to.y));
        assert_eq!(f.motion(to, f.sent).samples().count(), 1);
        assert_eq!(f.motion(f.last, now).samples().count(), 0);
    }

    #[test]
    fn sparse_moves_are_bounded_and_lift_jitter_does_not_create_a_move() {
        let mut f = finger();
        f.last.action = TouchAction::Move;
        f.last.elapsed_ms = 32;
        let now = f.sent + Duration::from_millis(50);
        let sample = Touch {
            y: 980,
            elapsed_ms: 65,
            ..f.last
        };
        let path = f.motion(sample, now);
        assert_eq!(path.steps, 2);
        let (first, p) = path.point(1);
        assert_eq!((first, p.y), (now, 1090));
        let (last, p) = path.point(2);
        assert_eq!(p.y, sample.y);
        assert_eq!(last - first, Duration::from_micros(16_500));
        let up = Touch {
            action: TouchAction::Up,
            y: 1203,
            elapsed_ms: 37,
            ..f.last
        };
        assert_eq!(f.motion(up, now).steps, 0);
    }

    #[test]
    fn queued_lift_distinguishes_flick_stop_and_long_press() {
        let mut f = finger();
        let now = f.sent;
        let mut up = Touch {
            action: TouchAction::Up,
            elapsed_ms: 100,
            ..f.last
        };
        // No motion on a tap, no artificial delay.
        assert_eq!(f.lift_deadline(up, now), now);
        f.last.action = TouchAction::Move;
        f.last.elapsed_ms = 94;
        assert_eq!(f.lift_deadline(up, now), now);
        up.elapsed_ms = 232;
        up.y += 2;
        assert_eq!(f.lift_deadline(up, now), now + Duration::from_millis(50));
        let later = now + Duration::from_millis(90);
        assert_eq!(f.lift_deadline(up, later), later);
        up.elapsed_ms = 500;
        let late = now + Duration::from_millis(380);
        assert_eq!(f.lift_deadline(up, late), now + Duration::from_millis(500));
        up.elapsed_ms = u32::MAX;
        assert_eq!(f.lift_deadline(up, now), now + Duration::from_millis(250));
    }

    #[test]
    fn validate_media_before_allocation() {
        assert_eq!(
            payload_size(&[0x80, 0, 0, 0, 0, 0, 3, 0, 0, 0, 5, 0]).unwrap(),
            0
        );
        assert_eq!(
            payload_size(&[0x40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1, 0]).unwrap(),
            256
        );
        assert!(payload_size(&[0x20, 0, 0, 0, 0, 0, 0, 0, 255, 255, 255, 255]).is_err());
        assert!(payload_size(&[0; 12]).is_err());
    }
    #[test]
    fn touch_bounds_and_pressure() {
        let mut t = Touch {
            action: TouchAction::Down,
            x: 70,
            y: 150,
            width: 720,
            height: 1600,
            elapsed_ms: 0,
        };
        let p = t.packet().unwrap();
        assert_eq!(&p[18..24], &[2, 208, 6, 64, 255, 255]);
        t.action = TouchAction::Up;
        assert_eq!(&t.packet().unwrap()[22..24], &[0, 0]);
        t.y = 1600;
        assert!(t.packet().is_err());
    }

    #[tokio::test]
    async fn interrupted_tap_can_be_cancelled_before_lift() -> Result<()> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let socket = TcpStream::connect(listener.local_addr()?).await?;
        let (mut peer, _) = listener.accept().await?;
        let mut control = Control::new(socket, Adb::discover(), "offline-test".into());
        control.last_touch = Some(Instant::now());
        let input = r#"{"op":"tap","seq":7,"x":1,"y":2,"width":50,"height":100,"interval_ms":200}"#;
        let invalid = serde_json::from_str(&input.replace(":200}", ":9}"))?;
        assert!(control.input(invalid).await.is_err());
        let mut packet = [0; 32];
        tokio::select! {
            biased;
            read = peer.read_exact(&mut packet) => { read?; }
            result = control.input(serde_json::from_str(input)?) => panic!("unexpected lift: {result:?}"),
        }
        assert_eq!(packet[..2], [2, 0]);
        control.cancel_touch().await?;
        timeout(Duration::from_secs(1), peer.read_exact(&mut packet)).await??;
        assert_eq!(packet[..2], [2, 3]);
        assert!(control.finger.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn stream_tap_writes_one_validated_pair_without_adb_processes() -> Result<()> {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let socket = TcpStream::connect(listener.local_addr()?).await?;
        let (mut peer, _) = listener.accept().await?;
        let mut control = Control::new(socket, Adb::discover(), "offline-test".into());
        control.last_touch = Some(Instant::now());
        let input = r#"{"op":"tap","seq":42,"x":70,"y":150,"width":720,"height":1600}"#;
        let tap: StreamInput = serde_json::from_str(input)?;
        assert!(tap.requires_selection());
        assert_eq!(tap.tap_sequence(), Some(42));
        assert!(serde_json::from_str::<StreamInput>(&input.replace("720", "65536")).is_err());
        let invalid = serde_json::from_str(&input.replace("720", "70"))?;
        assert!(control.input(invalid).await.is_err());
        let start = Instant::now();
        control.input(tap).await?;
        assert!(start.elapsed() >= Duration::from_millis(65));
        let mut bytes = [0; 64];
        timeout(Duration::from_secs(1), peer.read_exact(&mut bytes)).await??;
        assert_eq!(bytes[..2], [2, 0]);
        assert_eq!(bytes[32..34], [2, 1]);
        assert_eq!(bytes[2..22], bytes[34..54]);
        assert_eq!(bytes[22..24], [255, 255]);
        assert_eq!(bytes[54..56], [0, 0]);
        assert!(control.finger.is_none());
        Ok(())
    }
}
