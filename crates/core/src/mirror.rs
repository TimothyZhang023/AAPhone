//! scrcpy 5.0.1 is pinned: 5.x has session records and 61-bit PTS.
//! Only individually scoped ADB tunnels are used. Neither audio nor clipboard sync is enabled.
use crate::adb::Adb;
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

pub struct Video {
    socket: TcpStream,
    _child: Child,
}

pub struct Control {
    socket: TcpStream,
    adb: Adb,
    serial: String,
    last_touch: Option<Instant>,
    touching: bool,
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
}

impl Touch {
    fn packet(&self) -> Result<[u8; 32]> {
        ensure!(
            self.x < self.width
                && self.y < self.height
                && self.width <= 8192
                && self.height <= 8192,
            "触控坐标超出画面"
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

impl Session {
    async fn open(
        adb: &Adb,
        serial: &str,
        video: bool,
        max_size: u16,
        compatible: bool,
    ) -> Result<Self> {
        ensure!(
            matches!(max_size, 720 | 1080 | 1600 | 1920),
            "不支持的预览尺寸"
        );
        let scid = format!("{:08x}", Uuid::new_v4().as_fields().0 & 0x7fff_ffff);
        let remote = format!("/data/local/tmp/aaphone-{scid}.jar");
        let socket_name = format!("scrcpy_{scid}");
        let mut jar = tempfile::Builder::new()
            .prefix("aaphone-")
            .suffix(".jar")
            .tempfile()?;
        jar.write_all(SERVER)?;
        jar.flush()?;
        adb.push_server(serial, jar.path(), &remote).await?;
        drop(jar);
        // All shell arguments here are generated constants, including the unique hex filename.
        // The software path needs baseline AVC without reordered B frames.
        let (fps, codec_options) = if compatible {
            (12, " video_codec_options=profile=1,max-bframes=0")
        } else {
            (30, "")
        };
        let shell = format!(
            "trap 'rm -f {remote}' EXIT; CLASSPATH={remote} app_process / com.genymobile.scrcpy.Server {VERSION} scid={scid} log_level=warn tunnel_forward=true audio=false video={video} video_codec=h264 max_size={max_size} max_fps={fps} video_bit_rate=6000000 control=true send_device_meta=false power_on=false clipboard_autosync=false cleanup=false{codec_options}"
        );
        let mut process = adb.launch(serial, &["shell", &shell])?;
        let result = timeout(Duration::from_secs(12), async {
            // Wait until app_process is ready and emits the scrcpy dummy byte.
            let mut first = loop {
                if let Some(exit) = process.try_wait()? {
                    bail!("手机端 scrcpy 服务已退出 ({exit})");
                }
                if let Ok(mut socket) = crate::transport::open(serial, &socket_name).await
                    && let Ok(0) = socket.read_u8().await
                {
                    break socket;
                }
                sleep(Duration::from_millis(65)).await;
            };
            let (video_stream, control) = if video {
                let second = crate::transport::open(serial, &socket_name).await?;
                let codec = first.read_u32().await?;
                ensure!(
                    codec == u32::from_be_bytes(*b"h264"),
                    "设备不支持 H.264 预览 (codec {codec:#x})"
                );
                (Some(first), second)
            } else {
                (None, first)
            };
            control.set_nodelay(true)?;
            Ok::<_, anyhow::Error>((video_stream, control))
        })
        .await;
        // scrcpy has loaded all classes. Its own default cleanup uses the same early unlink.
        let _ = adb.shell(serial, &["rm", "-f", &remote]).await;
        let (video, socket) = result.context("启动 scrcpy 超时")??;
        Ok(Self {
            video,
            control: Control {
                socket,
                adb: adb.clone(),
                serial: serial.to_owned(),
                last_touch: None,
                touching: false,
            },
            child: process,
        })
    }
}

impl Video {
    pub async fn open(adb: &Adb, serial: &str, max_size: u16) -> Result<(Self, Control)> {
        Self::open_stream(adb, serial, max_size, false).await
    }

    /// Bound bandwidth and encoding work when the desktop must supply JPEG frames.
    pub async fn compatible(adb: &Adb, serial: &str) -> Result<(Self, Control)> {
        Self::open_stream(adb, serial, 1080, true).await
    }

    async fn open_stream(
        adb: &Adb,
        serial: &str,
        max_size: u16,
        compatible: bool,
    ) -> Result<(Self, Control)> {
        let session = Session::open(adb, serial, true, max_size, compatible).await?;
        Ok((
            Self {
                socket: session.video.context("scrcpy 未返回画面")?,
                _child: session.child,
            },
            session.control,
        ))
    }

    /// Keep the wire header intact for the WebCodecs decoder. A session header has no payload.
    pub async fn next_packet(&mut self) -> Result<Vec<u8>> {
        let mut header = [0u8; 12];
        self.socket
            .read_exact(&mut header)
            .await
            .context("投屏已断开")?;
        let length = payload_size(&header)?;
        let mut packet = Vec::with_capacity(12 + length);
        packet.extend_from_slice(&header);
        if length > 0 {
            packet.resize(12 + length, 0);
            self.socket.read_exact(&mut packet[12..]).await?;
        }
        Ok(packet)
    }
}

fn payload_size(header: &[u8; 12]) -> Result<usize> {
    let value = u32::from_be_bytes(header[8..12].try_into().unwrap()) as usize;
    if header[0] & 0x80 != 0 {
        let width = u32::from_be_bytes(header[4..8].try_into().unwrap());
        ensure!(
            (1..=8192).contains(&width) && (1..=8192).contains(&value),
            "无效的画面尺寸"
        );
        return Ok(0);
    }
    ensure!((1..=MAX_PACKET).contains(&value), "无效的视频包长度");
    Ok(value)
}

impl Control {
    pub async fn touch(&mut self, touch: Touch) -> Result<()> {
        let packet = touch.packet()?;
        if matches!(touch.action, TouchAction::Down) {
            self.touching = false;
            // No extra ADB work on moves, quick taps or a drag's release.
            if self
                .last_touch
                .is_none_or(|t| t.elapsed() >= Duration::from_secs(4))
            {
                self.adb.prepare_touch(&self.serial).await?;
            }
        } else if !self.touching {
            // An up event may already be queued when the first down was rejected.
            return Ok(());
        }
        timeout(Duration::from_secs(2), self.socket.write_all(&packet)).await??;
        self.last_touch = Some(Instant::now());
        self.touching = matches!(touch.action, TouchAction::Down | TouchAction::Move);
        Ok(())
    }

    pub async fn paste(&mut self, text: &str) -> Result<()> {
        ensure!(
            !text.is_empty() && text.len() <= 8192 && !text.contains('\0'),
            "粘贴内容必须在 1–8192 字节以内"
        );
        let mut packet = Vec::with_capacity(14 + text.len());
        packet.push(9);
        packet.extend_from_slice(&1u64.to_be_bytes());
        packet.push(1);
        packet.extend_from_slice(&(text.len() as u32).to_be_bytes());
        packet.extend_from_slice(text.as_bytes());
        timeout(Duration::from_secs(4), async {
            self.socket.write_all(&packet).await?;
            let mut ack = [0; 9];
            self.socket.read_exact(&mut ack).await?;
            ensure!(
                ack[0] == 1 && ack[1..] == 1u64.to_be_bytes(),
                "未收到手机剪贴板确认"
            );
            Ok::<(), anyhow::Error>(())
        })
        .await
        .context("手机粘贴确认超时，请先检查输入框，避免重复输入")?
    }
}

/// The single-shot MCP path also works while the desktop is closed.
pub async fn paste(adb: &Adb, serial: &str, value: &str) -> Result<()> {
    let mut session = Session::open(adb, serial, false, 720, false).await?;
    session.control.paste(value).await
}

#[cfg(test)]
mod tests {
    use super::*;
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
        };
        let p = t.packet().unwrap();
        assert_eq!(&p[18..24], &[2, 208, 6, 64, 255, 255]);
        t.action = TouchAction::Up;
        assert_eq!(&t.packet().unwrap()[22..24], &[0, 0]);
        t.y = 1600;
        assert!(t.packet().is_err());
    }
}
