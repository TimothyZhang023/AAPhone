use anyhow::{Context, Result, bail, ensure};
use serde::Serialize;
use std::{
    env,
    ffi::OsStr,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::Duration,
};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, Command},
    time::timeout,
};

#[derive(Clone, Debug)]
pub struct Adb(Arc<PathBuf>);

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Device {
    pub serial: String,
    pub state: String,
    pub model: String,
    pub transport: String,
}

pub fn parse_devices(output: &str) -> Vec<Device> {
    output
        .lines()
        .filter_map(|line| {
            let mut row = line.split_whitespace();
            let serial = row.next()?;
            let state = row.next()?;
            if !matches!(
                state,
                "device"
                    | "offline"
                    | "unauthorized"
                    | "recovery"
                    | "sideload"
                    | "bootloader"
                    | "authorizing"
                    | "no"
            ) || serial.starts_with('-')
            {
                return None;
            }
            let model = row
                .find_map(|item| item.strip_prefix("model:"))
                .unwrap_or(serial)
                .replace('_', " ");
            let transport = if serial.starts_with("emulator-") {
                "emulator"
            } else if serial.contains(':') || serial.contains("._adb-tls-connect.") {
                "wireless"
            } else {
                "usb"
            };
            Some(Device {
                serial: serial.to_string(),
                state: state.to_string(),
                model,
                transport: transport.into(),
            })
        })
        .collect()
}

pub fn resolve(devices: &[Device], requested: Option<&str>) -> Result<String> {
    if let Some(serial) = requested.filter(|s| !s.is_empty()) {
        let device = devices
            .iter()
            .find(|d| d.serial == serial)
            .context("所选设备已断开。请重新连接或切换设备")?;
        ensure!(
            device.state == "device",
            "设备状态为 {}，请先解锁并确认调试连接",
            device.state
        );
        return Ok(device.serial.clone());
    }
    let mut ready = devices.iter().filter(|d| d.state == "device");
    let first = ready
        .next()
        .context("没有已授权的在线设备。请检查 USB 调试或无线配对")?;
    ensure!(
        ready.next().is_none(),
        "发现多台设备，请指定 serial 或在 AAPhone 中选择设备"
    );
    Ok(first.serial.clone())
}

/// Require a literal private/local address. Do not use adb connect for network discovery.
pub fn endpoint(value: &str) -> Result<String> {
    let addr: SocketAddr = value
        .trim()
        .parse()
        .context("请输入手机无线调试界面显示的 IP 和端口，如 192.168.1.8:37019")?;
    let local = match addr.ip() {
        std::net::IpAddr::V4(ip) => {
            ip.is_private()
                || ip.is_loopback()
                || ip.is_link_local()
                || (ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1]))
        }
        std::net::IpAddr::V6(ip) => {
            ip.is_loopback() || ip.is_unique_local() || ip.is_unicast_link_local()
        }
    };
    ensure!(
        local && addr.port() != 0,
        "仅支持本机、局域网或私有组网地址"
    );
    Ok(addr.to_string())
}

pub(crate) fn valid_package(pkg: &str) -> bool {
    !pkg.is_empty()
        && pkg.len() <= 255
        && pkg.split('.').all(|part| {
            part.starts_with(|c: char| c.is_ascii_alphabetic())
                && part.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        })
}

fn clean_message(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes)
        .trim()
        .chars()
        .take(500)
        .collect()
}

impl Adb {
    pub fn discover() -> Self {
        let exe = if cfg!(windows) { "adb.exe" } else { "adb" };
        if let Some(path) = env::var_os("AAPHONE_ADB").filter(|v| !v.is_empty()) {
            return Self::at(PathBuf::from(path));
        }
        let mut places = Vec::new();
        if let Ok(path) = env::current_exe() {
            let parent = path.parent().unwrap_or(Path::new("."));
            places.push(parent.join("platform-tools"));
            places.push(parent.join("resources/platform-tools"));
            places.push(parent.to_path_buf());
        }
        for key in ["ANDROID_HOME", "ANDROID_SDK_ROOT"] {
            if let Some(dir) = env::var_os(key) {
                places.push(PathBuf::from(dir).join("platform-tools"));
            }
        }
        if let Some(base) = dirs::data_local_dir() {
            places.push(base.join("Android/Sdk/platform-tools"));
        }
        if let Some(home) = dirs::home_dir() {
            places.push(home.join("Tools/scrcpy"));
            places.push(home.join("Android/Sdk/platform-tools"));
            places.push(home.join("Library/Android/sdk/platform-tools"));
        }
        let paths = env::var_os("PATH").unwrap_or_default();
        places.extend(
            env::split_paths(&paths)
                .filter(|p| p.join("scrcpy.exe").is_file() || p.join("scrcpy").is_file()),
        );
        places.extend(env::split_paths(&paths));
        Self::at(
            places
                .into_iter()
                .map(|p| p.join(exe))
                .find(|p| p.is_file())
                .unwrap_or_else(|| exe.into()),
        )
    }

    pub fn at(path: PathBuf) -> Self {
        Self(Arc::new(path))
    }
    pub fn path(&self) -> &Path {
        self.0.as_path()
    }

    fn command(&self, serial: Option<&str>) -> Command {
        let mut cmd = Command::new(self.path());
        #[cfg(windows)]
        cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
        cmd.kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(serial) = serial {
            cmd.args(["-s", serial]);
        }
        cmd
    }

    async fn run<S: AsRef<OsStr>>(
        &self,
        serial: Option<&str>,
        args: &[S],
        seconds: u64,
        input: Option<&str>,
    ) -> Result<Vec<u8>> {
        let mut command = self.command(serial);
        command.args(args);
        if input.is_some() {
            command.stdin(Stdio::piped());
        }
        let mut child = command.spawn().with_context(|| {
            format!(
                "无法启动 ADB ({})，请安装 Android Platform Tools 或设置 AAPHONE_ADB",
                self.path().display()
            )
        })?;
        if let Some(value) = input {
            let mut pipe = child.stdin.take().context("无法写入 ADB 标准输入")?;
            pipe.write_all(value.as_bytes()).await?;
            pipe.shutdown().await?;
        }
        let out = timeout(Duration::from_secs(seconds), child.wait_with_output())
            .await
            .context("ADB 请求超时，请检查手机连接")??;
        if !out.status.success() {
            if input.is_some() {
                bail!("无线配对失败，请核对配对端口和配对码");
            }
            let msg = clean_message(if out.stderr.is_empty() {
                &out.stdout
            } else {
                &out.stderr
            });
            bail!("ADB 执行失败 ({}): {}", out.status, msg);
        }
        Ok(out.stdout)
    }

    pub async fn devices(&self) -> Result<Vec<Device>> {
        let output = self.run(None, &["devices", "-l"], 9, None).await?;
        Ok(parse_devices(&String::from_utf8_lossy(&output)))
    }

    pub async fn connect(&self, address: &str) -> Result<String> {
        let addr = endpoint(address)?;
        let result = self.run(None, &["connect", &addr], 10, None).await?;
        let msg = clean_message(&result);
        ensure!(
            msg.starts_with("connected to") || msg.starts_with("already connected"),
            "无线连接失败，请检查连接端口和配对状态。{msg}"
        );
        Ok(addr)
    }

    pub async fn pair(&self, address: &str, code: &str) -> Result<()> {
        let addr = endpoint(address)?;
        ensure!(
            code.len() == 6 && code.bytes().all(|c| c.is_ascii_digit()),
            "请输入手机显示的 6 位配对码"
        );
        let result = self
            .run(None, &["pair", &addr], 30, Some(&format!("{code}\n")))
            .await?;
        ensure!(
            clean_message(&result).contains("Successfully paired"),
            "配对失败，请重新获取配对码并核对配对端口"
        );
        Ok(())
    }

    pub async fn mdns(&self) -> Result<Vec<String>> {
        let output = self.run(None, &["mdns", "services"], 6, None).await?;
        Ok(String::from_utf8_lossy(&output)
            .lines()
            .filter(|s| s.contains("_adb-tls-connect._tcp"))
            .filter_map(|l| endpoint(l.split_whitespace().last()?).ok())
            .collect())
    }

    pub(crate) async fn shell(&self, serial: &str, args: &[&str]) -> Result<String> {
        let args = [&["shell"][..], args].concat();
        let out = self.run(Some(serial), &args, 16, None).await?;
        Ok(String::from_utf8_lossy(&out).trim().to_owned())
    }

    pub(crate) async fn exec_out(&self, serial: &str, args: &[&str]) -> Result<Vec<u8>> {
        let args = [&["exec-out"][..], args].concat();
        self.run(Some(serial), &args, 18, None).await
    }

    pub async fn install_companion(&self, serial: &str, apk: &Path) -> Result<()> {
        ensure!(apk.is_file(), "未找到随附的 AAPhone 安装包");
        let out = self
            .run(
                Some(serial),
                &[OsStr::new("install"), OsStr::new("-r"), apk.as_os_str()],
                100,
                None,
            )
            .await?;
        ensure!(
            String::from_utf8_lossy(&out).contains("Success"),
            "安装未完成。{}",
            clean_message(&out)
        );
        self.shell(
            serial,
            &["am", "start", "-n", "dev.aaphone.bridge/.MainActivity"],
        )
        .await?;
        Ok(())
    }

    pub(crate) async fn push_server(&self, serial: &str, src: &Path, dst: &str) -> Result<()> {
        self.run(
            Some(serial),
            &[OsStr::new("push"), src.as_os_str(), OsStr::new(dst)],
            20,
            None,
        )
        .await?;
        Ok(())
    }

    pub(crate) fn launch(&self, serial: &str, args: &[&str]) -> Result<Child> {
        Ok(self
            .command(Some(serial))
            .args(args)
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn no_silent_device_switch() {
        let mut list = parse_devices(
            "List of devices attached\nA device product:P model:Pixel_9 device:a\nB unauthorized\n",
        );
        assert_eq!(list[0].model, "Pixel 9");
        assert_eq!(resolve(&list, None).unwrap(), "A");
        assert!(resolve(&list, Some("B")).is_err());
        assert!(resolve(&list, Some("C")).is_err());
        list.extend(parse_devices("192.168.1.7:4862 device model:B\n"));
        assert!(resolve(&list, None).is_err());
        assert_eq!(list[2].transport, "wireless");
    }
    #[test]
    fn limited_inputs() {
        for bad in [
            "127.0.0.1:0",
            "8.8.8.8:5555",
            "192.168.1.1:5555;echo",
            "localhost:5555",
        ] {
            assert!(endpoint(bad).is_err());
        }
        for ok in [
            "10.0.0.1:123",
            "192.168.1.7:37558",
            "100.64.0.10:777",
            "[fd12::1]:777",
        ] {
            assert!(endpoint(ok).is_ok());
        }
        for bad in ["foo;reboot", "a/b", "x..y", "a.$(id)", "-n", "a.新"] {
            assert!(!valid_package(bad));
        }
        assert!(valid_package("dev.aaphone.bridge"));
    }
}
