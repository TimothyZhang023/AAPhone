//! The LAN listener serves a small phone remote. Tauri IPC and the local database
//! are never routed to HTTP. The shared device cannot follow automatic selection.
mod access;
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

// A disposable test server must never take over an active desktop share.
const PORT: u16 = if cfg!(test) { 18843 } else { 8843 };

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
    fn url(self) -> String {
        format!("https://{}:{PORT}", self.ip)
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
    shutdown: CancellationToken,
    video: Arc<Semaphore>,
    audio: Semaphore,
    frames: Semaphore,
    input: Semaphore,
}
impl Service {
    async fn target(&self) -> Result<()> {
        ensure!(
            !self.shutdown.is_cancelled() && self.host.target(None).await? == self.serial,
            "分享的手机已断开或已切换"
        );
        Ok(())
    }
}
struct Running {
    service: Arc<Service>,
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
    fn status(&self) -> LanInfo {
        let active = self.active.as_ref().filter(|s| !s.task.is_finished());
        let problem = if active.is_none() && self.profile.enabled && self.problem.is_none() {
            Some("监听已结束。请关闭后重新开启局域网访问。".to_string())
        } else {
            self.problem.clone()
        };
        LanInfo {
            running: active.is_some(),
            enabled: self.profile.enabled,
            url: active.map(|r| r.service.network.url()),
            qr: active
                .and_then(|r| qrcode::QrCode::new(r.service.network.url()).ok())
                .map(|code| {
                    code.into_colors()
                        .iter()
                        .map(|c| *c == qrcode::Color::Dark)
                        .collect()
                }),
            networks: networks(),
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
            "请先关闭现有分享"
        );
        ensure!(
            networks().contains(&network),
            "本机局域网地址已变化，请重新选择网卡"
        );
        ensure!(!profile.target.is_empty(), "请选择要分享的手机");
        let (profile, tls) = tokio::task::spawn_blocking(move || -> Result<_> {
            profile.prepare(network)?;
            profile.enabled = true;
            let tls = profile.tls()?;
            Ok((profile, tls))
        })
        .await??;
        let listener = TcpListener::bind((Ipv4Addr::UNSPECIFIED, PORT))
            .await
            .context("无法监听局域网端口 8843，请检查端口占用")?;
        profile.save(&host.db.dir)?;
        let access = Access::new(&profile, &host.db.dir);
        let service = Arc::new(Service {
            pool: self.pool.clone(),
            host,
            network,
            serial: profile.target.clone(),
            model: profile.model.clone(),
            access,
            rtc_tcp: rtc::TcpHub::default(),
            shutdown: CancellationToken::new(),
            video: Arc::new(Semaphore::new(2)),
            audio: Semaphore::new(1),
            frames: Semaphore::new(2),
            input: Semaphore::new(1),
        });
        let task = tokio::spawn(http::run(listener, tls, service.clone()));
        self.active = Some(Running { service, task });
        self.problem = None;
        self.profile = profile;
        Ok(())
    }
}
impl Lan {
    pub fn new(pool: Pool) -> Self {
        Self(Arc::new(Mutex::new(Inner {
            pool,
            ..Inner::default()
        })))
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
                    inner.problem = Some(e.to_string());
                }
            }
            Err(e) => inner.problem = Some(e.to_string()),
        }
    }
}
type Reply<T> = std::result::Result<T, String>;
fn message(e: impl std::fmt::Display) -> String {
    e.to_string()
}

#[tauri::command]
pub async fn lan_status(lan: State<'_, Lan>) -> Reply<LanInfo> {
    Ok(lan.0.lock().await.status())
}

#[tauri::command]
pub async fn lan_enable(
    lan: State<'_, Lan>,
    host: State<'_, Host>,
    ip: Ipv4Addr,
    serial: String,
) -> Reply<LanInfo> {
    let mut inner = lan.0.lock().await;
    let network = networks()
        .into_iter()
        .find(|n| n.ip == ip)
        .ok_or("请选择当前网卡")?;
    let devices = host.adb.devices().await.map_err(message)?;
    if host.select(&devices, None).map_err(message)? != serial {
        return Err("目标手机已切换，请重新确认".into());
    }
    let mut p = inner.profile.clone();
    p.model = devices
        .iter()
        .find(|d| d.serial == serial)
        .ok_or("请连接手机")?
        .model
        .clone();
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
    Ok(inner.status())
}

#[tauri::command]
pub async fn lan_disable(lan: State<'_, Lan>, host: State<'_, Host>) -> Reply<LanInfo> {
    let mut inner = lan.0.lock().await;
    if let Some(mut active) = inner.active.take() {
        active.service.shutdown.cancel();
        let _ = active.service.access.revoke_all();
        let _ = (&mut active.task).await;
    }
    inner.profile.enabled = false;
    inner.profile.save(&host.db.dir).map_err(message)?;
    inner.problem = None;
    Ok(inner.status())
}

#[tauri::command]
pub async fn lan_password(lan: State<'_, Lan>) -> Reply<String> {
    lan.0
        .lock()
        .await
        .profile
        .generated
        .clone()
        .ok_or("自定义密码不可查看，请设置新密码".into())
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
    }
    inner.profile = p;
    Ok(inner.status())
}

#[tauri::command]
pub async fn lan_revoke(lan: State<'_, Lan>) -> Reply<LanInfo> {
    let inner = lan.0.lock().await;
    if let Some(active) = &inner.active {
        active.service.access.revoke_all().map_err(message)?;
    }
    Ok(inner.status())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test(flavor = "multi_thread", worker_threads = 3)]
    #[ignore = "requires the selected phone, local Playwright browsers and a free port 18843"]
    async fn browser_phone_round_trip() -> Result<()> {
        use aaphone_core::store::{Settings, Store};
        use std::process::Stdio;
        use tokio::io::AsyncWriteExt;
        let mut host = Host::local()?;
        let serial = std::env::var("AAPHONE_PHONE_SERIAL")?;
        ensure!(host.target(None).await? == serial, "请先选择要测试的手机");
        let ip = std::env::var("AAPHONE_LAN_IP")?.parse::<Ipv4Addr>()?;
        let network = networks()
            .into_iter()
            .find(|n| n.ip == ip)
            .context("No matching LAN interface")?;
        let dir = tempfile::tempdir()?;
        host.db = Store::open(dir.path())?;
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
                .subscribe(&app.host.adb, &app.serial, config, true)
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
                            if app.pool.desktop_changed(&app.serial, config, true, feed.config()) {
                                drop((feed, control));
                                (feed, control) = app.pool
                                    .subscribe(&app.host.adb, &app.serial, config, true)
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
            .arg("../tests/remote-live.mjs")
            .stdin(Stdio::piped())
            .kill_on_drop(true);
        #[cfg(windows)]
        script.creation_flags(0x08000000);
        let mut child = script.spawn()?;
        // A disposable profile and a pipe keep the test credential out of argv, logs and source.
        let fixture = serde_json::json!({"url":network.url(),"password":inner.profile.generated,
            "certificate":inner.profile.certificate});
        let mut pipe = child.stdin.take().unwrap();
        pipe.write_all(&serde_json::to_vec(&fixture)?).await?;
        drop(pipe);
        let status =
            tokio::time::timeout(std::time::Duration::from_secs(250), child.wait()).await??;
        ensure!(status.success(), "浏览器真机测试未通过");
        if let Some(task) = desktop {
            inner.active.as_ref().unwrap().service.shutdown.cancel();
            task.await??;
        }
        Ok(())
    }
    #[test]
    fn restrict_listener_to_chosen_interface_and_subnet() {
        let network = Network {
            ip: "192.168.3.5".parse().unwrap(),
            prefix: 24,
        };
        let accepts = |a: &str, b: &str| network.permits(a.parse().unwrap(), b.parse().unwrap());
        assert!(accepts("192.168.3.5", "192.168.3.200"));
        assert!(accepts("127.0.0.1", "127.0.0.1"));
        assert!(!accepts("192.168.3.5", "192.168.191.4"));
        assert!(!accepts("192.168.191.5", "192.168.3.6"));
        assert!(!accepts("192.168.3.5", "203.0.113.2"));
        assert!(!accepts("127.0.0.1", "192.168.3.4"));
    }
}
