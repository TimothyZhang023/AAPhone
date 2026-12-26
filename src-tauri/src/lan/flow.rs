//! Bound the bytes *beyond* the WebSocket writer. A successful send can mean
//! that the kernel accepted a frame long before the browser received it.
use aaphone_core::mirror::MIN_AUTO_BITRATE;
use std::{collections::VecDeque, time::Duration};
use tokio::time::Instant;

const FAST_DELIVERY: Duration = Duration::from_millis(60);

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
        if delay < self.baseline || delay < Duration::from_millis(90) {
            self.baseline = Duration::ZERO;
        }
        if let Some((time, prior)) = self.previous.replace((now, delay))
            && self.baseline.is_zero()
            && delay.min(prior) >= Duration::from_millis(90)
            && delay.abs_diff(prior) <= Duration::from_millis(16)
            && (5..=45).contains(&now.saturating_duration_since(time).as_millis())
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
        for packet in self.packets.drain(..=index) {
            self.bytes -= packet.bytes;
        }
        Some(Sample {
            delay: self.transit.queuing_delay(now, delay),
            full,
            bytes: before - self.bytes,
        })
    }
}

pub(super) struct Sample {
    delay: Duration,
    full: bool,
    bytes: usize,
}

struct Congestion {
    start: Instant,
    delivered: usize,
    count: usize,
    draining: bool,
}

// Count only a continuous run of fresh delivery feedback. A train of
// buffered Pongs, a large I-frame or an idle interval cannot prove recovery.
struct Recovery {
    first: Instant,
    last: Instant,
    samples: u32,
    quick: u32,
    bytes: u64,
}

pub(super) struct AutoRate {
    ceiling: u32,
    current: u32,
    active_since: Option<Instant>,
    pressure: Option<Congestion>,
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
    fn probe(&mut self, now: Instant, quick: bool, bytes: usize) -> Option<u32> {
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
        });
        if run.samples > 0 {
            // Start at the first ACK. Cap each later batch at 100 ms of
            // video so one large sync frame cannot qualify a sparse run.
            if now.saturating_duration_since(run.last) < Duration::from_millis(5) {
                return None;
            }
            run.bytes += (bytes as u64).min(u64::from(self.current) / 80);
        }
        run.last = now;
        run.samples += 1;
        run.quick += u32::from(quick);
        let elapsed = now.saturating_duration_since(run.first);
        if run.samples < 6 || elapsed < Duration::from_millis(500) {
            return None;
        }
        let stable = now.saturating_duration_since(self.last_slow);
        // A failed probe must not start an encoder restart loop on a link
        // that can sustain only the floor. Retry more gently after 4/8/12 s.
        if stable < Duration::from_secs(u64::from(self.failed_probes) * 4) {
            return None;
        }
        // Less than a quarter of the requested bitrate is weak evidence
        // even if every small delta frame was delivered immediately.
        let sparse =
            u128::from(run.bytes) * 32_000 < u128::from(self.current) * elapsed.as_millis();
        let next = if sparse || self.failed_probes > 0 {
            if elapsed < Duration::from_millis(1600) || stable < Duration::from_secs(3) {
                return None;
            }
            self.current + (self.current / 1_000_000) * 500_000
        } else if run.quick * 4 >= run.samples * 3 && stable >= Duration::from_secs(2) {
            self.current * 4
        } else if stable >= Duration::from_millis(2400) && elapsed >= Duration::from_millis(800) {
            self.current * 2
        } else {
            return None;
        };
        Some(next.min(self.ceiling))
    }

    // A full window alone is normal on a high-RTT link. React only to
    // sustained delay or a severe shortfall in delivered throughput.
    pub fn observe(&mut self, sample: Sample, now: Instant) -> Option<u32> {
        if self.floor == self.ceiling
            || now < self.cooldown
            || self
                .active_since
                .is_some_and(|start| now.saturating_duration_since(start) < sample.delay)
        {
            return None;
        }
        const SLOW: Duration = Duration::from_millis(125);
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
            return self.probe(now, sample.delay <= FAST_DELIVERY, sample.bytes);
        } else {
            self.recovery = None;
        }
        None
    }

    fn clear_samples(&mut self) {
        self.pressure = None;
        self.recovery = None;
    }

    pub fn switched(&mut self, rate: u32, now: Instant) {
        let rate = rate.clamp(self.floor, self.ceiling);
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

    const RATE: u32 = 24_000_000;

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
                delay: Duration::from_millis(2),
                full: false,
                bytes: 1900,
            };
            assert_eq!(auto.observe(tiny, t), None);
        }
        let key = Sample {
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
