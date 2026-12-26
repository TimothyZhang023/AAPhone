//! Read only aggregate phone counters. The desktop and LAN views share one
//! on-demand sampler. Without a visible sidebar there is no polling task.
use super::{Adb, Device};
use serde::Serialize;
use std::time::{Duration, Instant};
use tokio::time::timeout;

// Replace the disposable shell with one read-only command. Do not depend
// on a particular ordering of the memory counters across Android kernels.
const PROBE: &str =
    "exec grep -hE '^(cpu[0-9]* |MemTotal:|MemAvailable:)' /proc/stat /proc/meminfo";
const INTERVAL: Duration = Duration::from_millis(1500);
const MAX_GAP: Duration = Duration::from_secs(8);

#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct Memory {
    used_kib: u64,
    total_kib: u64,
}

#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
pub struct Resources {
    cpu_percent: Option<u8>,
    cores: Option<u8>,
    memory: Option<Memory>,
}

#[derive(Clone, Copy, Debug)]
struct Cpu {
    busy: u64,
    idle: u64,
}

impl Cpu {
    fn parse(line: &str) -> Option<Self> {
        let mut fields = line.split_ascii_whitespace();
        if fields.next()? != "cpu" {
            return None;
        }
        // guest and guest_nice are already included in user and nice.
        let mut values = [0_u64; 8];
        for (i, value) in values.iter_mut().enumerate() {
            match fields.next() {
                Some(s) => *value = s.parse().ok()?,
                None if i >= 4 => break,
                None => return None,
            }
        }
        let [user, nice, system, idle, wait, irq, soft, steal] = values;
        let busy = [user, nice, system, irq, soft, steal]
            .into_iter()
            .try_fold(0_u64, u64::checked_add)?;
        Some(Self {
            busy,
            idle: idle.checked_add(wait)?,
        })
    }

    fn percent(self, before: Self) -> Option<u8> {
        let busy = self.busy.checked_sub(before.busy)?;
        let elapsed = busy.checked_add(self.idle.checked_sub(before.idle)?)?;
        (elapsed > 0).then(|| ((busy as f64 / elapsed as f64) * 100.0).round() as u8)
    }
}

fn memory(text: &str) -> Option<Memory> {
    let kib = |key: &str| {
        let value = text.lines().find_map(|line| line.strip_prefix(key))?;
        value.trim().strip_suffix("kB")?.trim().parse::<u64>().ok()
    };
    let total_kib = kib("MemTotal:")?;
    let used_kib = total_kib.checked_sub(kib("MemAvailable:")?)?;
    (total_kib > 0).then_some(Memory {
        used_kib,
        total_kib,
    })
}

#[derive(Debug)]
struct Sample {
    serial: String,
    transport_id: Option<u64>,
    at: Instant,
    ttl: Duration,
    cpu: Option<Cpu>,
    data: Option<Resources>,
}

#[derive(Debug, Default)]
pub(super) struct Sampler {
    last: Option<Sample>,
    pending: bool,
}

impl Sampler {
    fn previous(&self, device: &Device) -> Option<&Sample> {
        self.last
            .as_ref()
            .filter(|s| s.serial == device.serial && s.transport_id == device.transport_id)
    }

    fn record(&mut self, device: &Device, now: Instant, output: Option<&str>) -> Option<Resources> {
        let text = output.unwrap_or_default();
        let cpu = text.lines().find_map(Cpu::parse);
        let previous = self
            .previous(device)
            .filter(|s| now.duration_since(s.at) <= MAX_GAP)
            .and_then(|s| s.cpu);
        let cpu_percent = cpu.zip(previous).and_then(|(next, old)| next.percent(old));
        let count = text
            .lines()
            .filter(|line| {
                line.split_ascii_whitespace()
                    .next()
                    .and_then(|name| name.strip_prefix("cpu"))
                    .is_some_and(|n| n.parse::<u8>().is_ok())
            })
            .count();
        let cores = u8::try_from(count).ok().filter(|&v| v > 0);
        let memory = memory(text);
        let data = (cpu_percent.is_some() || memory.is_some()).then_some(Resources {
            cpu_percent,
            cores,
            memory,
        });
        let ttl = if output.is_none() {
            Duration::from_secs(5)
        } else if cpu.is_none() && memory.is_none() {
            Duration::from_secs(60)
        } else {
            INTERVAL
        };
        self.last = Some(Sample {
            serial: device.serial.clone(),
            transport_id: device.transport_id,
            at: now,
            ttl,
            cpu,
            data,
        });
        data
    }
}

impl Adb {
    pub async fn resources(&self, device: &Device) -> Option<Resources> {
        if device.state != "device" {
            return None;
        }
        let mut sampler = self.resources.lock().await;
        let previous = sampler.previous(device);
        let data = previous
            .filter(|s| s.at.elapsed() < MAX_GAP)
            .and_then(|s| s.data);
        if !sampler.pending && previous.is_none_or(|s| s.at.elapsed() >= s.ttl) {
            // An ADB shell can be slow on a busy phone. Never block device
            // selection or the first video frame on this optional read.
            sampler.pending = true;
            let port = self.port;
            let cache = self.resources.clone();
            let device = device.clone();
            tokio::spawn(async move {
                let started = Instant::now();
                let output = timeout(
                    Duration::from_millis(350),
                    crate::transport::probe(port, &device.serial, PROBE),
                )
                .await
                .ok()
                .and_then(Result::ok);
                let mut sampler = cache.lock().await;
                sampler.record(&device, started, output.as_deref());
                sampler.pending = false;
            });
        }
        data
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::adb::{parse_devices, selected};

    const FIRST: &str = "cpu 100 10 20 500 10 4 2 0 3 0\ncpu0 1\ncpu1 2\nMemTotal: 8000 kB\nMemFree: 88 kB\nMemAvailable: 2000 kB";
    const NEXT: &str = "cpu 112 11 25 570 15 6 6 1 12 1";

    #[test]
    fn aggregate_deltas_skip_guest_time_and_use_available_memory() {
        let device = &parse_devices("A device transport_id:1")[0];
        let mut sampler = Sampler::default();
        let now = Instant::now();
        let first = sampler.record(device, now, Some(FIRST)).unwrap();
        assert_eq!(first.cpu_percent, None);
        assert_eq!(first.cores, Some(2));
        assert_eq!(
            first.memory,
            Some(Memory {
                used_kib: 6000,
                total_kib: 8000
            })
        );
        let next = sampler.record(device, now + INTERVAL, Some(NEXT)).unwrap();
        assert_eq!(next.cpu_percent, Some(25));
        assert!(next.memory.is_none());
    }

    #[test]
    fn invalid_stale_and_unavailable_counters_are_hidden() {
        let mut sampler = Sampler::default();
        let now = Instant::now();
        let devices = parse_devices(
            "A device transport_id:1\nA device transport_id:2\nB device transport_id:1",
        );
        let a = &devices[0];
        for bad in [
            None,
            Some("denied"),
            Some("cpu 0 bad 0 1\nMemTotal: 8 kB\nMemAvailable: 9 kB"),
            Some("cpu 18446744073709551615 1 0 0"),
        ] {
            assert!(sampler.record(a, now, bad).is_none());
        }
        for (other, delta) in [
            (&devices[1], INTERVAL),
            (&devices[2], INTERVAL),
            (a, MAX_GAP + INTERVAL),
        ] {
            sampler.record(a, now, Some(FIRST));
            assert!(sampler.record(other, now + delta, Some(NEXT)).is_none());
        }
        for counter in [NEXT, "cpu 1 0 0 1"] {
            sampler.record(a, now, Some(NEXT));
            assert!(sampler.record(a, now + INTERVAL, Some(counter)).is_none());
        }
    }

    #[tokio::test]
    #[ignore = "requires a selected phone with readable CPU and memory counters"]
    async fn selected_phone_resources() -> anyhow::Result<()> {
        let serial = std::env::var("AAPHONE_PHONE_SERIAL")?;
        anyhow::ensure!(!serial.trim().is_empty(), "Select a phone first.");
        let adb = Adb::discover();
        let devices = adb.devices().await?;
        let target = selected(&devices, Some(&serial))?;
        let cli_start = Instant::now();
        for _ in 0..5 {
            let response = adb.run(None, &["devices", "-l"], 5, None).await?;
            selected(
                &parse_devices(&String::from_utf8_lossy(&response)),
                Some(&serial),
            )?;
        }
        let cli = cli_start.elapsed();
        let local_start = Instant::now();
        for _ in 0..5 {
            let response = crate::transport::devices(adb.port).await?;
            selected(
                &parse_devices(&String::from_utf8_lossy(&response)),
                Some(&serial),
            )?;
        }
        eprintln!(
            "Five device lists via CLI {:?}, via local server {:?}",
            cli,
            local_start.elapsed()
        );

        assert!(adb.resources(target).await.is_none());
        let read = || async {
            timeout(Duration::from_secs(2), async {
                while adb.resources.lock().await.pending {
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
                adb.resources(target).await.unwrap()
            })
            .await
        };
        let first = read().await?;
        assert!(first.memory.is_some());
        assert_eq!(adb.resources(target).await, Some(first));
        tokio::time::sleep(INTERVAL).await;
        let start = Instant::now();
        assert_eq!(adb.resources(target).await, Some(first));
        eprintln!(
            "Cached read with asynchronous refresh {:?}",
            start.elapsed()
        );
        let next = read().await?;
        assert!(next.cpu_percent.is_some_and(|n| n <= 100));
        assert!(next.memory.is_some());
        Ok(())
    }
}
