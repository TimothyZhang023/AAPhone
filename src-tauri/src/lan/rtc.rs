//! LAN-only WebRTC video. Signalling and commands stay on the authenticated
//! WebSocket. ICE Lite only answers a browser at the same address as that socket.
mod tcp;
pub(super) use tcp::Hub as TcpHub;

use super::stream::Feedback;
use crate::capture::Frame;
use aaphone_core::mirror::VideoCodec;
use anyhow::{Context, Result, bail, ensure};
use axum::{
    body::Bytes,
    extract::ws::{Message, WebSocket},
};
use std::{
    net::{IpAddr, SocketAddr},
    sync::Arc,
    time::{Duration, Instant},
};
use str0m::{
    Candidate, Event, IceConnectionState, Input, Output, Rtc, RtcConfig,
    change::SdpOffer,
    media::{MediaTime, Mid, Pt},
    net::{Protocol, Receive, TcpType},
    rtp::Extension,
};
use tokio::{net::UdpSocket, sync::mpsc, time::sleep_until};

const RTX_PACKETS: usize = 1536;

#[derive(serde::Deserialize, Clone, Copy, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(super) enum Transport {
    Udp,
    Tcp,
}

#[derive(Clone, Copy)]
pub(super) struct Endpoint {
    pub local: IpAddr,
    pub peer: IpAddr,
    pub codec: VideoCodec,
    pub transport: Option<Transport>,
}

impl Endpoint {
    async fn bind(self) -> Result<UdpSocket> {
        for offset in 1..=4 {
            match UdpSocket::bind((self.local, super::PORT + offset)).await {
                Ok(socket) => return Ok(socket),
                Err(err) if err.kind() == std::io::ErrorKind::AddrInUse => continue,
                Err(err) => return Err(err.into()),
            }
        }
        bail!("no free LAN media port")
    }
}

// One receiving video transceiver, no remote destinations, TURN, arbitrary
// tracks or data channels. Only the browser initiates connectivity checks.
fn video_offer(sdp: &str) -> Result<SdpOffer> {
    let mut media = 0;
    let mut recvonly = false;
    let mut filtered = String::new();
    for line in sdp.lines() {
        if line.starts_with("m=") {
            ensure!(
                line.starts_with("m=video ") && media == 0,
                "expected one video track"
            );
            media += 1;
        }
        match line {
            "a=recvonly" if media == 1 => recvonly = true,
            "a=sendonly" | "a=sendrecv" | "a=inactive" | "a=ice-lite" => bail!("invalid direction"),
            "a=end-of-candidates" => continue,
            _ if line.starts_with("a=candidate:") || line.starts_with("a=remote-candidates:") => {
                continue;
            }
            _ => {}
        }
        filtered.push_str(line);
        filtered.push_str("\r\n");
    }
    ensure!(recvonly && media == 1, "missing receiving video track");
    Ok(SdpOffer::from_sdp_string(&filtered)?)
}

// scrcpy timestamps are Android monotonic microseconds. Preserve the source
// cadence through ADB bursts, rebasing only when a new encoder takes over.
#[derive(Default)]
struct VideoClock {
    origin: Option<(u64, u64)>,
    last: u64,
}

impl VideoClock {
    fn stamp(&mut self, source: u64, elapsed: Duration) -> MediaTime {
        // 12 microseconds is at least one 90 kHz tick.
        let minimum = self.last + 12;
        let now = elapsed.as_micros() as u64;
        let mapped = self
            .origin
            .and_then(|(first, base)| source.checked_sub(first).map(|delta| base + delta));
        let pts = match mapped {
            Some(pts) if pts.abs_diff(now) < 500_000 => pts.max(minimum),
            _ => {
                let base = now.max(minimum);
                self.origin = Some((source, base));
                base
            }
        };
        self.last = pts;
        MediaTime::from_micros(pts)
    }
}

// A large IDR can consist of hundreds of datagrams. Spread the burst over
// several small batches so a Wi-Fi queue doesn't lose the entire prediction
// chain. Never accumulate an unbounded pacing debt behind a single frame.
#[derive(Default)]
struct Pacer {
    due: Option<Instant>,
    bps: u64,
    deadline: Option<Instant>,
}

impl Pacer {
    fn begin(&mut self, rate: u32, pace: Option<u32>, now: Instant) {
        if let Some(bps) = pace {
            // Keep the short tail of the previous packet batch across
            // frames. Bound the time spent on any one large keyframe.
            self.bps = u64::from(bps);
            self.deadline = Some(now + Duration::from_millis(500));
            return;
        }
        // Allow headroom for RTP overhead, retransmits and VBR overshoot.
        self.bps = match rate {
            ..=3_500_000 => (u64::from(rate) * 11 / 5).max(3_300_000),
            _ => u64::from(rate) * 4,
        };
        // A drained frame cannot borrow the next frame's time budget.
        self.due = None;
        self.deadline = Some(now + Duration::from_millis(160));
    }

    fn send_at(&mut self, bytes: usize, now: Instant) -> Option<Instant> {
        let end = self.deadline?;
        if now >= end {
            self.due = None;
            return None;
        }
        let due = self.due.unwrap_or(now).max(now);
        self.due =
            Some((due + Duration::from_nanos(bytes as u64 * 8_000_000_000 / self.bps)).min(end));
        let ahead = due.saturating_duration_since(now);
        // On fast links keep even a full batch smaller than a typical
        // datagram receive buffer. On slow links use a few packets per tick.
        let burst = Duration::from_micros((480_000_000_000 / self.bps).clamp(3_000, 15_000));
        (ahead >= burst).then(|| due - burst / 2)
    }
}

// Prefer reusing the desktop encoder if the browser accepts High. Firefox
// and older devices may offer only Baseline. The SPS determines which
// negotiated payload type actually goes on the wire, including on rotation.
#[derive(Default)]
struct Payloads {
    avc: Vec<(u32, Pt)>,
    hevc: Option<Pt>,
}

impl Payloads {
    fn has_high(&self) -> bool {
        self.avc.iter().any(|(id, _)| id >> 16 == 100)
    }

    fn select(&self, headers: &[u8]) -> Option<Pt> {
        if let Some(pt) = self.hevc {
            return Some(pt);
        }
        // Both three and four byte Annex B start codes end in 00 00 01.
        let sps = headers
            .windows(6)
            .find(|v| v[..3] == [0, 0, 1] && v[3] & 31 == 7)?;
        let profile = u32::from(sps[4]);
        let constrained = sps[5] & 0x40 != 0;
        self.avc
            .iter()
            .filter(|(id, _)| id >> 16 == profile)
            .max_by_key(|(id, _)| (id & 0x4000 != 0) == constrained)
            .map(|(_, pt)| *pt)
    }
}

pub(super) struct Link {
    pacer: Pacer,
    rtc: Rtc,
    udp: Option<UdpSocket>,
    tcp: Option<tcp::Channel>,
    tcp_local: SocketAddr,
    path: Option<Protocol>,
    peer: IpAddr,
    track: Option<Mid>,
    payloads: Payloads,
    pt: Option<Pt>,
    headers: Bytes,
    start: Instant,
    clock: VideoClock,
    last_key: Option<Instant>,
    twcc: bool,
}

impl Link {
    pub fn requires_baseline(&self) -> bool {
        self.payloads.hevc.is_none() && !self.payloads.has_high()
    }

    pub async fn open(ws: &mut WebSocket, endpoint: Endpoint, hub: &TcpHub) -> Result<Self> {
        let Some(Ok(Message::Text(text))) = ws.recv().await else {
            bail!("expected offer")
        };
        let offer = video_offer(&text)?;
        let udp = match endpoint.transport {
            Some(Transport::Tcp) => None,
            Some(Transport::Udp) => Some(endpoint.bind().await?),
            None => endpoint.bind().await.ok(),
        };
        let tcp_local = SocketAddr::new(endpoint.local, super::PORT);
        let now = Instant::now();
        let mut config = RtcConfig::new()
            .set_ice_lite(true)
            .set_extension(5, Extension::PlayoutDelay)
            .clear_codecs()
            .set_send_buffer_video(RTX_PACKETS)
            .set_stats_interval(Some(Duration::from_millis(150)));
        let codec = match endpoint.codec {
            VideoCodec::H265 => {
                config.codec_config().enable_h265(true);
                "H265/90000"
            }
            VideoCodec::H264 => {
                for (pt, rtx, profile) in [
                    (112, 113, 0x64001f),
                    (114, 115, 0x4d001f),
                    (108, 109, 0x42e01f),
                    (127, 121, 0x42001f),
                ] {
                    config
                        .codec_config()
                        .add_h264(pt.into(), Some(rtx.into()), true, profile);
                }
                "H264/90000"
            }
        };
        let mut rtc = config.build(now);
        if let Some(socket) = &udp {
            rtc.add_local_candidate(Candidate::host(socket.local_addr()?, Protocol::Udp)?)
                .context("local UDP address")?;
        }
        let mut registration = if endpoint.transport != Some(Transport::Udp) {
            let candidate = Candidate::builder()
                .tcp()
                .host(tcp_local)
                .tcptype(TcpType::Passive)
                .build()?;
            rtc.add_local_candidate(candidate)
                .context("local TCP address")?;
            let ufrag = rtc.direct_api().local_ice_credentials().ufrag;
            Some(hub.register(tcp_local, endpoint.peer, ufrag)?)
        } else {
            None
        };
        let answer = rtc.sdp_api().accept_offer(offer)?.to_sdp_string();
        ensure!(
            answer.contains("a=sendonly") && answer.contains(codec),
            "unsupported video codec"
        );
        ws.send(Message::Text(answer.into())).await?;
        let mut link = Self {
            pacer: Pacer::default(),
            rtc,
            udp,
            tcp: None,
            tcp_local,
            path: None,
            peer: endpoint.peer,
            track: None,
            payloads: Payloads::default(),
            pt: None,
            headers: Bytes::new(),
            start: now,
            clock: VideoClock::default(),
            last_key: None,
            twcc: false,
        };
        let mut buf = [0; 2048];
        loop {
            let wake = link.flush(None).await?;
            if link.rtc.is_connected() && link.track.is_some() {
                return Ok(link);
            }
            tokio::select! {
                incoming = async { registration.as_mut().unwrap().rx.recv().await }, if registration.is_some() && link.tcp.is_none() => {
                    if let Some(pending) = incoming {
                        link.accept(pending)?;
                    }
                }
                result = link.read(&mut buf) => result?,
                _ = sleep_until(wake.into()) => link.rtc.handle_input(Input::Timeout(Instant::now()))?,
                _ = ws.recv() => bail!("viewer left during negotiation"),
            }
        }
    }

    fn accept(&mut self, incoming: tcp::Incoming) -> Result<()> {
        let request = Input::Receive(
            Instant::now(),
            Receive {
                proto: Protocol::Tcp,
                source: incoming.channel.peer,
                destination: self.tcp_local,
                contents: incoming.first.as_ref().try_into()?,
            },
        );
        // Matching an ICE username only routes a packet. Let the ICE
        // stack check the binding before assigning the session's TCP slot.
        if incoming.channel.peer.ip() == self.peer && self.rtc.accepts(&request) {
            self.rtc.handle_input(request)?;
            self.tcp = Some(incoming.channel);
        }
        Ok(())
    }

    async fn read(&mut self, buf: &mut [u8]) -> Result<()> {
        tokio::select! {
            result = async {self.udp.as_ref().unwrap().recv_from(buf).await}, if self.udp.is_some() => {
                let (n, source) = result?;
                if source.ip() == self.peer && let Ok(contents) = buf[..n].try_into() {
                    self.rtc.handle_input(Input::Receive(Instant::now(), Receive {
                        proto: Protocol::Udp, source,
                        destination: self.udp.as_ref().unwrap().local_addr()?, contents,
                    }))?;
                }
            }
            packet = async {self.tcp.as_mut().unwrap().read().await}, if self.tcp.is_some() => {
                if let Some(packet) = packet {
                    let source = self.tcp.as_ref().unwrap().peer;
                    if let Ok(contents) = packet.as_ref().try_into() {
                        self.rtc.handle_input(Input::Receive(Instant::now(), Receive {
                            proto: Protocol::Tcp, source, destination: self.tcp_local, contents,
                        }))?;
                    }
                } else {
                    self.tcp = None;
                    // A browser may close the unused TCP check after nominating UDP.
                    ensure!(self.path != Some(Protocol::Tcp), "TCP media closed");
                }
            }
            else => std::future::pending::<()>().await,
        }
        Ok(())
    }

    async fn flush(&mut self, tx: Option<&mpsc::Sender<Feedback>>) -> Result<Instant> {
        while self.rtc.is_alive() {
            match self.rtc.poll_output()? {
                Output::Timeout(wake) => {
                    if let Some(channel) = &mut self.tcp {
                        channel.flush().await?;
                    }
                    return Ok(wake);
                }
                Output::Transmit(data) => {
                    if data.destination.ip() != self.peer {
                        continue;
                    }
                    if data.proto == Protocol::Tcp {
                        if let Some(channel) = &mut self.tcp
                            && data.destination == channel.peer
                        {
                            channel.send(Vec::from(data.contents).into()).await?;
                        }
                    } else if data.proto == Protocol::Udp
                        && let Some(udp) = &self.udp
                    {
                        if let Some(at) = self.pacer.send_at(data.contents.len(), Instant::now()) {
                            sleep_until(at.into()).await;
                        }
                        udp.send_to(&data.contents, data.destination).await?;
                    }
                }
                Output::Event(Event::IceConnectionStateChange(
                    IceConnectionState::Disconnected,
                )) => break,
                Output::Event(Event::MediaAdded(media)) => {
                    let writer = self.rtc.writer(media.mid).context("no send track")?;
                    let mut payloads = Payloads::default();
                    for param in writer.payload_params() {
                        let fmt = param.spec().format;
                        if let Some(profile) = fmt.profile_level_id {
                            payloads.avc.push((profile, param.pt()));
                        } else if fmt.h265_profile_tier_level.is_some() {
                            payloads.hevc = Some(param.pt());
                        }
                    }
                    ensure!(
                        !payloads.avc.is_empty() || payloads.hevc.is_some(),
                        "no video payload"
                    );
                    self.payloads = payloads;
                    self.track = Some(media.mid);
                }
                Output::Event(Event::KeyframeRequest(_)) => {
                    // A request in flight as the encoder changes should not
                    // invalidate the fresh keyframe we just sent.
                    if let Some(tx) = tx
                        && self
                            .last_key
                            .is_some_and(|t| t.elapsed() > Duration::from_millis(150))
                    {
                        let _ = tx.try_send(Feedback::Resync);
                    }
                }
                Output::Event(Event::PeerStats(stats)) => {
                    if let Some(pair) = stats.selected_candidate_pair
                        && let Some(tx) = tx
                        && self.path != Some(pair.protocol)
                    {
                        let name = if pair.protocol == Protocol::Tcp {
                            "tcp"
                        } else {
                            "udp"
                        };
                        if tx.try_send(Feedback::Path(name)).is_ok() {
                            self.path = Some(pair.protocol);
                        }
                    }
                    if let Some(loss) = stats.egress_loss_fraction
                        && let Some(tx) = tx
                    {
                        self.twcc = true;
                        let _ = tx.try_send(Feedback::Report {
                            loss,
                            rtt: stats.rtt,
                        });
                    }
                }
                Output::Event(Event::MediaEgressStats(stats)) if !self.twcc => {
                    // A receiver without transport-wide feedback can still
                    // report packet loss in an ordinary RTCP Receiver Report.
                    if let Some(loss) = stats.loss
                        && let Some(tx) = tx
                    {
                        let _ = tx.try_send(Feedback::Report {
                            loss,
                            rtt: stats.rtt,
                        });
                    }
                }
                _ => {}
            }
        }
        bail!("media session closed")
    }

    fn write(&mut self, frame: Frame) -> Result<()> {
        let mid = self.track.context("missing video track")?;
        for packet in frame.packets() {
            if packet[0] & 0x80 != 0 {
                continue;
            }
            if packet[0] & 0x40 != 0 {
                self.headers = packet.slice(12..);
                self.pt = self.payloads.select(&self.headers);
                // Do not let retransmissions from the previous encoder
                // compete with the replacement's first keyframe.
                if let Some(stream) = self.rtc.direct_api().stream_tx_by_mid(mid, None) {
                    stream.set_rtx_cache(RTX_PACKETS, Duration::from_millis(350), Some(0.1));
                }
                self.clock.origin = None;
                continue;
            }
            let now = Instant::now();
            let source = u64::from_be_bytes(packet[..8].try_into()?) & ((1 << 61) - 1);
            let pts = self.clock.stamp(source, now.duration_since(self.start));
            let payload: Arc<[u8]> = if packet[0] & 0x20 != 0 {
                self.last_key = Some(now);
                [&self.headers[..], &packet[12..]].concat().into()
            } else {
                packet[12..].into()
            };
            self.rtc
                .writer(mid)
                .context("missing writer")?
                .playout_delay(MediaTime::ZERO, MediaTime::ZERO)
                .write(
                    self.pt.context("unnegotiated video profile")?,
                    now,
                    pts,
                    payload,
                )?;
        }
        Ok(())
    }

    pub async fn run(
        mut self,
        mut frames: mpsc::Receiver<(Frame, u32, Option<u32>)>,
        tx: mpsc::Sender<Feedback>,
    ) -> Result<()> {
        let mut buf = [0; 2048];
        loop {
            let wake = self.flush(Some(&tx)).await?;
            tokio::select! {
                result = self.read(&mut buf) => result?,
                _ = sleep_until(wake.into()) => self.rtc.handle_input(Input::Timeout(Instant::now()))?,
                frame = frames.recv() => {
                    let Some((frame, rate, pace)) = frame else {return Ok(())};
                    self.pacer.begin(rate, pace, Instant::now());
                    self.write(frame)?;
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use str0m::media::{Direction, MediaKind};

    #[test]
    fn only_a_single_receiving_video_can_negotiate() {
        let mut remote = RtcConfig::new().build(Instant::now());
        remote.add_local_candidate(
            Candidate::host("192.0.2.3:4999".parse().unwrap(), "udp").unwrap(),
        );
        let mut changes = remote.sdp_api();
        changes.add_media(MediaKind::Video, Direction::RecvOnly, None, None, None);
        let (offer, _) = changes.apply().unwrap();
        let original = offer.to_sdp_string();
        assert!(original.contains("a=candidate:"));
        let clean = video_offer(&original).unwrap().to_sdp_string();
        assert!(!clean.contains("a=candidate:"));
        assert!(clean.contains("a=recvonly"));
        for bad in [
            original.replace("a=recvonly", "a=sendrecv"),
            original.replace("a=recvonly", "a=sendonly"),
            original.replace("m=video ", "m=audio "),
            format!("{original}m=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\n"),
            format!("{original}m=video 9 UDP/TLS/RTP/SAVPF 99\r\n"),
            format!("{original}a=ice-lite\r\n"),
            "v=0\r\n".into(),
        ] {
            assert!(video_offer(&bad).is_err());
        }
    }

    #[test]
    fn the_encoder_profile_selects_a_negotiated_payload() {
        let mut payloads = Payloads {
            avc: vec![(0x42001f, 100.into()), (0x42e01f, 101.into())],
            hevc: None,
        };
        assert!(!payloads.has_high());
        assert_eq!(
            payloads.select(&[0, 0, 0, 1, 0x67, 66, 0xc0, 51]),
            Some(101.into())
        );
        assert_eq!(
            payloads.select(&[0, 0, 1, 0x67, 66, 0, 31]),
            Some(100.into())
        );
        let high = [0, 0, 0, 1, 0x67, 100, 0, 51];
        assert_eq!(payloads.select(&high), None);
        payloads.avc.push((0x64001f, 102.into()));
        assert!(payloads.has_high());
        assert_eq!(payloads.select(&high), Some(102.into()));
        assert_eq!(payloads.select(&[0, 0, 1, 0x67, 100]), None);
        assert_eq!(payloads.select(&[0, 0, 1, 0x68, 100, 0]), None);
        let hevc = Payloads {
            avc: vec![],
            hevc: Some(104.into()),
        };
        assert_eq!(hevc.select(&[0, 0, 0, 1, 0x40, 0x01]), Some(104.into()));
    }

    #[test]
    fn video_timestamps_preserve_android_cadence_and_survive_an_encoder_change() {
        let mut clock = VideoClock::default();
        let ms = Duration::from_millis;
        let us = MediaTime::from_micros;
        assert_eq!(clock.stamp(9_500_000, ms(500)), us(500_000));
        assert_eq!(clock.stamp(9_516_667, ms(545)), us(516_667));
        assert_eq!(clock.stamp(9_533_333, ms(546)), us(533_333));
        assert_eq!(clock.stamp(9_533_333, ms(546)), us(533_345));
        assert_eq!(clock.stamp(10, ms(980)), us(980_000));
        clock.origin = None;
        assert_eq!(clock.stamp(7_000_000, ms(981)), us(981_000));
    }

    #[test]
    fn constrained_udp_accounts_for_packets_across_frames_and_bounds_each_burst() {
        let start = Instant::now();
        let mut pacer = Pacer::default();
        let end = start + Duration::from_millis(500);
        pacer.begin(4_000_000, Some(2_000_000), start);
        for _ in 0..4 {
            assert!(pacer.send_at(1000, start).is_none());
        }
        pacer.begin(4_000_000, Some(2_000_000), start);
        for _ in 0..200 {
            let at = pacer.send_at(1000, start).unwrap();
            assert!(at > start && at <= end);
        }
        assert!(pacer.send_at(1000, end).is_none());
        pacer.begin(4_000_000, None, end);
        assert!(pacer.send_at(1000, end).is_none());
    }

    #[test]
    fn pacing_limits_bursts_without_delaying_handshake_or_later_frames() {
        let start = Instant::now();
        let mut pacer = Pacer::default();
        assert!(pacer.send_at(1200, start).is_none());
        pacer.begin(1_500_000, None, start);
        assert!(pacer.send_at(1200, start).is_none());
        let deadline = start + Duration::from_millis(160);
        let mut paced = 0;
        for _ in 0..200 {
            if let Some(at) = pacer.send_at(1200, start) {
                assert!(at > start && at <= deadline);
                paced += 1;
            }
        }
        assert!(paced > 100);
        assert!(pacer.send_at(1200, deadline).is_none());
        pacer.begin(24_000_000, None, deadline);
        for _ in 0..30 {
            assert!(pacer.send_at(1200, deadline).is_none());
        }
    }
}
