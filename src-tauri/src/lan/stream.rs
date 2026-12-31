use super::{
    Service,
    access::Grant,
    flow::{AutoRate, TcpDelivery, UdpDelivery, Window},
    rtc,
};
use crate::capture::{Controller, Feed, Frame};
use aaphone_core::mirror::{StreamCommand, StreamInput, Touch, TouchAction, VideoConfig};
use anyhow::Result;
use axum::extract::ws::{Message, WebSocket};
use futures_util::{SinkExt, StreamExt, future::BoxFuture};
use std::{collections::VecDeque, sync::Arc, time::Duration};
use tokio::{
    sync::{Mutex, mpsc},
    time::{Instant, MissedTickBehavior, interval, sleep, timeout, timeout_at},
};

type Candidate = (Feed, Arc<Controller>, Frame);
type Subscription = (Feed, Arc<Controller>);

#[derive(Clone, Copy, PartialEq, Eq)]
pub(super) enum Adaptation {
    Fixed,
    Bitrate,
    BitrateAndSize,
}

type Extent = (u16, u16);

#[derive(Clone, Copy, Default)]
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

// A gesture must finish on the scrcpy socket that injected Down. A rate
// cut can replace the video immediately, even during a long drag. Retain
// at most that one original encoder until Up, Cancel or disconnection.
struct Contact {
    controller: Arc<Controller>,
    viewport: Viewport,
    previous_video: Option<Feed>,
}

struct Active {
    controller: Arc<Controller>,
    viewport: Viewport,
    contact: Option<Contact>,
}

impl Active {
    fn switch(&mut self, previous: Feed, next: Arc<Controller>, size: Option<Extent>) {
        if let Some(contact) = &mut self.contact
            && Arc::ptr_eq(&self.controller, &contact.controller)
        {
            contact.previous_video = Some(previous);
        }
        self.controller = next;
        if let Some(size) = size {
            self.viewport.update(size, true);
        }
    }

    async fn input(&mut self, mut event: StreamInput) -> Result<()> {
        if let StreamInput::Command(StreamCommand::Tap { width, height, .. }) = &event {
            anyhow::ensure!(
                self.contact.is_none()
                    && self
                        .viewport
                        .current
                        .is_none_or(|size| size == (*width, *height)),
                "Tap no longer matches the visible frame."
            );
        }
        let StreamInput::Touch(t) = &mut event else {
            return self.controller.input(event).await;
        };
        if matches!(t.action, TouchAction::Down) && self.contact.is_none() {
            self.contact = Some(Contact {
                controller: self.controller.clone(),
                viewport: self.viewport,
                previous_video: None,
            });
        }
        let Some(contact) = &self.contact else {
            return Ok(());
        };
        let release = matches!(t.action, TouchAction::Up | TouchAction::Cancel);
        contact.viewport.map(t);
        contact.controller.input(event).await?;
        if release {
            self.contact = None;
        }
        Ok(())
    }
}

pub(super) enum Feedback {
    Tap(u32, bool),
    Path(&'static str),
    Received(u64, Instant),
    Report { rtt: Option<Duration>, loss: f32 },
    ReceiverLoss(u32),
    Delivered(u64, Instant),
    Pong(u32, Instant),
    Resync,
}

// Keep the small, once-per-second latency probe independent of the video
// window. Its 4-byte Pong must never retire an 8-byte frame acknowledgement,
// even when the screen is idle or the TCP queue is growing.
#[derive(Default)]
struct Probe {
    id: u32,
    sent: Option<Instant>,
}

impl Probe {
    fn start(&mut self, now: Instant) -> Option<Message> {
        if self
            .sent
            .is_some_and(|t| now.duration_since(t) < Duration::from_secs(4))
        {
            return None;
        }
        self.id = self.id.wrapping_add(1);
        self.sent = Some(now);
        Some(Message::Ping(self.id.to_be_bytes().to_vec().into()))
    }

    fn finish(&mut self, id: u32, at: Instant) -> Option<Duration> {
        if id != self.id {
            return None;
        }
        at.checked_duration_since(self.sent.take()?)
    }
}

// Recheck the queue before each dispatch. A TCP burst can span several
// reads while the previous point is being timed. Keep the last 100 ms of
// the trajectory intact for Android's velocity tracker. Never compress
// across a reversal, a different extent or a same-time release sequence.
fn next_input(
    queue: &mut VecDeque<StreamInput>,
    previous: &mut Option<Touch>,
) -> Option<StreamInput> {
    let sample = |e: &StreamInput| match e {
        StreamInput::Touch(p)
            if matches!(p.action, TouchAction::Move) && p.x < p.width && p.y < p.height =>
        {
            Some(*p)
        }
        _ => None,
    };
    if let Some(a) = *previous {
        let mut end = a;
        let mut count = 0;
        for event in queue.iter() {
            let Some(point) = sample(event) else { break };
            if (point.width, point.height) != (a.width, a.height)
                || point.elapsed_ms <= end.elapsed_ms
            {
                break;
            }
            end = point;
            count += 1;
        }
        // A pause before lift explicitly terminates inertia. Keep the
        // endpoint and any turns, but old straight segments can drain now.
        let stopped =
            matches!(queue.get(count), Some(StreamInput::Touch(up)) if up.stopped_after(end));
        while count >= 2
            && let (Some(b), Some(c)) = (sample(&queue[0]), sample(&queue[1]))
            && (stopped || end.elapsed_ms - b.elapsed_ms > 100)
            && (a.x.min(c.x)..=a.x.max(c.x)).contains(&b.x)
            && (a.y.min(c.y)..=a.y.max(c.y)).contains(&b.y)
        {
            queue.pop_front();
            count -= 1;
        }
    }
    let event = queue.pop_front()?;
    *previous = sample(&event);
    Some(event)
}

// Starting Android's encoder can take several hundred milliseconds. Open it
// while the old TCP window drains. Wait to read its first usable keyframe
// until the new window has credit, so stale frames stay at the source.
struct Switch<'a> {
    rate: u32,
    opening: BoxFuture<'a, Result<Subscription>>,
    fallback: Option<BoxFuture<'a, Result<Subscription>>>,
    ready: Option<Subscription>,
    deadline: Instant,
}

impl<'a> Switch<'a> {
    fn new(app: &'a Service, config: VideoConfig) -> Self {
        let open = |cfg| -> BoxFuture<'a, Result<Subscription>> {
            Box::pin(app.pool.viewer(&app.host.adb, &app.serial, cfg))
        };
        let standard = config.standard_keyframes();
        Self {
            rate: config.bitrate(),
            opening: open(config),
            fallback: (standard != config).then(|| open(standard)),
            ready: None,
            deadline: Instant::now() + Duration::from_secs(5),
        }
    }

    async fn first(&mut self, full: bool, deadline: Instant) -> Result<Frame> {
        if self.ready.is_none() {
            self.ready = Some(timeout_at(deadline, &mut self.opening).await??);
        }
        if full {
            // Feedback or a delivery timeout re-enters select with new credit.
            return std::future::pending().await;
        }
        let (feed, _) = self.ready.as_mut().unwrap();
        timeout_at(deadline, feed.next_frame()).await?
    }

    async fn next(&mut self, full: bool) -> Result<Candidate> {
        // Hardware can reject CBR or a fractional GOP after announcing
        // the codec. Cover the first keyframe as well as the handshake.
        // Both attempts share the original deadline and target bitrate.
        let first = if self.fallback.is_some() {
            match self
                .first(full, self.deadline - Duration::from_secs(2))
                .await
            {
                Ok(first) => first,
                Err(_) => {
                    self.ready = None;
                    self.opening = self.fallback.take().unwrap();
                    self.first(full, self.deadline).await?
                }
            }
        } else {
            self.first(full, self.deadline).await?
        };
        let (feed, controller) = self.ready.take().unwrap();
        Ok((feed, controller, first))
    }
}

pub(super) async fn session(
    mut socket: WebSocket,
    app: Arc<Service>,
    grant: Grant,
    config: VideoConfig,
    adaptation: Adaptation,
    paint_ack: bool,
    endpoint: Option<rtc::Endpoint>,
) {
    let link = if let Some(peer) = endpoint {
        let result = tokio::select! {
            _ = app.shutdown.cancelled() => return,
            _ = grant.ended() => return,
            result = timeout(Duration::from_secs(if peer.transport == Some(rtc::Transport::Stun) { 14 } else { 8 }), rtc::Link::open(&mut socket, peer, &app.rtc_tcp)) => result,
        };
        match result {
            Ok(Ok(link)) if app.target().await.is_ok() => Some(link),
            _ => {
                let _ = socket.send(Message::Text("rtc-timeout".into())).await;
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
    let rtc = link.is_some();
    let session = app.pool.viewer(&app.host.adb, &app.serial, config).await;
    let Ok((mut video, control)) = session else {
        let _ = socket.send(Message::Text("unavailable".into())).await;
        return;
    };
    video.set_tcp(!rtc);
    let (mut output, mut input) = socket.split();
    let control = Mutex::new(Active {
        controller: control,
        viewport: Viewport::default(),
        contact: None,
    });
    let (notify, mut feedback) = mpsc::channel(16);
    let (media, packets) = mpsc::channel(1);
    let relay = async {
        if let Some(link) = link {
            let _ = link.run(packets, notify.clone()).await;
        } else {
            std::future::pending::<()>().await;
        }
    };
    let frames = async {
        let mut tcp = None::<TcpDelivery>;
        let mut udp = None::<UdpDelivery>;
        let mut probe = Probe::default();
        let mut ticks = interval(Duration::from_secs(1));
        ticks.set_missed_tick_behavior(MissedTickBehavior::Skip);
        let mut window = Window::new(config.jpeg());
        let scaled = adaptation == Adaptation::BitrateAndSize;
        let mut bitrate = AutoRate::new(
            config.bitrate(),
            adaptation != Adaptation::Fixed,
            Instant::now(),
        );
        let mut switching: Option<Switch<'_>> = None;
        let mut skipped = 0;
        let mut reported = (bitrate.current(), 0, config.fps());
        let mut last_report = None;
        loop {
            let sending_rate = switching
                .as_ref()
                .map_or(bitrate.current(), |next| next.rate.min(bitrate.current()));
            // Keep the picture moving during a moderate bitrate cut. The
            // smaller window still bounds queued bytes. Stop feeding an
            // oversized stream immediately on a major capacity drop.
            let paused = sending_rate * 2 < bitrate.current();
            let blocked = tcp
                .as_ref()
                .and_then(|delivery| delivery.blocked_until(sending_rate, Instant::now()));
            let full = blocked.is_some() || (!rtc && window.full(sending_rate));
            let frame = tokio::select! {
                biased;
                event = feedback.recv() => {
                    // Always retire acknowledged bytes and service keyframe
                    // requests. Only estimate capacity while the source moves.
                    let since = video.active_since(Instant::now());
                    let active = switching.is_none() && bitrate.active(since);
                    let target = match event {
                        Some(Feedback::Tap(seq, ok)) => {
                            let status = serde_json::json!({"tap":seq,"ok":ok});
                            let send = output.send(Message::Text(status.to_string().into()));
                            if !matches!(timeout(Duration::from_secs(5), send).await, Ok(Ok(()))) {
                                break;
                            }
                            continue;
                        }
                        Some(Feedback::Pong(id, at)) => {
                            if let Some(elapsed) = probe.finish(id, at) {
                                let rtt = elapsed.as_secs_f64() * 1000.0;
                                let status = serde_json::json!({"rttMs": rtt.round() as u64});
                                let send = output.send(Message::Text(status.to_string().into()));
                                if !matches!(timeout(Duration::from_secs(5), send).await, Ok(Ok(()))) {
                                    break;
                                }
                            }
                            continue;
                        }
                        Some(Feedback::Path(path)) => {
                            tcp = (path == "tcp").then(TcpDelivery::default);
                            udp = (path == "udp" && adaptation != Adaptation::Fixed).then(UdpDelivery::default);
                            video.set_tcp(tcp.is_some());
                            let status = serde_json::json!({"transport":path});
                            if !matches!(timeout(Duration::from_secs(5), output.send(Message::Text(status.to_string().into()))).await, Ok(Ok(()))) { break; }
                            None
                        }
                        Some(Feedback::Received(total, at)) => tcp.as_mut().and_then(|d| d.received(total,at,bitrate.current(),since.filter(|_|active))).and_then(|kbps| bitrate.rtc_limit(kbps,at)),
                        Some(Feedback::Report { rtt, loss }) => {
                            let now = Instant::now();
                            if let Some(udp) = &mut udp { udp.report(loss,rtt,now); }
                            active.then(||bitrate.rtc_report(rtt,loss,now)).flatten()
                        }
                        Some(Feedback::ReceiverLoss(kbps)) => {
                            let now = Instant::now();
                            if let Some(udp) = &mut udp { udp.loss_hint(kbps,now); }
                            active.then(||bitrate.rtc_limit(kbps,now)).flatten()
                        }
                        Some(Feedback::Resync) => { video.resync(); None },
                        Some(Feedback::Delivered(sequence, at)) => {
                            let current = bitrate.current();
                            window.acknowledge(sequence, at, current).and_then(|sample| {
                                if switching.is_none() && window.drained_burst(&sample, current) {
                                    video.drained_burst(at);
                                }
                                active.then(|| bitrate.observe_delivery(sample, at, video.backlogged(at))).flatten()
                            })
                        }
                        None => break,
                    };
                    if let Some(rate) = target
                        && (rate < bitrate.current() || control.lock().await.contact.is_none())
                    {
                        let requested = config.for_bandwidth(rate, scaled);
                        switching = Some(Switch::new(&app, requested));
                    }
                    continue;
                }
                // Do not extend the send timeout on a blocked video window.
                _ = ticks.tick(), if !full => {
                    let now = Instant::now();
                    if let Some(ping) = probe.start(now)
                        && !matches!(timeout(Duration::from_secs(5), output.send(ping)).await, Ok(Ok(()))) {
                        break;
                    }
                    continue;
                }
                result = async {
                    switching.as_mut().unwrap().next(full).await
                }, if switching.is_some() => {
                    let rate = switching.take().unwrap().rate;
                    let mut active = control.lock().await;
                    if let Ok((mut replacement, controller, first)) = result {
                        replacement.set_tcp(!rtc || tcp.is_some());
                        skipped += video.discarded_on_switch();
                        let previous = std::mem::replace(&mut video, replacement);
                        active.switch(previous, controller, first.dimensions());
                        bitrate.switched(rate, Instant::now());
                        first
                    } else {
                        // Some devices have no additional hardware encoder.
                        // Keep the working stream and back off before retrying.
                        bitrate.switched(bitrate.current(), Instant::now());
                        continue;
                    }
                }
                next = video.next_frame(), if !full && !paused => match next {
                    Ok(frame) => {
                        if let Some(size) = frame.dimensions() {
                            control.lock().await.viewport.update(size, false);
                        }
                        frame
                    },
                    Err(_) => break,
                },
                _ = async { tokio::time::sleep_until(blocked.unwrap()).await }, if blocked.is_some() => continue,
                _ = sleep(Duration::from_secs(8)), if full => break,
            };
            let now = Instant::now();
            let stats = (
                bitrate.current(),
                skipped + video.skipped(),
                video.config().fps(),
            );
            let send = async {
                if stats.0 != reported.0
                    || stats.2 != reported.2
                    || (stats.1 != reported.1
                        && last_report
                            .is_none_or(|t| now.duration_since(t) >= Duration::from_secs(1)))
                {
                    let status = serde_json::json!({"bitrate":stats.0,"skipped":stats.1,"encoderFps":stats.2});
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
                    let pace = udp
                        .as_ref()
                        .and_then(|delivery| delivery.pacing(bitrate.current(), now));
                    media
                        .send((frame, bitrate.current(), pace))
                        .await
                        .map_err(|_| axum::Error::new(anyhow::anyhow!("media closed")))?;
                    return Ok::<(), axum::Error>(());
                }
                let key = !config.jpeg() && frame.is_keyframe();
                let mut bytes = 0;
                for packet in frame.packets() {
                    bytes += packet.len();
                    output.feed(Message::Binary(packet)).await?;
                }
                // Direct video and older JPEG clients use cumulative native
                // Pongs. A JPEG client can instead acknowledge each paint,
                // keeping slow compositors from downloading discarded images.
                let sequence = window.push(bytes, now, key);
                if paint_ack {
                    output.flush().await?;
                } else {
                    output
                        .send(Message::Ping(sequence.to_be_bytes().to_vec().into()))
                        .await?;
                }
                Ok::<(), axum::Error>(())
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
                Message::Pong(bytes) if bytes.len() == 4 => {
                    if let Ok(id) = bytes.as_ref().try_into() {
                        let _ =
                            notify.try_send(Feedback::Pong(u32::from_be_bytes(id), Instant::now()));
                    }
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
                Message::Pong(bytes) if !rtc && !paint_ack && bytes.len() == 8 => {
                    if let Ok(id) = bytes.as_ref().try_into() {
                        let _ = notify
                            .try_send(Feedback::Delivered(u64::from_be_bytes(id), Instant::now()));
                    }
                }
                Message::Text(data) if paint_ack && data.starts_with("paint:") => {
                    let Ok(id) = data[6..].parse::<u64>() else {
                        break;
                    };
                    if notify
                        .send(Feedback::Delivered(id, Instant::now()))
                        .await
                        .is_err()
                    {
                        break;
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
        let mut queue = VecDeque::with_capacity(16);
        let mut previous = None;
        while let Some(first) = events.recv().await {
            queue.push_back(first);
            loop {
                while queue.len() < 16
                    && let Ok(event) = events.try_recv()
                {
                    queue.push_back(event);
                }
                let Some(event) = next_input(&mut queue, &mut previous) else {
                    break;
                };
                if event.requires_selection() {
                    let Ok(selection) = app.host.db.settings() else {
                        return;
                    };
                    if selection
                        .selected
                        .as_deref()
                        .is_some_and(|s| s != app.serial)
                    {
                        return;
                    }
                }
                let tap = event.tap_sequence();
                let result = control.lock().await.input(event).await;
                if let Some(seq) = tap {
                    if notify
                        .send(Feedback::Tap(seq, result.is_ok()))
                        .await
                        .is_err()
                    {
                        return;
                    }
                } else if result.is_err() {
                    return;
                }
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

    #[tokio::test]
    async fn standard_encoder_retry_survives_feedback_without_restarting_the_deadline() {
        let (tx, rx) = tokio::sync::oneshot::channel::<()>();
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut switch = Switch {
            rate: 4_000_000,
            opening: Box::pin(async { anyhow::bail!("unsupported encoder settings") }),
            fallback: Some(Box::pin(async {
                rx.await?;
                anyhow::bail!("standard encoder unavailable")
            })),
            ready: None,
            deadline,
        };
        // An ACK wins the select while the fallback is still opening.
        assert!(futures_util::poll!(Box::pin(switch.next(true))).is_pending());
        assert!(switch.fallback.is_none());
        tx.send(()).unwrap();
        let error = switch.next(false).await.err().unwrap();
        assert_eq!(error.to_string(), "standard encoder unavailable");
        assert_eq!(switch.deadline, deadline);
    }

    #[test]
    fn queued_moves_keep_boundaries_reversals_and_release_samples() {
        use TouchAction::*;
        let event = |action, x, elapsed_ms| {
            StreamInput::Touch(Touch {
                action,
                x,
                y: 300,
                width: 500,
                height: 900,
                elapsed_ms,
            })
        };
        let mut batch = VecDeque::from([
            event(Down, 30, 0),
            event(Move, 40, 5),
            event(Move, 50, 10),
            event(Move, 60, 15),
            event(Move, 70, 20),
            event(Move, 65, 25),
            event(Move, 50, 30),
            event(Move, 49, 30),
            event(Move, 48, 30),
            event(Up, 47, 30),
            event(Down, 80, 0),
            event(Cancel, 80, 0),
        ]);
        let mut previous = None;
        let xs: Vec<_> = std::iter::from_fn(|| next_input(&mut batch, &mut previous))
            .map(|e| match e {
                StreamInput::Touch(t) => t.x,
                _ => unreachable!(),
            })
            .collect();
        assert_eq!(xs, [30, 40, 50, 60, 70, 65, 50, 49, 48, 47, 80, 80]);
    }

    #[test]
    fn only_old_straight_motion_is_compacted_across_reads() {
        use TouchAction::*;
        let at = |action, x, elapsed_ms| {
            StreamInput::Touch(Touch {
                action,
                x,
                y: 200,
                width: 500,
                height: 900,
                elapsed_ms,
            })
        };
        let mut queue = VecDeque::from([at(Move, 10, 0)]);
        let mut previous = None;
        next_input(&mut queue, &mut previous).unwrap();
        // More points arrive while waiting for the previous Move.
        queue.extend([
            at(Move, 20, 10),
            at(Move, 30, 30),
            at(Move, 40, 40),
            at(Move, 35, 50),
            at(Move, 25, 60),
            at(Move, 20, 80),
            at(Move, 18, 100),
            at(Move, 16, 130),
            at(Move, 15, 160),
            at(Up, 15, 166),
        ]);
        let mut xs = Vec::new();
        while let Some(StreamInput::Touch(point)) = next_input(&mut queue, &mut previous) {
            xs.push(point.x);
        }
        assert_eq!(xs, [40, 25, 20, 18, 16, 15, 15]);
        assert!(previous.is_none());
        // A real pause makes the final velocity zero. Even then, retain
        // the user's turn, the final position and the release time.
        queue.extend([
            at(Move, 10, 5),
            at(Move, 20, 20),
            at(Move, 40, 40),
            at(Move, 30, 55),
            at(Move, 15, 70),
            at(Up, 15, 160),
        ]);
        let mut points = Vec::new();
        while let Some(StreamInput::Touch(point)) = next_input(&mut queue, &mut previous) {
            points.push((point.x, point.elapsed_ms));
        }
        assert_eq!(points, [(10, 5), (40, 40), (15, 70), (15, 160)]);
    }

    #[test]
    fn probes_ignore_stale_and_duplicate_pongs_and_measure_raw_time() {
        let mut probe = Probe::default();
        let t = Instant::now();
        let Some(Message::Ping(data)) = probe.start(t) else {
            panic!()
        };
        assert_eq!(data.len(), 4);
        let first = probe.id;
        assert!(probe.start(t + Duration::from_secs(1)).is_none());
        let retry = t + Duration::from_secs(4);
        assert!(probe.start(retry).is_some());
        assert_eq!(probe.finish(first, retry), None);
        let delay = Duration::from_millis(183);
        assert_eq!(probe.finish(probe.id, retry + delay), Some(delay));
        assert_eq!(probe.finish(probe.id, retry + delay), None);
    }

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
