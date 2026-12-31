//! The LAN listener serves a small phone remote. Tauri IPC and the local database
//! are never routed to HTTP. The shared device cannot follow automatic selection.
mod access;
mod assets;
mod audio;
pub(crate) mod compat;
use crate::capture::Pool;
mod flow;
mod http;
mod identity;
mod rtc;
mod stream;
use self::{access::Access, identity::Profile};
use aaphone_core::Host;
use anyhow::{Context, Result, ensure};
use if_addrs::IfAddr;
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, Ipv4Addr, UdpSocket},
    sync::Arc,
};
use tauri::State;
use tokio::{
    net::TcpListener,
    sync::{Mutex, Semaphore},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

use crate::logs::record;
use aaphone_core::preferences::{LogLevel, Preferences};

async fn bind(port: u16) -> Result<TcpListener> {
    TcpListener::bind((Ipv4Addr::UNSPECIFIED, port))
        .await
        .with_context(|| {
            format!("Could not listen on the LAN port. Check whether it is in use · {port}")
        })
}

#[derive(Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
struct Network {
    ip: Ipv4Addr,
    prefix: u8,
}

impl Network {
    fn permits(self, local: IpAddr, remote: IpAddr) -> bool {
        let (IpAddr::V4(local), IpAddr::V4(remote)) = (local, remote) else {
            return false;
        };
        if local.is_loopback() {
            return remote.is_loopback();
        }
        local == self.ip
            && remote.is_private()
            && (8..=32).contains(&self.prefix)
            && ((u32::from(remote) ^ u32::from(self.ip)) >> (32 - self.prefix)) == 0
    }
    fn url(self, port: u16) -> String {
        format!("https://{}:{port}", self.ip)
    }
}

fn networks() -> Vec<Network> {
    let mut choices = Vec::new();
    for adapter in if_addrs::get_if_addrs().unwrap_or_default() {
        if adapter.is_oper_up()
            && let IfAddr::V4(a) = adapter.addr
            && a.ip.is_private()
            && (8..=32).contains(&a.prefixlen)
        {
            let network = Network {
                ip: a.ip,
                prefix: a.prefixlen,
            };
            if !choices.contains(&network) {
                choices.push(network);
            }
        }
    }
    // UDP connect only queries the local routing table. No datagrams are sent.
    let preferred = UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("192.0.2.1:9")?;
            s.local_addr()
        })
        .ok()
        .map(|a| a.ip());
    choices.sort_by_key(|n| (Some(IpAddr::V4(n.ip)) != preferred, n.ip));
    choices
}

struct Service {
    pool: Pool,
    host: Host,
    network: Network,
    serial: String,
    model: String,
    access: Access,
    rtc_tcp: rtc::TcpHub,
    // Never save this permission in a profile or grant it from a browser request.
    public_udp: std::sync::Mutex<Option<CancellationToken>>,
    shutdown: CancellationToken,
    video: Arc<Semaphore>,
    displays: Semaphore,
    frames: Semaphore,
    input: Semaphore,
}
impl Service {
    fn public_udp_permit(&self) -> Option<CancellationToken> {
        self.public_udp.lock().ok()?.clone()
    }

    fn set_public_udp(&self, enabled: bool) {
        let mut permission = self.public_udp.lock().unwrap_or_else(|e| e.into_inner());
        if enabled {
            permission.get_or_insert_with(|| self.shutdown.child_token());
        } else if let Some(permit) = permission.take() {
            permit.cancel();
        }
    }

    async fn target(&self) -> Result<aaphone_core::adb::Device> {
        ensure!(!self.shutdown.is_cancelled(), "Sharing ended.");
        self.host.require_selected(&self.serial).await
    }
}
struct Running {
    service: Arc<Service>,
    port: u16,
    task: JoinHandle<()>,
}
impl Drop for Running {
    fn drop(&mut self) {
        self.service.shutdown.cancel();
    }
}

#[derive(Default)]
struct Inner {
    pool: Pool,
    profile: Profile,
    active: Option<Running>,
    problem: Option<String>,
}
#[derive(Clone, Default)]
pub struct Lan(Arc<Mutex<Inner>>);

#[derive(Serialize)]
pub struct LanInfo {
    running: bool,
    public_udp: bool,
    enabled: bool,
    url: Option<String>,
    qr: Option<Vec<bool>>,
    networks: Vec<Network>,
    fingerprint: String,
    model: String,
    generated: bool,
    sessions: usize,
    problem: Option<String>,
}
impl Inner {
    fn status(&self, details: bool) -> LanInfo {
        let active = self.active.as_ref().filter(|s| !s.task.is_finished());
        let problem = if active.is_none() && self.profile.enabled && self.problem.is_none() {
            Some("The listener stopped. Turn LAN access off and back on.".to_string())
        } else {
            self.problem.clone()
        };
        LanInfo {
            running: active.is_some(),
            public_udp: active.is_some_and(|r| r.service.public_udp_permit().is_some()),
            enabled: self.profile.enabled,
            url: active.map(|r| r.service.network.url(r.port)),
            qr: active
                .filter(|_| details)
                .and_then(|r| qrcode::QrCode::new(r.service.network.url(r.port)).ok())
                .map(|code| {
                    code.into_colors()
                        .iter()
                        .map(|c| *c == qrcode::Color::Dark)
                        .collect()
                }),
            networks: if details { networks() } else { vec![] },
            fingerprint: self.profile.fingerprint(),
            model: self.profile.model.clone(),
            generated: self.profile.generated.is_some(),
            sessions: active.map(|a| a.service.access.count()).unwrap_or_default(),
            problem,
        }
    }

    async fn launch(&mut self, host: Host, mut profile: Profile, network: Network) -> Result<()> {
        ensure!(
            self.active.as_ref().is_none_or(|r| r.task.is_finished()),
            "Stop the current share first."
        );
        ensure!(
            networks().contains(&network),
            "The LAN address changed. Select a network adapter again."
        );
        ensure!(!profile.target.is_empty(), "Select the phone to share.");
        let (profile, tls) = tokio::task::spawn_blocking(move || -> Result<_> {
            profile.prepare(network)?;
            profile.enabled = true;
            let tls = profile.tls()?;
            Ok((profile, tls))
        })
        .await??;
        let port = host.db.preferences()?.lan_port;
        let listener = bind(port).await?;
        profile.save(&host.db.dir)?;
        self.profile = profile;
        self.serve(host, network, port, listener, tls);
        Ok(())
    }

    fn serve(
        &mut self,
        host: Host,
        network: Network,
        port: u16,
        listener: TcpListener,
        tls: tokio_rustls::TlsAcceptor,
    ) {
        let profile = &self.profile;
        let access = Access::new(profile, &host.db.dir);
        let service = Arc::new(Service {
            pool: self.pool.clone(),
            host,
            network,
            serial: profile.target.clone(),
            model: profile.model.clone(),
            access,
            rtc_tcp: rtc::TcpHub::default(),
            public_udp: std::sync::Mutex::default(),
            shutdown: CancellationToken::new(),
            video: Arc::new(Semaphore::new(2)),
            displays: Semaphore::new(2),
            frames: Semaphore::new(2),
            input: Semaphore::new(1),
        });
        let task = tokio::spawn(http::run(listener, tls, service.clone()));
        self.active = Some(Running {
            service,
            task,
            port,
        });
        self.problem = None;
        record(LogLevel::Info, "lan.started");
    }
}
impl Lan {
    pub fn new(pool: Pool) -> Self {
        Self(Arc::new(Mutex::new(Inner {
            pool,
            ..Inner::default()
        })))
    }
    // Stage the new socket before committing anything. An occupied port must
    // leave the active session, stored port, QR code and all other settings intact.
    pub async fn save_preferences(&self, host: &Host, prefs: Preferences) -> Result<()> {
        prefs.validate()?;
        let mut inner = self.0.lock().await;
        let replacement = if let Some(running) = &inner.active
            && running.port != prefs.lan_port
            && !running.task.is_finished()
        {
            let socket = bind(prefs.lan_port).await?;
            Some((running.service.network, socket, inner.profile.tls()?))
        } else {
            None
        };
        host.db.save_preferences(&prefs)?;
        if let Some((network, socket, tls)) = replacement {
            inner.serve(host.clone(), network, prefs.lan_port, socket, tls);
        }
        Ok(())
    }

    pub async fn restore(self, host: Host) {
        let mut inner = self.0.lock().await;
        match Profile::load(&host.db.dir) {
            Ok(profile) => {
                inner.profile = profile.clone();
                if profile.enabled
                    && let Some(network) = profile.network
                    && let Err(e) = inner.launch(host, profile, network).await
                {
                    record(LogLevel::Warn, "lan.restore_failed");
                    inner.problem = Some(e.to_string());
                }
            }
            Err(e) => {
                record(LogLevel::Warn, "lan.profile_unavailable");
                inner.problem = Some(e.to_string());
            }
        }
    }
}
type Reply<T> = std::result::Result<T, String>;
fn message(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn lan_status(lan: State<'_, Lan>, summary: Option<bool>) -> Reply<LanInfo> {
    Ok(lan.0.lock().await.status(summary != Some(true)))
}

#[tauri::command]
pub async fn lan_enable(
    lan: State<'_, Lan>,
    host: State<'_, Host>,
    ip: Ipv4Addr,
    serial: String,
) -> Reply<LanInfo> {
    let mut inner = lan.0.lock().await;
    record(LogLevel::Debug, "lan.start_requested");
    let network = networks()
        .into_iter()
        .find(|n| n.ip == ip)
        .ok_or("Select the current network adapter.")?;
    let device = host.require_selected(&serial).await.map_err(message)?;
    let mut p = inner.profile.clone();
    p.model = device.model;
    if p.model == serial {
        p.model = "Android".into();
    }
    if !p.target.is_empty() && p.target != serial {
        // Do not reuse credentials granted for a different phone.
        p.hash.clear();
        p.generated = None;
    }
    p.target = serial;
    inner
        .launch(host.inner().clone(), p, network)
        .await
        .map_err(message)?;
    Ok(inner.status(true))
}

#[tauri::command]
pub async fn lan_public_udp(lan: State<'_, Lan>, enabled: bool) -> Reply<LanInfo> {
    let inner = lan.0.lock().await;
    let active = inner
        .active
        .as_ref()
        .filter(|r| !r.task.is_finished())
        .ok_or("Sharing ended.")?;
    active.service.set_public_udp(enabled);
    Ok(inner.status(true))
}

#[tauri::command]
pub async fn lan_disable(lan: State<'_, Lan>, host: State<'_, Host>) -> Reply<LanInfo> {
    let mut inner = lan.0.lock().await;
    if let Some(mut active) = inner.active.take() {
        active.service.shutdown.cancel();
        let _ = active.service.access.revoke_all();
        let _ = (&mut active.task).await;
    }
    record(LogLevel::Info, "lan.stopped");
    inner.profile.enabled = false;
    inner.profile.save(&host.db.dir).map_err(message)?;
    inner.problem = None;
    Ok(inner.status(true))
}

#[tauri::command]
pub async fn lan_password(lan: State<'_, Lan>) -> Reply<String> {
    lan.0
        .lock()
        .await
        .profile
        .generated
        .clone()
        .ok_or("Custom passwords cannot be displayed. Set a new password.".into())
}

#[tauri::command]
pub async fn lan_change_password(
    lan: State<'_, Lan>,
    host: State<'_, Host>,
    password: Option<String>,
) -> Reply<LanInfo> {
    let mut inner = lan.0.lock().await;
    let mut profile = inner.profile.clone();
    let p = tokio::task::spawn_blocking(move || -> Result<Profile> {
        profile.password(password)?;
        Ok(profile)
    })
    .await
    .map_err(message)?
    .map_err(message)?;
    p.save(&host.db.dir).map_err(message)?;
    if let Some(active) = &inner.active {
        active.service.access.replace(&p);
        active.service.set_public_udp(false);
    }
    inner.profile = p;
    Ok(inner.status(true))
}

#[tauri::command]
pub async fn lan_revoke(lan: State<'_, Lan>) -> Reply<LanInfo> {
    let inner = lan.0.lock().await;
    if let Some(active) = &inner.active {
        active.service.set_public_udp(false);
        active.service.access.revoke_all().map_err(message)?;
    }
    Ok(inner.status(true))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn live_port_change_updates_qr_and_preserves_service_on_bind_failure() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let host = Host {
            db: aaphone_core::store::Store::open(dir.path())?,
            adb: aaphone_core::adb::Adb::at(dir.path().join("not-an-adb")),
        };
        let lan = Lan::default();
        let network = Network {
            ip: Ipv4Addr::LOCALHOST,
            prefix: 32,
        };
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let old = listener.local_addr()?.port();
        let prefs = Preferences {
            lan_port: old,
            ..Preferences::default()
        };
        host.db.save_preferences(&prefs)?;
        let prev = {
            let mut inner = lan.0.lock().await;
            inner.profile.prepare(network)?;
            inner.profile.enabled = true;
            let tls = inner.profile.tls()?;
            inner.serve(host.clone(), network, old, listener, tls);
            assert!(!inner.status(false).public_udp);
            let service = &inner.active.as_ref().unwrap().service;
            service.set_public_udp(true);
            let old_permission = service.public_udp_permit().unwrap();
            service.set_public_udp(true);
            assert!(!old_permission.is_cancelled());
            service.set_public_udp(false);
            assert!(old_permission.is_cancelled());
            assert!(service.public_udp_permit().is_none());
            service.set_public_udp(true);
            assert!(old_permission.is_cancelled());
            assert!(inner.status(false).public_udp);
            inner.status(true)
        };
        let occupied = TcpListener::bind((Ipv4Addr::UNSPECIFIED, 0)).await?;
        let port = occupied.local_addr()?.port();
        let changed = Preferences {
            lan_port: port,
            log_size_mb: 8,
            ..prefs
        };
        assert!(lan.save_preferences(&host, changed).await.is_err());
        assert_eq!(host.db.preferences()?, prefs);
        let after_error = lan.0.lock().await.status(true);
        assert!(after_error.running);
        assert!(after_error.public_udp);
        assert_eq!(after_error.url, prev.url);
        assert_eq!(after_error.qr, prev.qr);
        drop(occupied);
        lan.save_preferences(&host, changed).await?;
        let status = lan.0.lock().await.status(true);
        assert!(status.running);
        assert!(!status.public_udp);
        assert_eq!(status.url, Some(format!("https://127.0.0.1:{port}")));
        assert_ne!(status.qr, prev.qr);
        assert_eq!(host.db.preferences()?, changed);
        Ok(())
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 3)]
    #[ignore = "requires the selected phone, local Playwright browsers and a free port 18843"]
    async fn browser_phone_round_trip() -> Result<()> {
        use aaphone_core::store::{Settings, Store};
        use std::process::Stdio;
        use tokio::io::AsyncWriteExt;
        let mut host = Host::local()?;
        let serial = std::env::var("AAPHONE_PHONE_SERIAL")?;
        ensure!(
            host.target(None).await? == serial,
            "Select the phone to test."
        );
        let ip = std::env::var("AAPHONE_LAN_IP")?.parse::<Ipv4Addr>()?;
        let network = networks()
            .into_iter()
            .find(|n| n.ip == ip)
            .context("No matching LAN interface")?;
        let dir = tempfile::tempdir()?;
        host.db = Store::open(dir.path())?;
        // A disposable test server must never take over an active desktop share.
        host.db.save_preferences(&Preferences {
            lan_port: 18843,
            ..Preferences::default()
        })?;
        host.db.save_settings(&Settings {
            selected: Some(serial.clone()),
            wireless: None,
        })?;
        let model = host.adb.info(&serial).await?.model;
        let profile = Profile {
            target: serial,
            model,
            ..Default::default()
        };
        let mut inner = Inner::default();
        inner.launch(host, profile, network).await?;
        // Exercise a second, concurrent viewer without requiring a visible desktop.
        let desktop = if std::env::var_os("AAPHONE_WEB_SHARE").is_some() {
            let app = &inner.active.as_ref().unwrap().service;
            let config = aaphone_core::mirror::VideoOptions::avc(0, 60).resolve(false)?;
            let (mut feed, control) = app
                .pool
                .subscribe(
                    &app.host.adb,
                    &app.serial,
                    config,
                    crate::capture::PreviewPolicy::AutoBitrate,
                )
                .await?;
            feed.next_frame().await?;
            let app = app.clone();
            Some(tokio::spawn(async move {
                let mut control = control;
                let mut refresh = tokio::time::interval(std::time::Duration::from_millis(750));
                loop {
                    tokio::select! {
                        _ = app.shutdown.cancelled() => break,
                        _ = refresh.tick() => {
                            if app.pool.desktop_changed(&app.serial, config, crate::capture::PreviewPolicy::AutoBitrate, feed.config()) {
                                drop((feed, control));
                                (feed, control) = app.pool
                                    .subscribe(&app.host.adb, &app.serial, config, crate::capture::PreviewPolicy::AutoBitrate)
                                    .await?;
                            }
                        }
                        frame = feed.next_frame() => { frame?; }
                    }
                }
                Ok::<_, anyhow::Error>(())
            }))
        } else {
            None
        };
        let mut script = tokio::process::Command::new("node");
        script
            .current_dir(env!("CARGO_MANIFEST_DIR"))
            .arg(if std::env::var_os("AAPHONE_RTC_ONLY").is_some() {
                "../tests/remote-rtc-live.mjs"
            } else {
                "../tests/remote-live.mjs"
            })
            .stdin(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        script.creation_flags(0x08000000);
        let mut child = script.spawn()?;
        // A disposable profile and a pipe keep the test credential out of argv, logs and source.
        let fixture = serde_json::json!({"url":network.url(18843),"password":inner.profile.generated,
            "certificate":inner.profile.certificate});
        let mut pipe = child.stdin.take().unwrap();
        pipe.write_all(&serde_json::to_vec(&fixture)?).await?;
        drop(pipe);
        let status =
            tokio::time::timeout(std::time::Duration::from_secs(250), child.wait()).await??;
        ensure!(
            status.success(),
            "The browser test on the physical device failed."
        );
        if let Some(task) = desktop {
            inner.active.as_ref().unwrap().service.shutdown.cancel();
            task.await??;
        }
        Ok(())
    }
    #[test]
    fn restrict_listener_to_chosen_interface_and_subnet() {
        let network = Network {
            ip: "192.168.77.5".parse().unwrap(),
            prefix: 24,
        };
        let accepts = |a: &str, b: &str| network.permits(a.parse().unwrap(), b.parse().unwrap());
        assert!(accepts("192.168.77.5", "192.168.77.200"));
        assert!(accepts("127.0.0.1", "127.0.0.1"));
        assert!(!accepts("192.168.77.5", "192.168.191.4"));
        assert!(!accepts("192.168.191.5", "192.168.77.6"));
        assert!(!accepts("192.168.77.5", "203.0.113.2"));
        assert!(!accepts("127.0.0.1", "192.168.77.4"));
    }
}
