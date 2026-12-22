//! Bound the bytes *beyond* the WebSocket writer. A successful send can mean
//! that the kernel accepted a frame long before the browser received it.
use std::{collections::VecDeque, time::Duration};
use tokio::time::Instant;

struct InFlight {
    sequence: u64,
    sent: Instant,
    bytes: usize,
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
        let budget = (rate as usize / 8000 * (ms + 67)).max(192 * 1024);
        let min = match rate {
            ..=500_000 => 12,
            500_001..=5_000_000 => 8,
            _ => 6,
        };
        let limit = (ms.div_ceil(16) + 3).clamp(min, 16);
        self.packets.len() >= limit || self.bytes >= budget
    }

    pub fn push(&mut self, bytes: usize, now: Instant) -> u64 {
        self.sequence += 1;
        self.bytes += bytes;
        self.packets.push_back(InFlight {
            sequence: self.sequence,
            sent: now,
            bytes,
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
}

pub(super) struct AutoRate {
    ceiling: u32,
    current: u32,
    pressure: Option<Congestion>,
    last_slow: Instant,
    floor: u32,
    cooldown: Instant,
    good_frames: u32,
    fast_frames: u32,
    burst_limit: Option<u32>,
}

impl AutoRate {
    pub fn new(ceiling: u32, floor: u32, now: Instant) -> Self {
        Self {
            ceiling,
            current: ceiling,
            floor,
            pressure: None,
            last_slow: now,
            cooldown: now,
            good_frames: 0,
            fast_frames: 0,
            burst_limit: None,
        }
    }

    pub fn current(&self) -> u32 {
        self.current
    }

    // A full window alone is normal on a high-RTT link. React only to
    // sustained delay or a severe shortfall in delivered throughput.
    pub fn observe(&mut self, sample: Sample, now: Instant) -> Option<u32> {
        if self.floor == self.ceiling || now < self.cooldown {
            return None;
        }
        // Tiny delta frames can arrive quickly even over a narrow link.
        // Use a larger delivery to establish headroom before probing up.
        if self.current < self.ceiling && sample.bytes >= 16 * 1024 {
            let bps = (sample.bytes as f64 * 4.8 / sample.delay.as_secs_f64().max(0.001)) as u32;
            self.burst_limit = Some(self.burst_limit.unwrap_or(0).max(bps / 500_000 * 500_000));
        }
        if now.duration_since(self.last_slow) > Duration::from_secs(2) {
            self.pressure = None;
        }
        if sample.delay >= Duration::from_millis(125)
            && (sample.full
                || self.pressure.is_some()
                || sample.delay >= Duration::from_millis(250))
        {
            self.last_slow = now;
            self.good_frames = 0;
            self.fast_frames = 0;
            self.burst_limit = None;
            if self.current <= self.floor {
                return None;
            }
            let pressure = self.pressure.get_or_insert(Congestion {
                start: now - sample.delay,
                delivered: 0,
                count: 0,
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
            // Estimate on bytes actually acknowledged. Count the first
            // frame's transit time and leave room for keyframe bursts.
            let estimate = (pressure.delivered as f64 * 6.0 / elapsed.as_secs_f64()) as u32;
            let target = (estimate.min(self.current * 2 / 3) / 500_000 * 500_000).max(self.floor);
            if target < self.current {
                return Some(target);
            }
        } else if sample.delay < Duration::from_millis(95) {
            self.good_frames = self.good_frames.saturating_add(1);
            // Separate slow keyframe bursts by healthy acknowledgements.
            // Recent delivery matters more than the length of the outage.
            if self.good_frames >= 8 {
                self.pressure = None;
            }
            self.fast_frames = if sample.delay <= Duration::from_millis(25) {
                (self.fast_frames + 1).min(60)
            } else {
                self.fast_frames.saturating_sub(3)
            };
            let stable = now.duration_since(self.last_slow);
            let fast = self.fast_frames == 60 && stable >= Duration::from_secs(5);
            let steady = self.good_frames >= 90 && stable >= Duration::from_secs(12);
            if self.current < self.ceiling && (fast || steady) {
                let probe = self.current * if fast { 4 } else { 2 };
                // On a static or very compressible screen we may have no
                // sizeable sample. Allow a small probe after a longer wait.
                let cap = if stable >= Duration::from_secs(30) {
                    self.current * 2
                } else {
                    self.burst_limit
                        .unwrap_or(if steady { self.current * 2 } else { 0 })
                };
                let next = self.ceiling.min(probe).min(cap);
                if next > self.current {
                    return Some(next);
                }
            }
        }
        None
    }

    pub fn switched(&mut self, rate: u32, now: Instant) {
        self.current = rate;
        self.burst_limit = None;
        self.pressure = None;
        self.good_frames = 0;
        self.fast_frames = 0;
        self.last_slow = now;
        self.cooldown = now + Duration::from_secs(3);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const RATE: u32 = 24_000_000;

    #[test]
    fn network_credit_is_cumulative_bounded_and_independent() {
        let now = Instant::now();
        let mut slow = Window::new(false);
        let mut fast = Window::new(false);
        for i in 1..=6 {
            assert!(!slow.full(RATE));
            assert_eq!(slow.push(2000, now), i);
            let id = fast.push(2000, now);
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
        let id = slow.push(1_000_000, now);
        assert!(slow.full(RATE));
        slow.acknowledge(id, now, RATE).unwrap();
        assert_eq!(slow.bytes, 0);
        let mut jpeg = Window::new(true);
        jpeg.push(50_000, now);
        assert!(!jpeg.full(RATE));
        jpeg.push(50_000, now);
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
        let mut auto = AutoRate::new(RATE, 1_000_000, start);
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
        assert_eq!(auto.observe(slow, t), Some(2_000_000));
        auto.switched(2_000_000, t);
        let good = t + Duration::from_secs(6);
        for _ in 0..59 {
            assert_eq!(auto.observe(sample(10), good), None);
        }
        assert_eq!(auto.observe(sample(10), good), Some(8_000_000));
    }

    #[test]
    fn propagation_is_not_queueing_and_fast_small_frames_do_not_prove_bandwidth() {
        let start = Instant::now();
        let mut auto = AutoRate::new(RATE, 1_000_000, start);
        let mut window = Window::new(false);
        for i in 0..60 {
            let t = start + Duration::from_millis(i * 16);
            let id = window.push(50_000, t);
            let at = t + Duration::from_millis(135);
            let sample = window.acknowledge(id, at, RATE).unwrap();
            assert_eq!(auto.observe(sample, at), None);
        }
        for _ in 0..9 {
            assert!(!window.full(RATE));
            window.push(50_000, start + Duration::from_secs(2));
        }
        assert!(window.transit.baseline > Duration::from_millis(100));
        window.acknowledge(69, start + Duration::from_millis(2008), RATE);
        assert!(window.transit.baseline.is_zero());

        auto.switched(1_000_000, start);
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
        assert_eq!(auto.observe(sample(10), t), Some(4_000_000));
    }

    #[test]
    fn only_explicit_size_adaptation_may_use_the_lowest_rate() {
        let start = Instant::now();
        for floor in [1_000_000, 500_000] {
            let mut auto = AutoRate::new(RATE, floor, start);
            let stalled = || Sample {
                full: true,
                delay: Duration::from_millis(600),
                bytes: 32 * 1024,
            };
            let t = start + Duration::from_secs(1);
            assert_eq!(auto.observe(stalled(), t), Some(floor));
            auto.switched(floor, t);
            assert_eq!(auto.observe(stalled(), t + Duration::from_secs(4)), None);
            assert_eq!(auto.current(), floor);
        }
        let mut low = Window::new(false);
        for _ in 0..12 {
            assert!(!low.full(500_000));
            low.push(2500, start);
        }
        assert!(low.full(500_000));
    }

    #[test]
    fn adaptation_requires_sustained_pressure_and_recovers_in_steps() {
        let start = Instant::now();
        let mut auto = AutoRate::new(RATE, 1_000_000, start);
        let mut manual = AutoRate::new(RATE, RATE, start);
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
        assert_eq!(reduced, 3_000_000);
        auto.switched(reduced, t);
        assert_eq!(
            auto.observe(sample(220), t + Duration::from_millis(800)),
            None
        );
        // An idle phone cannot prove that bandwidth has returned.
        let good = t + Duration::from_secs(14);
        for _ in 0..89 {
            assert_eq!(auto.observe(sample(50), good), None);
        }
        assert_eq!(auto.observe(sample(50), good), Some(6_000_000));
        assert_eq!(manual.current(), RATE);
    }
}
