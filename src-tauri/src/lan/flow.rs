//! Bound the bytes *beyond* the WebSocket writer. A successful send can mean
//! that the kernel accepted a frame long before the browser received it.
use aaphone_core::mirror::MIN_AUTO_BITRATE;
use std::{collections::VecDeque, time::Duration};
use tokio::time::Instant;

const FAST_DELIVERY: Duration = Duration::from_millis(60);
// Start learning propagation before the initial 56 ms byte budget runs
// out. Waiting for a 90 ms RTT starves even an uncongested 70–85 ms path.
const LEARN_TRANSIT: Duration = Duration::from_millis(45);

struct InFlight {
    sequence: u64,
    sent: Instant,
    bytes: usize,
    key: bool,
}

// Close ACKs with stable transit times indicate propagation rather than a
// growing queue. Let the window cover that delay, within a strict upper bound.
// A single slow keyframe or a train of delayed ACKs released at once is not
// evidence for expanding the window.
#[derive(Default)]
struct Transit {
    previous: Option<(Instant, Duration)>,
    baseline: Duration,
}

impl Transit {
    fn queuing_delay(&mut self, now: Instant, delay: Duration) -> Duration {
        if delay < self.baseline || delay < LEARN_TRANSIT {
            self.baseline = Duration::ZERO;
        }
        if let Some((time, prior)) = self.previous.replace((now, delay))
            && self.baseline.is_zero()
            && delay.min(prior) >= LEARN_TRANSIT
            && delay.abs_diff(prior) <= Duration::from_millis(16)
            && (5..=80).contains(&now.saturating_duration_since(time).as_millis())
        {
            self.baseline =
                (delay.min(prior) - Duration::from_millis(20)).min(Duration::from_millis(200));
        }
        delay.saturating_sub(self.baseline)
    }
}

pub(super) struct Window {
    packets: VecDeque<InFlight>,
    bytes: usize,
    sequence: u64,
    jpeg: bool,
    transit: Transit,
}

impl Window {
    pub fn new(jpeg: bool) -> Self {
        Self {
            packets: VecDeque::new(),
            bytes: 0,
            sequence: 0,
            jpeg,
            transit: Transit::default(),
        }
    }

    // One large keyframe is always allowed through an empty window.
    pub fn full(&self, rate: u32) -> bool {
        if self.jpeg {
            return self.packets.len() >= 2;
        }
        // A large HEVC sync sample is often followed by very small
        // predictions. Leave room to drain those without another reset.
        let ms = self.transit.baseline.as_millis() as usize;
        let budget = (rate as usize / 8000 * (ms + 56)).max(48 * 1024);
        let min = if rate <= 5_000_000 { 8 } else { 6 };
        let limit = (ms.div_ceil(16) + 3).clamp(min, 16);
        // Allow a short tail of small predictions behind one I-frame.
        // Without this a narrow path repeatedly discards its first delta
        // and spends all its capacity on fresh keyframes.
        let tail = rate <= 8_000_000
            && self.packets.front().is_some_and(|p| {
                p.key && p.bytes <= 256 * 1024 && self.bytes - p.bytes < 32 * 1024
            });
        self.packets.len() >= limit || (!tail && self.bytes >= budget)
    }

    // Once a large burst has fully drained at close to the target rate,
    // dropping its next delta would force another expensive keyframe.
    pub fn drained_burst(&self, sample: &Sample, rate: u32) -> bool {
        !self.jpeg
            && sample.full
            && self.packets.is_empty()
            && (90..=160).contains(&sample.delay.as_millis())
            && sample.bytes as u64 * 12_000 >= u64::from(rate) * sample.delay.as_millis() as u64
    }

    pub fn push(&mut self, bytes: usize, now: Instant, key: bool) -> u64 {
        self.sequence += 1;
        self.bytes += bytes;
        self.packets.push_back(InFlight {
            sequence: self.sequence,
            sent: now,
            bytes,
            key,
        });
        self.sequence
    }

    pub fn acknowledge(&mut self, sequence: u64, now: Instant, rate: u32) -> Option<Sample> {
        // Browsers may combine pending Pongs. Delivery is ordered over TCP.
        let index = self.packets.iter().position(|p| p.sequence == sequence)?;
        let delay = now.saturating_duration_since(self.packets[index].sent);
        let full = self.full(rate);
        let before = self.bytes;
        let mut fast_key = false;
        for packet in self.packets.drain(..=index) {
            self.bytes -= packet.bytes;
            // A sync frame delivered at twice the encoder rate even with
            // round-trip time included is evidence of spare capacity. Use
            // its own send time when one Pong covers several packets.
            if packet.key {
                let elapsed = now.saturating_duration_since(packet.sent);
                fast_key |=
                    packet.bytes as u128 * 4000 >= u128::from(rate) * elapsed.as_millis().max(1);
            }
        }
        Some(Sample {
            delay: self.transit.queuing_delay(now, delay),
            full,
            bytes: before - self.bytes,
            fast_key,
        })
    }
}

#[derive(Default)]
pub(super) struct TcpDelivery {
    pending: u64,
    last: Option<(Instant, u64)>,
    slow: Option<(Instant, u64)>,
}

impl TcpDelivery {
    const EXPIRY: Duration = Duration::from_millis(500);

    fn budget(rate: u32) -> u64 {
        // About two browser measurement intervals plus room for one burst.
        (u64::from(rate) * 96 / 8000).max(36 * 1024)
    }

    pub fn push(&mut self, bytes: usize) {
        if self.last.is_some() {
            // Leave headroom for differences between Annex B and RTP payload
            // sizes. This is a short-lived queue estimate, never a byte quota.
            self.pending = self.pending.saturating_add((bytes as u64) * 99 / 100);
        }
    }

    // Optional browser statistics must never stall a stream indefinitely.
    pub fn blocked_until(&self, rate: u32, now: Instant) -> Option<Instant> {
        let expiry = self.last?.0 + Self::EXPIRY;
        (now < expiry && self.pending >= Self::budget(rate)).then_some(expiry)
    }

    pub fn received(
        &mut self,
        total: u64,
        at: Instant,
        rate: u32,
        active_since: Option<Instant>,
    ) -> Option<u32> {
        let (last, old) = self.last.replace((at, total))?;
        if old > total || at.saturating_duration_since(last) >= Self::EXPIRY {
            self.pending = 0;
            self.slow = None;
            return None;
        }
        let delivered = total - old;
        let interval = at.saturating_duration_since(last).as_millis() as u64;
        let budget = Self::budget(rate);
        let timely = delivered.saturating_mul(12_000) >= u64::from(rate) * interval.max(1);
        // A full pipe on a high-latency route can have a large but *stable*
        // amount of data in flight. Rebase when that pipe drains at speed.
        if timely || (interval >= 135 && delivered >= budget / 3) {
            self.pending = 0;
            self.slow = None;
            return None;
        }
        self.pending = self.pending.saturating_sub(delivered);
        if self.pending < budget * 2 / 3 || active_since.is_none_or(|start| last < start) {
            self.slow = None;
            return None;
        }
        // Do not mix the last burst from a faster link into the estimate.
        let (start, base) = *self.slow.get_or_insert((at, total));
        let ms = at.saturating_duration_since(start).as_millis() as u64;
        if ms < 75 {
            return None;
        }
        self.slow = None;
        let kbps = (total - base).saturating_mul(8) / ms;
        // A stable propagation delay or a single large keyframe is not
        // evidence of a collapse. Require sustained debt AND low delivery.
        (kbps > 0 && kbps < u64::from(rate) / 1500).then_some(kbps as u32)
    }
}

// Below the encoder floor, a lossy UDP link needs time to finish each
// picture. Pace its packets, leaving the bounded frame queue to discard
// stale pictures before packetization. This never changes the encoder.
#[derive(Default)]
pub(super) struct UdpDelivery {
    sample: Option<(Instant, u32)>,
    healthy: u8,
}

impl UdpDelivery {
    pub fn loss_hint(&mut self, kbps: u32, now: Instant) {
        if (1..MIN_AUTO_BITRATE / 1000).contains(&kbps) {
            self.healthy = 0;
            // The first measurement after switching encoders can straddle
            // an idle interval. Confirm a large drop in delivery speed
            // before increasing the delay between packets.
            let bps = (kbps * 950).max(800_000);
            if self.sample.is_some_and(|(at, prior)| {
                now.duration_since(at) < Duration::from_secs(2) && bps < prior * 3 / 4
            }) {
                return;
            }
            self.sample = Some((now, bps));
        }
    }

    pub fn report(&mut self, loss: f32, rtt: Option<Duration>, now: Instant) {
        if loss < 0.01 && rtt.is_some_and(|d| d <= FAST_DELIVERY) {
            self.healthy = self.healthy.saturating_add(1);
            if self.healthy >= 4
                && self
                    .sample
                    .is_some_and(|(t, _)| now.duration_since(t) >= Duration::from_secs(2))
            {
                self.sample = None;
            }
            return;
        }
        self.healthy = 0;
        // Browser byte counters are more reliable than inferring goodput
        // from loss alone. Use RTCP only in the absence of a recent hint.
        if loss > 0.12
            && self
                .sample
                .is_none_or(|(t, _)| now.duration_since(t) >= Duration::from_secs(3))
        {
            self.loss_hint(
                (MIN_AUTO_BITRATE as f32 * (1.0 - loss.min(0.8)) / 1000.0) as u32,
                now,
            );
        }
    }

    pub fn pacing(&self, target: u32, now: Instant) -> Option<u32> {
        if target != MIN_AUTO_BITRATE {
            return None;
        }
        let (at, bps) = self.sample?;
        // A single burst must not permanently limit a recovered path.
        let seconds = now.saturating_duration_since(at).as_secs();
        if seconds >= 10 {
            return None;
        }
        Some((bps + seconds.saturating_sub(3) as u32 * 600_000).min(target))
    }
}

pub(super) struct Sample {
    delay: Duration,
    full: bool,
    bytes: usize,
    fast_key: bool,
}

struct Congestion {
    start: Instant,
    delivered: usize,
    count: usize,
    draining: bool,
}

// A full TCP window can hide congestion upstream of the socket. Measure
// across distinct ACKs so a single stalled frame cannot trigger a switch.
struct Backlog {
    first: Instant,
    last: Instant,
    samples: u32,
    bytes: u64,
}

// Count only a continuous run of fresh delivery feedback. A train of
// buffered Pongs, a large I-frame or an idle interval cannot prove recovery.
struct Recovery {
    first: Instant,
    last: Instant,
    samples: u32,
    quick: u32,
    bytes: u64,
    fast_keys: u32,
}

pub(super) struct AutoRate {
    ceiling: u32,
    current: u32,
    active_since: Option<Instant>,
    pressure: Option<Congestion>,
    backlog: Option<Backlog>,
    queue_limited: bool,
    last_slow: Instant,
    floor: u32,
    cooldown: Instant,
    recovery: Option<Recovery>,
    last_raise: Option<Instant>,
    failed_probes: u32,
}

impl AutoRate {
    pub fn new(ceiling: u32, automatic: bool, now: Instant) -> Self {
        let floor = if automatic { MIN_AUTO_BITRATE } else { ceiling };
        let ceiling = ceiling.max(floor);
        Self {
            ceiling,
            current: ceiling,
            active_since: None,
            floor,
            pressure: None,
            backlog: None,
            queue_limited: false,
            last_slow: now,
            cooldown: now,
            recovery: None,
            last_raise: None,
            failed_probes: 0,
        }
    }

    pub fn current(&self) -> u32 {
        self.current
    }

    // A pause is neither congestion nor recovery. Forget incomplete evidence
    // across gaps, even if no acknowledgements arrived while the phone was idle.
    pub fn active(&mut self, since: Option<Instant>) -> bool {
        if self.active_since != since {
            self.active_since = since;
            self.clear_samples();
        }
        since.is_some() && self.floor != self.ceiling
    }

    // Time rather than a fixed frame count keeps 15/30/60 FPS comparable.
    // On direct streams use the whole run of delivered bytes, since dividing
    // one frame by its round trip badly underestimates a pipelined VPN link.
    fn probe(&mut self, now: Instant, sample: Sample) -> Option<u32> {
        if self.current >= self.ceiling {
            return None;
        }
        if self
            .recovery
            .as_ref()
            .is_some_and(|r| now.saturating_duration_since(r.last) > Duration::from_millis(750))
        {
            self.recovery = None;
        }
        let run = self.recovery.get_or_insert(Recovery {
            first: now,
            last: now,
            samples: 0,
            quick: 0,
            bytes: 0,
            fast_keys: 0,
        });
        if run.samples > 0 {
            // Start at the first ACK. Cap each later batch at 100 ms of
            // video so one large sync frame cannot qualify a sparse run.
            if now.saturating_duration_since(run.last) < Duration::from_millis(5) {
                return None;
            }
            run.bytes += (sample.bytes as u64).min(u64::from(self.current) / 80);
        }
        run.last = now;
        run.samples += 1;
        run.quick += u32::from(sample.delay <= FAST_DELIVERY);
        run.fast_keys += u32::from(sample.fast_key);
        let elapsed = now.saturating_duration_since(run.first);
        if run.samples < 6 || elapsed < Duration::from_millis(500) {
            return None;
        }
        let stable = now.saturating_duration_since(self.last_slow);
        // A failed probe must not start an encoder restart loop on a link
        // that can sustain only the floor. Retry more gently after 4/8/12 s.
        let headroom = run.fast_keys >= 2 && run.quick * 4 >= run.samples * 3;
        if !headroom && stable < Duration::from_secs(u64::from(self.failed_probes) * 4) {
            return None;
        }
        // Less than a quarter of the requested bitrate is weak evidence
        // even if every small delta frame was delivered immediately.
        let sparse =
            u128::from(run.bytes) * 32_000 < u128::from(self.current) * elapsed.as_millis();
        // The short GOP at the automatic floor can provide several independent
        // throughput samples in a second. Only shorten the first recovery
        // step on a consistently fast path with no failed probes.
        let fast_floor = self.current == MIN_AUTO_BITRATE
            && self.failed_probes == 0
            && !self.queue_limited
            && stable >= Duration::from_secs(1)
            && elapsed >= Duration::from_millis(800)
            && run.fast_keys >= 3
            && run.quick * 8 >= run.samples * 7;
        let next = if self.queue_limited && !headroom {
            // A slight capacity deficit produces quick ACKs at a lower
            // rate too. Probe in smaller steps rather than jumping straight
            // back to the bitrate that just broke the prediction chain.
            if stable < Duration::from_secs(5) || elapsed < Duration::from_millis(1600) {
                return None;
            }
            self.current + (self.current / 2_000_000) * 500_000
        } else if sparse || (self.failed_probes > 0 && !headroom) {
            if elapsed < Duration::from_millis(1600) || stable < Duration::from_secs(3) {
                return None;
            }
            self.current + (self.current / 1_000_000) * 500_000
        } else if fast_floor
            || (run.quick * 4 >= run.samples * 3 && stable >= Duration::from_secs(2))
        {
            self.current * 4
        } else if stable >= Duration::from_millis(2400) && elapsed >= Duration::from_millis(800) {
            self.current * 2
        } else {
            return None;
        };
        Some(next.min(self.ceiling))
    }

    fn queued_rate(&mut self, now: Instant, bytes: usize) -> Option<u32> {
        if self
            .backlog
            .as_ref()
            .is_some_and(|q| now.saturating_duration_since(q.last) > Duration::from_millis(100))
        {
            self.backlog = None;
        }
        let q = self.backlog.get_or_insert(Backlog {
            first: now,
            last: now,
            samples: 0,
            bytes: 0,
        });
        if q.samples > 0 {
            q.bytes += bytes as u64;
            if now.saturating_duration_since(q.last) < Duration::from_millis(5) {
                return None;
            }
        }
        q.last = now;
        q.samples += 1;
        let elapsed = now.saturating_duration_since(q.first);
        // Ignore a short burst behind a sync frame. Clearing recovery on
        // each such burst would prevent an upshift on an otherwise fast path.
        if q.samples < 3 || elapsed < Duration::from_millis(60) {
            return None;
        }
        // A burst actually draining at the target is not a capacity deficit.
        let delivered_bps = u128::from(q.bytes) * 8_000_000_000 / elapsed.as_nanos();
        if delivered_bps >= u128::from(self.current) {
            self.backlog = None;
            return None;
        }
        self.recovery = None;
        self.last_slow = now;
        if self.current <= self.floor {
            return None;
        }
        // The sampled bytes exclude the first ACK. Leave 25% headroom for
        // sync frames, with a smaller cut than a severe network stall.
        let target = ((delivered_bps * 3 / 4) as u32).max(self.current / 2);
        Some((target / 500_000 * 500_000).max(self.floor))
    }

    // A full window alone is normal on a high-RTT link. Also watch for
    // queued frames on the source side when network ACKs still look fast.
    pub fn observe_delivery(&mut self, sample: Sample, now: Instant, queued: bool) -> Option<u32> {
        if self.floor == self.ceiling
            || now < self.cooldown
            || self
                .active_since
                .is_some_and(|start| now.saturating_duration_since(start) < sample.delay)
        {
            return None;
        }
        const SLOW: Duration = Duration::from_millis(125);
        if queued && sample.full && sample.delay < SLOW {
            return self.queued_rate(now, sample.bytes);
        }
        self.backlog = None;
        // A keyframe can temporarily fill the window. Two consecutive
        // timely ACKs end that burst, even if this route never reaches
        // the lower latency required to probe for more bandwidth.
        if let Some(pressure) = &mut self.pressure {
            let drained = sample.delay < SLOW;
            if (drained && pressure.draining)
                || now.duration_since(self.last_slow) > Duration::from_secs(2)
            {
                self.pressure = None;
            } else {
                pressure.draining = drained;
            }
        }
        if sample.delay >= SLOW
            && (sample.full
                || self.pressure.is_some()
                || sample.delay >= Duration::from_millis(250))
        {
            self.last_slow = now;
            self.recovery = None;
            if self.current <= self.floor {
                return None;
            }
            let pressure = self.pressure.get_or_insert(Congestion {
                start: now - sample.delay,
                delivered: 0,
                count: 0,
                draining: false,
            });
            pressure.delivered += sample.bytes;
            pressure.count += 1;
            let elapsed = now.duration_since(pressure.start);
            let severe = sample.full
                && sample.delay >= Duration::from_millis(180)
                && sample.bytes >= 24 * 1024
                && sample.bytes as f64 * 8.0 / sample.delay.as_secs_f64()
                    < self.current as f64 / 4.0;
            if !severe && (pressure.count < 2 || elapsed < Duration::from_millis(300)) {
                return None;
            }
            // A large sync frame can take most of the first 300 ms to
            // serialize. If bytes are arriving at the requested rate, give
            // that burst a little longer to drain. Never delay a severe cut.
            let delivered_bps = pressure.delivered as f64 * 8.0 / elapsed.as_secs_f64();
            if !severe
                && elapsed < Duration::from_millis(500)
                && delivered_bps >= self.current as f64
            {
                return None;
            }
            // Leave room for the next keyframe.
            let estimate = (delivered_bps * 0.75) as u32;
            let target = (estimate.min(self.current * 2 / 3) / 500_000 * 500_000).max(self.floor);
            if target < self.current {
                return Some(target);
            }
        } else if sample.delay < Duration::from_millis(95) {
            return self.probe(now, sample);
        } else {
            self.recovery = None;
        }
        None
    }

    fn clear_samples(&mut self) {
        self.pressure = None;
        self.backlog = None;
        self.recovery = None;
    }

    pub fn rtc_limit(&mut self, kbps: u32, now: Instant) -> Option<u32> {
        if self.floor == self.ceiling || now < self.cooldown || !(1..=100_000).contains(&kbps) {
            return None;
        }
        let next = ((kbps * 500) / 500_000 * 500_000).max(self.floor);
        if next < self.current {
            self.last_slow = now;
            self.recovery = None;
            Some(next)
        } else {
            None
        }
    }
    pub fn rtc_report(&mut self, rtt: Option<Duration>, loss: f32, now: Instant) -> Option<u32> {
        if self.floor == self.ceiling || now < self.cooldown {
            return None;
        }
        if loss > 0.06 {
            return self.rtc_limit(
                (self.current as f32 * (1.0 - loss.min(0.9)) / 1000.0) as u32,
                now,
            );
        }
        if loss >= 0.01 || rtt.is_none_or(|d| d >= Duration::from_millis(110)) {
            self.recovery = None;
            return None;
        }
        // RTCP reports do not contain the ACK goodput used by direct mode.
        // Recover gradually only after sustained healthy media reports.
        let run = self.recovery.get_or_insert(Recovery {
            first: now,
            last: now,
            samples: 0,
            quick: 0,
            bytes: 0,
            fast_keys: 0,
        });
        if now.saturating_duration_since(run.last) > Duration::from_secs(1) {
            run.first = now;
            run.samples = 0;
        }
        run.last = now;
        run.samples += 1;
        if run.samples >= 6
            && now.saturating_duration_since(run.first) >= Duration::from_secs(2)
            && self.current < self.ceiling
        {
            self.recovery = None;
            return Some((self.current + 500_000).min(self.ceiling));
        }
        None
    }
    pub fn switched(&mut self, rate: u32, now: Instant) {
        let rate = rate.clamp(self.floor, self.ceiling);
        self.queue_limited = rate < self.current && self.backlog.is_some();
        let raised = self.last_raise.take();
        if rate > self.current {
            if raised.is_some() {
                self.failed_probes = 0;
            }
            self.last_raise = Some(now);
        } else if rate == self.current
            || raised.is_some_and(|t| now.duration_since(t) < Duration::from_secs(6))
        {
            self.failed_probes = (self.failed_probes + 1).min(3);
        } else if raised.is_some() {
            self.failed_probes = 0;
        }
        // An unchanged rate means the replacement encoder could not start.
        // Leave extra time for the device to free resources before another cut.
        self.cooldown = now
            + if rate == self.current {
                Duration::from_secs(3)
            } else {
                Duration::from_millis(1500)
            };
        self.current = rate;
        self.clear_samples();
        self.last_slow = now;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    impl AutoRate {
        fn observe(&mut self, sample: Sample, now: Instant) -> Option<u32> {
            self.observe_delivery(sample, now, false)
        }
    }

    const RATE: u32 = 24_000_000;

    #[test]
    fn a_combined_pong_uses_the_keyframes_own_delivery_time() {
        let mut window = Window::new(false);
        let t = Instant::now();
        for (ms, fast) in [(50, true), (100, false)] {
            window.push(120_000, t, true);
            let at = t + Duration::from_millis(ms);
            let seq = window.push(90_000, at, false);
            assert_eq!(
                window.acknowledge(seq, at, 8_000_000).unwrap().fast_key,
                fast
            );
        }
    }

    #[test]
    fn queue_pressure_limits_retries_until_two_fast_keyframes_confirm_headroom() {
        for fast in [0, 1, 2] {
            let t = Instant::now();
            let mut rate = AutoRate::new(RATE, true, t);
            for i in 0..=3 {
                let ack = Sample {
                    bytes: 40_000,
                    ..sample(50)
                };
                let at = t + Duration::from_millis(20 * i);
                if let Some(target) = rate.observe_delivery(ack, at, true) {
                    rate.switched(target, at);
                }
            }
            assert_eq!(rate.current(), 12_000_000);
            let mut raised = None;
            for i in 0..=35 {
                let ack = Sample {
                    fast_key: i % 10 == 0 && i / 10 < fast,
                    ..sample(35)
                };
                if let Some(target) = rate.observe(ack, t + Duration::from_millis(1600 + 100 * i)) {
                    raised = Some((i, target));
                    break;
                }
            }
            assert_eq!(
                raised,
                Some(if fast == 2 {
                    (10, RATE)
                } else {
                    (35, 15_000_000)
                })
            );
        }
    }

    #[test]
    fn fast_acks_with_a_sustained_source_queue_still_reduce_the_target() {
        let t = Instant::now();
        let mut rate = AutoRate::new(RATE, true, t);
        let ack = || Sample {
            bytes: 45_000,
            ..sample(45)
        };
        // ACKs at 18 Mbps. The TCP send window is full and the reader
        // now has at least 40 ms of unsent video, despite low transit delay.
        for ms in [300, 320, 340] {
            assert_eq!(
                rate.observe_delivery(ack(), t + Duration::from_millis(ms), true),
                None
            );
        }
        let at = t + Duration::from_millis(360);
        assert_eq!(rate.observe_delivery(ack(), at, true), Some(13_500_000));
        rate.switched(13_500_000, at);
        assert!(rate.backlog.is_none());
        for i in 0..60 {
            assert_eq!(
                rate.observe_delivery(ack(), at + Duration::from_millis(20 * i), true),
                None
            );
        }
        rate.switched(MIN_AUTO_BITRATE, at);
        for i in 0..250 {
            assert_eq!(
                rate.observe_delivery(ack(), at + Duration::from_millis(20 * i), true),
                None
            );
        }
    }

    #[test]
    fn short_bursts_coalesced_acks_idle_and_manual_rate_do_not_count_as_backlog() {
        let t = Instant::now();
        for auto in [true, false] {
            let mut rate = AutoRate::new(RATE, auto, t);
            for i in 0..10 {
                let start = t + Duration::from_millis(i * 250);
                rate.active(Some(start));
                for ms in [100, 100, 100, 120, 140, 150, 160, 180] {
                    let ack = Sample {
                        full: ms != 150,
                        ..sample(30)
                    };
                    assert_eq!(
                        rate.observe_delivery(ack, start + Duration::from_millis(ms), true),
                        None
                    );
                }
                assert!(!rate.active(None));
                assert!(rate.backlog.is_none());
            }
            for i in 0..30 {
                let at = t + Duration::from_secs(5) + Duration::from_millis(i * 20);
                assert_eq!(
                    rate.observe_delivery(sample(30), at, !auto || i % 3 != 0),
                    None
                );
            }
        }
    }

    #[test]
    fn delivery_at_the_target_drains_the_queue_without_a_cut() {
        let start = Instant::now();
        let mut rate = AutoRate::new(RATE, true, start);
        assert!(rate.active(Some(start)));
        for i in 10..80 {
            let at = start + Duration::from_millis(i * 20);
            let ack = Sample {
                bytes: 60_000,
                ..sample(52)
            };
            assert_eq!(rate.observe_delivery(ack, at, true), None);
        }
        assert_eq!(rate.current(), RATE);
    }

    #[test]
    fn idle_breaks_partial_congestion_and_recovery_samples() {
        let start = Instant::now();
        let mut rate = AutoRate::new(RATE, true, start);
        assert!(rate.active(Some(start)));
        assert_eq!(
            rate.observe(sample(175), start + Duration::from_millis(180)),
            None
        );
        let next = start + Duration::from_millis(900);
        // A new run of frames, with no feedback during the pause.
        assert!(rate.active(Some(next)));
        assert_eq!(
            rate.observe(sample(175), next + Duration::from_millis(180)),
            None
        );
        assert!(!rate.active(None));
        assert_eq!(rate.current(), RATE);
        assert!(rate.pressure.is_none());
        rate.switched(4_000_000, next);
        let later = next + Duration::from_secs(6);
        assert!(rate.active(Some(later)));
        for _ in 0..59 {
            assert_eq!(
                rate.observe(sample(14), later + Duration::from_millis(20)),
                None
            );
        }
        assert!(!rate.active(None));
        assert!(rate.active(Some(later + Duration::from_secs(9))));
        assert_eq!(
            rate.observe(sample(14), later + Duration::from_millis(9020)),
            None
        );
        assert_eq!(rate.current(), 4_000_000);
    }

    #[test]
    fn healthy_delivery_reaches_the_ceiling_quickly_at_every_frame_rate() {
        let start = Instant::now();
        // Frames smaller than 16 KiB previously limited the probe on a VPN.
        for (interval_ms, delay_ms, limit_ms) in [(17, 37, 4200), (33, 55, 4200), (67, 70, 7500)] {
            let mut rate = AutoRate::new(RATE, true, start);
            rate.switched(MIN_AUTO_BITRATE, start);
            assert!(rate.active(Some(start)));
            let mut steps = Vec::new();
            for i in 1..=limit_ms / interval_ms {
                let at = start + Duration::from_millis(i * interval_ms);
                let delay = Duration::from_millis(delay_ms);
                let bytes = rate.current() as usize * interval_ms as usize / 8_000;
                let target = rate.observe(
                    Sample {
                        fast_key: false,
                        bytes,
                        delay,
                        full: false,
                    },
                    at,
                );
                if let Some(target) = target {
                    steps.push(target);
                    rate.switched(target, at);
                }
            }
            if delay_ms <= 60 {
                assert_eq!(steps, [16_000_000, RATE]);
            } else {
                assert_eq!(steps, [8_000_000, 16_000_000, RATE]);
            }
        }
    }

    #[test]
    fn a_sustained_fast_path_can_leave_the_floor_early_but_not_after_a_failed_probe() {
        let start = Instant::now();
        for (keys, failed, expected) in [(2, false, 2000), (3, true, 2000), (3, false, 1000)] {
            let mut rate = AutoRate::new(RATE, true, start);
            rate.switched(MIN_AUTO_BITRATE, start);
            rate.active(Some(start));
            rate.failed_probes = u32::from(failed);
            let recovered = start + Duration::from_secs(6);
            assert_eq!(rate.observe(sample(300), recovered), None);
            let mut first = None;
            for i in 1..=20 {
                let ack = Sample {
                    fast_key: i % 3 == 0 && i / 3 <= keys,
                    full: false,
                    bytes: 50_000,
                    ..sample(35)
                };
                if let Some(rate) = rate.observe(ack, recovered + Duration::from_millis(i * 100)) {
                    first = Some((i * 100, rate));
                    break;
                }
            }
            assert_eq!(first, Some((expected, 16_000_000)));
        }
    }

    #[test]
    fn stalled_acks_cannot_trigger_a_probe() {
        let start = Instant::now();
        let mut rate = AutoRate::new(RATE, true, start);
        rate.switched(MIN_AUTO_BITRATE, start);
        let now = start + Duration::from_secs(20);
        for i in 0..4 {
            for _ in 0..100 {
                assert_eq!(rate.observe(sample(15), now + Duration::from_secs(i)), None);
            }
        }
        assert_eq!(rate.current(), MIN_AUTO_BITRATE);
    }

    #[test]
    fn failed_upshifts_retry_gently_with_bounded_backoff() {
        let start = Instant::now();
        let mut auto = AutoRate::new(RATE, true, start);
        auto.switched(MIN_AUTO_BITRATE, start);
        let mut t = start + Duration::from_secs(4);
        let mut probe = 16_000_000;
        for hold in [4, 8, 12, 12] {
            auto.switched(probe, t);
            t += Duration::from_secs(2);
            let cut = auto
                .observe(
                    Sample {
                        fast_key: false,
                        full: true,
                        delay: Duration::from_millis(600),
                        bytes: 32 * 1024,
                    },
                    t,
                )
                .unwrap();
            assert_eq!(cut, MIN_AUTO_BITRATE);
            auto.switched(cut, t);
            for i in 1..hold * 10 {
                assert_eq!(
                    auto.observe(sample(20), t + Duration::from_millis(i * 100)),
                    None
                );
            }
            t += Duration::from_secs(hold);
            probe = auto.observe(sample(20), t).unwrap();
            assert_eq!(probe, 6_000_000);
        }
    }

    #[test]
    fn sparse_video_only_probes_in_small_steps() {
        let start = Instant::now();
        let mut rate = AutoRate::new(RATE, true, start);
        rate.switched(MIN_AUTO_BITRATE, start);
        let tiny = || Sample {
            fast_key: false,
            bytes: 900,
            delay: Duration::from_millis(12),
            full: false,
        };
        for i in 0..62 {
            // One large I-frame in a run of tiny updates is not headroom.
            let frame = if i == 34 { sample(12) } else { tiny() };
            assert_eq!(
                rate.observe(frame, start + Duration::from_millis(i * 50)),
                None
            );
        }
        assert_eq!(
            rate.observe(tiny(), start + Duration::from_millis(3100)),
            Some(6_000_000)
        );
    }

    #[test]
    fn keyframe_tail_is_bounded_and_fully_accounted_for() {
        let now = Instant::now();
        let mut w = Window::new(false);
        let rate = 2_000_000;
        w.push(80_000, now, true);
        assert!(!w.full(rate));
        w.push(30_000, now, false);
        assert!(!w.full(rate));
        let seq = w.push(3500, now, false);
        assert!(w.full(rate));
        assert_eq!(w.acknowledge(seq, now, rate).unwrap().bytes, 113_500);
        assert_eq!(w.bytes, 0);
        w.push(300_000, now, true);
        assert!(w.full(rate));
    }

    #[test]
    fn only_a_short_fast_burst_that_empties_the_window_can_catch_up() {
        let now = Instant::now();
        let mut window = Window::new(false);
        for (bytes, ms, catch_up) in [
            (340_000, 130, true),
            (340_000, 210, false),
            (171_000, 130, false),
            (340_000, 50, false),
        ] {
            let seq = window.push(bytes, now, false);
            let ack = window
                .acknowledge(seq, now + Duration::from_millis(ms), RATE)
                .unwrap();
            assert_eq!(window.drained_burst(&ack, RATE), catch_up);
        }
        let seq = window.push(120_000, now, false);
        window.push(300_000, now, false);
        let ack = window
            .acknowledge(seq, now + Duration::from_millis(120), RATE)
            .unwrap();
        assert!(!window.drained_burst(&ack, 8_000_000));
    }

    #[test]
    fn network_credit_is_cumulative_bounded_and_independent() {
        let now = Instant::now();
        let mut slow = Window::new(false);
        let mut fast = Window::new(false);
        for i in 1..=6 {
            assert!(!slow.full(RATE));
            assert_eq!(slow.push(2000, now, false), i);
            let id = fast.push(2000, now, false);
            fast.acknowledge(id, now, RATE).unwrap();
        }
        assert!(slow.full(RATE));
        assert!(!fast.full(RATE));
        assert!(slow.acknowledge(99, now, RATE).is_none());
        assert!(slow.full(RATE));
        let sample = slow
            .acknowledge(4, now + Duration::from_millis(160), RATE)
            .unwrap();
        assert!(sample.full);
        assert_eq!(sample.bytes, 8000);
        assert_eq!(sample.delay.as_millis(), 160);
        assert_eq!(slow.bytes, 4000);
        assert!(slow.acknowledge(4, now, RATE).is_none());
        assert!(!slow.full(RATE));
        let id = slow.push(1_000_000, now, false);
        assert!(slow.full(RATE));
        slow.acknowledge(id, now, RATE).unwrap();
        assert_eq!(slow.bytes, 0);
        let mut jpeg = Window::new(true);
        jpeg.push(50_000, now, false);
        assert!(!jpeg.full(RATE));
        jpeg.push(50_000, now, false);
        assert!(jpeg.full(RATE));
    }

    fn sample(ms: u64) -> Sample {
        Sample {
            fast_key: false,
            full: true,
            delay: Duration::from_millis(ms),
            bytes: 200_000,
        }
    }

    #[test]
    fn separate_bursts_do_not_compound_and_severe_pressure_backs_off_immediately() {
        let start = Instant::now();
        let mut auto = AutoRate::new(RATE, true, start);
        for i in 0..4 {
            let t = start + Duration::from_secs(i);
            assert_eq!(auto.observe(sample(135), t), None);
            for j in 1..=8 {
                assert_eq!(
                    auto.observe(sample(45), t + Duration::from_millis(j * 16)),
                    None
                );
            }
        }
        let slow = Sample {
            fast_key: false,
            delay: Duration::from_millis(240),
            full: true,
            bytes: 80_000,
        };
        let t = start + Duration::from_secs(5);
        assert_eq!(auto.observe(slow, t), Some(4_000_000));
        auto.switched(4_000_000, t);
        let good = t + Duration::from_secs(6);
        for _ in 0..59 {
            assert_eq!(auto.observe(sample(10), good), None);
        }
        // A single batch, no matter how large, counts only once.
        for i in 1..5 {
            assert_eq!(
                auto.observe(sample(10), good + Duration::from_millis(100 * i)),
                None
            );
        }
        assert_eq!(
            auto.observe(sample(10), good + Duration::from_millis(500)),
            Some(16_000_000)
        );
    }

    #[test]
    fn one_burst_at_target_throughput_gets_time_to_drain_but_cannot_stall_forever() {
        let start = Instant::now();
        let mut rate = AutoRate::new(RATE, true, start);
        rate.switched(6_000_000, start);
        let t = start + Duration::from_secs(5);
        let ack = |bytes| Sample {
            bytes,
            ..sample(225)
        };
        assert_eq!(rate.observe(ack(234_000), t), None);
        assert_eq!(
            rate.observe(ack(48_000), t + Duration::from_millis(95)),
            None
        );
        assert_eq!(
            rate.observe(ack(99_000), t + Duration::from_millis(210)),
            None
        );
        assert_eq!(
            rate.observe(ack(75_000), t + Duration::from_millis(280)),
            Some(4_000_000)
        );
    }

    #[test]
    fn drained_keyframe_does_not_trigger_another_cut_on_a_vpn() {
        let start = Instant::now();
        let mut rate = AutoRate::new(RATE, true, start);
        rate.switched(6_000_000, start);
        let t = start + Duration::from_secs(4);
        // Milliseconds since the first ACK, transit time, bytes and window
        // pressure from a 4.8 Mbps replay with an isolated large frame.
        for (ms, delay, bytes, full) in [
            (0, 205, 70380, true),
            (32, 175, 14724, true),
            (56, 199, 8848, true),
            (56, 182, 4787, false),
            (78, 23, 5017, true),
            (104, 104, 9247, false),
            (104, 104, 6081, false),
            (126, 126, 4819, false),
        ] {
            let ack = Sample {
                fast_key: false,
                delay: Duration::from_millis(delay),
                bytes,
                full,
            };
            assert_eq!(rate.observe(ack, t + Duration::from_millis(ms)), None);
        }
        assert!(rate.pressure.is_none());
        // A sustained shortfall still triggers the next reduction.
        let slow = || Sample {
            bytes: 6500,
            ..sample(225)
        };
        assert_eq!(rate.observe(slow(), t + Duration::from_millis(180)), None);
        assert_eq!(
            rate.observe(slow(), t + Duration::from_millis(290)),
            Some(4_000_000)
        );
    }

    #[test]
    fn sustained_mobile_rtt_keeps_up_with_the_encoder_without_a_resync() {
        // Simulate delivery in wire order. Four average 24 Mbps frames fill
        // the initial byte window in 67 ms. Without learning this path the
        // sender falls another 18 ms behind every four frames at 85 ms RTT.
        let start = Instant::now();
        for (fps, transit_ms) in [(60, 68), (60, 75), (60, 85), (30, 80), (15, 73)] {
            let mut window = Window::new(false);
            let mut acks = VecDeque::new();
            let mut now = start;
            let mut max_wait = Duration::ZERO;
            for i in 0..(fps * 6) {
                let captured = start + Duration::from_micros(i * 1_000_000 / fps);
                now = now.max(captured);
                while let Some(&(at, id)) = acks.front() {
                    if at > now && !window.full(RATE) {
                        break;
                    }
                    now = now.max(at);
                    window.acknowledge(id, at, RATE).unwrap();
                    acks.pop_front();
                }
                assert!(!window.full(RATE));
                let bytes = RATE as usize / 8 / fps as usize;
                let id = window.push(bytes, now, false);
                acks.push_back((now + Duration::from_millis(transit_ms), id));
                max_wait = max_wait.max(now - captured);
                if i >= fps {
                    assert_eq!(now, captured, "{fps} FPS at {transit_ms} ms");
                }
            }
            assert!(max_wait < Duration::from_millis(40));
        }
    }

    #[test]
    fn isolated_or_bunched_acks_cannot_inflate_the_mobile_window() {
        let start = Instant::now();
        let mut transit = Transit::default();
        for (at, ms) in [(0, 80), (1, 80), (160, 80), (180, 110), (200, 35)] {
            let delay = Duration::from_millis(ms);
            assert_eq!(
                transit.queuing_delay(start + Duration::from_millis(at), delay),
                delay
            );
        }
        for (at, ms) in [(220, 75), (236, 72), (252, 84)] {
            transit.queuing_delay(start + Duration::from_millis(at), Duration::from_millis(ms));
        }
        assert_eq!(transit.baseline, Duration::from_millis(52));
        let delayed = transit.queuing_delay(
            start + Duration::from_millis(395),
            Duration::from_millis(220),
        );
        assert!(delayed >= Duration::from_millis(125));
        transit.queuing_delay(start + Duration::from_millis(412), Duration::from_millis(8));
        assert!(transit.baseline.is_zero());
    }

    #[test]
    fn propagation_is_not_queueing_and_fast_small_frames_do_not_prove_bandwidth() {
        let start = Instant::now();
        let mut auto = AutoRate::new(RATE, true, start);
        let mut window = Window::new(false);
        for i in 0..60 {
            let t = start + Duration::from_millis(i * 16);
            let id = window.push(50_000, t, false);
            let at = t + Duration::from_millis(135);
            let sample = window.acknowledge(id, at, RATE).unwrap();
            assert_eq!(auto.observe(sample, at), None);
        }
        for _ in 0..9 {
            assert!(!window.full(RATE));
            window.push(50_000, start + Duration::from_secs(2), false);
        }
        assert!(window.transit.baseline > Duration::from_millis(100));
        window.acknowledge(69, start + Duration::from_millis(2008), RATE);
        assert!(window.transit.baseline.is_zero());

        auto.switched(4_000_000, start);
        let t = start + Duration::from_secs(6);
        for _ in 0..120 {
            let tiny = Sample {
                fast_key: false,
                delay: Duration::from_millis(2),
                full: false,
                bytes: 1900,
            };
            assert_eq!(auto.observe(tiny, t), None);
        }
        let key = Sample {
            fast_key: false,
            delay: Duration::from_millis(45),
            full: false,
            bytes: 20_000,
        };
        assert_eq!(auto.observe(key, t), None);
        for _ in 0..2 {
            assert_eq!(auto.observe(sample(10), t), None);
        }
        assert_eq!(auto.observe(sample(10), t), None);
        for i in 1..10 {
            assert_eq!(
                auto.observe(sample(10), t + Duration::from_millis(i * 50)),
                None
            );
        }
        assert_eq!(
            auto.observe(sample(10), t + Duration::from_millis(500)),
            Some(16_000_000)
        );
    }

    #[test]
    fn congestion_at_four_never_requests_another_cut_or_a_redundant_restart() {
        let start = Instant::now();
        let stalled = || Sample {
            fast_key: false,
            full: true,
            delay: Duration::from_millis(600),
            bytes: 32 * 1024,
        };
        for ceiling in [4_500_000, 6_000_000, RATE] {
            let mut auto = AutoRate::new(ceiling, true, start);
            let t = start + Duration::from_secs(1);
            assert_eq!(auto.observe(stalled(), t), Some(4_000_000));
            auto.switched(4_000_000, t);
            for n in 1..=10 {
                let now = t + Duration::from_secs(n * 4);
                assert_eq!(auto.observe(stalled(), now), None);
                assert_eq!(auto.current(), 4_000_000);
            }
        }
        // Credit stays bounded when the rate cannot fall any farther.
        let mut window = Window::new(false);
        for _ in 0..8 {
            assert!(!window.full(4_000_000));
            window.push(2500, start, false);
        }
        assert!(window.full(4_000_000));
    }

    #[test]
    fn fixed_targets_and_the_lowest_automatic_preset_keep_their_rate() {
        let start = Instant::now();
        for (target, automatic) in [(4_000_000, true), (2_000_000, false), (8_000_000, false)] {
            let mut rate = AutoRate::new(target, automatic, start);
            assert!(!rate.active(Some(start)));
            assert_eq!(rate.observe(sample(600), start), None);
            assert_eq!(rate.current(), target);
        }
    }

    #[test]
    fn adaptation_requires_sustained_pressure_and_recovers_in_steps() {
        let start = Instant::now();
        let mut auto = AutoRate::new(RATE, true, start);
        let mut manual = AutoRate::new(RATE, false, start);
        for ms in [0, 20, 40, 50] {
            assert_eq!(
                auto.observe(sample(240), start + Duration::from_millis(ms)),
                None
            );
        }
        for i in 0..100 {
            assert_eq!(
                manual.observe(sample(220), start + Duration::from_secs(i)),
                None
            );
        }
        let bad = start + Duration::from_secs(4);
        assert_eq!(auto.observe(sample(240), bad), None);
        let t = bad + Duration::from_millis(500);
        let reduced = auto.observe(sample(240), t).unwrap();
        assert_eq!(reduced, 4_000_000);
        auto.switched(reduced, t);
        assert_eq!(
            auto.observe(sample(220), t + Duration::from_millis(800)),
            None
        );
        // An idle phone cannot prove that bandwidth has returned.
        let good = t + Duration::from_secs(14);
        for i in 0..16 {
            assert_eq!(
                auto.observe(sample(70), good + Duration::from_millis(i * 50)),
                None
            );
        }
        assert_eq!(
            auto.observe(sample(70), good + Duration::from_millis(800)),
            Some(8_000_000)
        );
        assert_eq!(manual.current(), RATE);
    }
}
