use super::{
    Service,
    access::Grant,
    flow::{AutoRate, TcpDelivery, Window},
    rtc,
};
use crate::capture::{Controller, Feed, Frame};
use aaphone_core::mirror::{StreamInput, Touch, VideoConfig};
use anyhow::Result;
use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt, future::BoxFuture};
use std::{sync::Arc, time::Duration};
use tokio::{
    sync::{RwLock, mpsc},
    time::{Instant, sleep, timeout},
};

type Candidate = (Feed, Arc<Controller>, Frame);
type Switch<'a> = BoxFuture<'a, Result<Candidate>>;

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Adaptation {
    Fixed,
    Bitrate,
    BitrateAndSize,
}

type Extent = (u16, u16);

#[derive(Default)]
struct Viewport {
    current: Option<Extent>,
    previous: Option<Extent>,
}

impl Viewport {
    fn update(&mut self, size: Extent, switched: bool) {
        let old = self.current.replace(size);
        self.previous = old.filter(|&p| switched && p != size && (p.0 > p.1) == (size.0 > size.1));
    }

    // A click can be in flight while the browser still displays the previous
    // keyframe. Only translate a known encoder resize, never a rotation or
    // malformed coordinates. The phone rejects a mismatched video extent.
    fn map(&self, t: &mut Touch) {
        if self.previous == Some((t.width, t.height))
            && let Some((w, h)) = self.current
            && t.x < t.width
            && t.y < t.height
        {
            let scale = |v: u16, from: u16, to: u16| {
                (((2 * v as u32 + 1) * to as u32) / (2 * from as u32)) as u16
            };
            t.x = scale(t.x, t.width, w);
            t.y = scale(t.y, t.height, h);
            t.width = w;
            t.height = h;
        }
    }
}

struct Active {
    controller: Arc<Controller>,
    viewport: Viewport,
}

pub(super) enum Feedback {
    Path(&'static str),
    Report { rtt: Option<Duration>, loss: f32 },
    ReceiverLoss(u32),
    Received(u64, Instant),
    Delivered(u64, Instant),
    Resync,
}

// Prepare a replacement in parallel. Keep the old picture and control
// channel alive until the new encoder actually produces a usable keyframe.
async fn prepare(app: &Service, config: VideoConfig) -> Result<Candidate> {
    timeout(Duration::from_secs(5), async {
        let (mut feed, controller) = app
            .pool
            .subscribe(&app.host.adb, &app.serial, config)
            .await?;
        let first = feed.next_frame().await?;
        Ok((feed, controller, first))
    })
    .await?
}

pub(super) async fn session(
    mut socket: WebSocket,
    app: Arc<Service>,
    grant: Grant,
    config: VideoConfig,
    adaptation: Adaptation,
    endpoint: Option<rtc::Endpoint>,
) {
    let link = if let Some(peer) = endpoint {
        let result = tokio::select! {
            _ = app.shutdown.cancelled() => return,
            _ = grant.ended() => return,
            result = timeout(Duration::from_secs(8), rtc::Link::open(&mut socket, peer, &app.rtc_tcp)) => result,
        };
        match result {
            Ok(Ok(link)) if app.target().await.is_ok() => Some(link),
            Err(_) => {
                let _ = socket.send(Message::Text("rtc-timeout".into())).await;
                return;
            }
            _ => {
                let _ = socket.send(Message::Text("unavailable".into())).await;
                return;
            }
        }
    } else {
        None
    };
    let config = if link.as_ref().is_some_and(rtc::Link::requires_baseline) {
        config.h264_baseline()
    } else {
        config
    };
    let session = app.pool.subscribe(&app.host.adb, &app.serial, config).await;
    let Ok((mut video, control)) = session else {
        let _ = socket.send(Message::Text("unavailable".into())).await;
        return;
    };
    let (mut output, mut input) = socket.split();
    let control = RwLock::new(Active {
        controller: control,
        viewport: Viewport::default(),
    });
    let (notify, mut feedback) = mpsc::channel(16);
    let rtc = link.is_some();
    let (media, packets) = mpsc::channel(1);
    let relay = async {
        if let Some(link) = link {
            let _ = link.run(packets, notify.clone()).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    let frames = async {
        let mut window = Window::new(config.jpeg());
        let mut tcp = None::<TcpDelivery>;
        let scaled = adaptation == Adaptation::BitrateAndSize;
        let floor = if adaptation == Adaptation::Fixed {
            config.bitrate()
        } else {
            VideoConfig::bandwidth_floor(scaled)
        };
        let mut bitrate = AutoRate::new(config.bitrate(), floor, Instant::now());
        let mut switching: Option<(u32, Switch<'_>)> = None;
        let mut skipped = 0;
        let mut reported = (bitrate.current(), 0);
        let mut last_report = None;
        loop {
            // During a downshift, drain to the *new* queue budget before
            // requesting its first keyframe. A full high-rate window can
            // otherwise leave seconds of queued video on a slow VPN.
            let sending_rate = switching.as_ref().map_or(bitrate.current(), |(next, _)| {
                (*next).min(bitrate.current())
            });
            let reducing = sending_rate < bitrate.current();
            let blocked = tcp
                .as_ref()
                .and_then(|delivery| delivery.blocked_until(sending_rate, Instant::now()));
            let full = blocked.is_some() || window.full(bitrate.current());
            let frame = tokio::select! {
                biased;
                event = feedback.recv() => {
                    // Always retire acknowledged bytes and service keyframe
                    // requests. Only estimate capacity while the source moves.
                    let since = video.active_since(Instant::now());
                    let active = switching.is_none() && bitrate.active(since);
                    let target = match event {
                        Some(Feedback::Path(transport)) => {
                            tcp = (transport == "tcp" && adaptation != Adaptation::Fixed).then(TcpDelivery::default);
                            let status = serde_json::json!({ "transport": transport });
                            let send = output.send(Message::Text(status.to_string().into()));
                            if !matches!(timeout(Duration::from_secs(5), send).await, Ok(Ok(()))) {
                                break;
                            }
                            None
                        }
                        Some(Feedback::Resync) => { video.resync(); None },
                        Some(Feedback::Delivered(sequence, at)) => window.acknowledge(sequence, at, bitrate.current())
                            .filter(|_| active).and_then(|sample| bitrate.observe(sample, at)),
                        Some(Feedback::Received(total, at)) => tcp.as_mut()
                            .and_then(|delivery| delivery.received(total, at, bitrate.current(), since.filter(|_|active)))
                            .and_then(|kbps| bitrate.receiver_limit(kbps, at)),
                        Some(Feedback::Report { rtt, loss }) if active =>
                            bitrate.observe_rtcp(rtt, loss, Instant::now()),
                        Some(Feedback::ReceiverLoss(kbps)) if active =>
                            bitrate.receiver_limit(kbps, Instant::now()),
                        Some(Feedback::Report {..} | Feedback::ReceiverLoss(_)) => None,
                        None => break,
                    };
                    if let Some(rate) = target && !control.read().await.controller.busy() {
                        let task = prepare(&app, config.for_bandwidth(rate, scaled));
                        switching = Some((rate, Box::pin(task)));
                    }
                    continue;
                }
                result = async { switching.as_mut().unwrap().1.as_mut().await }, if switching.is_some() && !full => {
                    let (rate, _) = switching.take().unwrap();
                    let mut active = control.write().await;
                    if let Ok((replacement, controller, first)) = result && !active.controller.busy() {
                        skipped += video.skipped();
                        video = replacement;
                        active.controller = controller;
                        if let Some(size) = first.dimensions() {
                            active.viewport.update(size, true);
                        }
                        bitrate.switched(rate, Instant::now());
                        first
                    } else {
                        // Some devices have no additional hardware encoder.
                        // Keep the working stream and back off before retrying.
                        bitrate.switched(bitrate.current(), Instant::now());
                        continue;
                    }
                }
                next = video.next_frame(), if !full && !reducing => match next {
                    Ok(frame) => {
                        if let Some(size) = frame.dimensions() {
                            control.write().await.viewport.update(size, false);
                        }
                        frame
                    },
                    Err(_) => break,
                },
                _ = async { tokio::time::sleep_until(blocked.unwrap()).await }, if blocked.is_some() => continue,
                _ = sleep(Duration::from_secs(8)), if full => break,
            };
            let now = Instant::now();
            let stats = (bitrate.current(), skipped + video.skipped());
            let send = async {
                if stats.0 != reported.0
                    || (stats.1 != reported.1
                        && last_report
                            .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(1)))
                {
                    let status = serde_json::json!({"bitrate":stats.0,"skipped":stats.1});
                    output
                        .send(Message::Text(status.to_string().into()))
                        .await?;
                    last_report = Some(now);
                    reported = stats;
                }
                if rtc {
                    if let Some(delivery) = tcp.as_mut() {
                        delivery.push(frame.payload_size());
                    }
                    media
                        .send((frame, bitrate.current()))
                        .await
                        .map_err(|_| anyhow::anyhow!("media closed"))?;
                    return Ok::<(), anyhow::Error>(());
                }
                let mut bytes = 0;
                for packet in frame.packets() {
                    bytes += packet.len();
                    output.feed(Message::Binary(packet)).await?;
                }
                // A native WebSocket Pong acknowledges all prior bytes. No
                // JavaScript timers, pixel readback or clock sync required.
                let sequence = window.push(bytes, now);
                output
                    .send(Message::Ping(sequence.to_be_bytes().to_vec().into()))
                    .await?;
                Ok(())
            };
            if !matches!(timeout(Duration::from_secs(5), send).await, Ok(Ok(()))) {
                break;
            }
        }
    };
    // A brightness probe or an interpolated swipe can take several frames.
    // Read delivery feedback concurrently without reordering phone commands.
    let (commands, mut events) = mpsc::channel(16);
    let incoming = async {
        while let Ok(Some(Ok(message))) = timeout(Duration::from_secs(55), input.next()).await {
            match message {
                Message::Text(data) if data.as_str() == "keepalive" => continue,
                Message::Text(data) if data.as_str() == "sync" && !config.jpeg() => {
                    let _ = notify.try_send(Feedback::Resync);
                }
                Message::Text(data) if rtc && data.len() <= 16 && data.starts_with("rtc-loss:") => {
                    if let Ok(kbps) = data[9..].parse() {
                        let _ = notify.try_send(Feedback::ReceiverLoss(kbps));
                    }
                }
                Message::Text(data) if rtc && data.len() <= 27 && data.starts_with("rtc-rx:") => {
                    if let Ok(total) = data[7..].parse() {
                        let _ = notify.try_send(Feedback::Received(total, Instant::now()));
                    }
                }
                Message::Pong(bytes) if !rtc => {
                    if let Ok(id) = bytes.as_ref().try_into() {
                        let _ = notify
                            .try_send(Feedback::Delivered(u64::from_be_bytes(id), Instant::now()));
                    }
                }
                Message::Text(data) if data.len() <= 2048 => {
                    let Ok(event) = serde_json::from_str::<StreamInput>(data.as_str()) else {
                        break;
                    };
                    if commands.send(event).await.is_err() {
                        break;
                    }
                }
                Message::Ping(_) | Message::Pong(_) => continue,
                _ => break,
            }
        }
    };
    let gestures = async {
        while let Some(mut event) = events.recv().await {
            if event.requires_selection() {
                let Ok(selection) = app.host.db.settings() else {
                    break;
                };
                if selection
                    .selected
                    .as_deref()
                    .is_some_and(|s| s != app.serial)
                {
                    break;
                }
            }
            let active = control.read().await;
            if let StreamInput::Touch(t) = &mut event {
                active.viewport.map(t);
            }
            if active.controller.input(event).await.is_err() {
                break;
            }
        }
    };
    let watch_target = async {
        loop {
            sleep(Duration::from_secs(2)).await;
            if app.target().await.is_err() {
                break;
            }
        }
    };
    tokio::select! {
        biased;
        _=app.shutdown.cancelled()=>{},
        _=grant.ended()=>{},
        _=watch_target=>{},
        _=relay=>{},
        _=frames=>{},
        _=gestures=>{},
        _=incoming=>{},
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use aaphone_core::mirror::TouchAction;

    #[test]
    fn delayed_touches_follow_the_encoder_but_never_cross_a_rotation() {
        let mut viewport = Viewport::default();
        viewport.update((1080, 2400), false);
        viewport.update((320, 720), true);
        let original = Touch {
            action: TouchAction::Down,
            width: 1080,
            height: 2400,
            x: 1079,
            y: 1200,
            elapsed_ms: 0,
        };
        let mut point = original;
        viewport.map(&mut point);
        assert_eq!(
            (point.x, point.y, point.width, point.height),
            (319, 360, 320, 720)
        );
        viewport.map(&mut point);
        assert_eq!((point.x, point.y), (319, 360));
        let mut malformed = Touch {
            x: 1080,
            ..original
        };
        viewport.map(&mut malformed);
        assert_eq!(malformed.x, malformed.width);
        viewport.update((1080, 2400), true);
        viewport.map(&mut point);
        assert!(point.x < 1080 && point.x >= 1076 && point.y.abs_diff(1200) < 3);
        viewport.update((2400, 1080), true);
        viewport.map(&mut point);
        assert_eq!((point.width, point.height), (1080, 2400));
    }
}
