mod reconnect;
mod resources;
mod transfer;
use anyhow::{Context, Result, bail, ensure};
pub use resources::Resources;
use serde::Serialize;
use std::{
    collections::HashMap,
    env,
    ffi::OsStr,
    net::SocketAddr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::AsyncWriteExt,
    process::{Child, Command},
    sync::Mutex,
    time::timeout,
};
pub use transfer::is_apk;

#[derive(Clone, Debug)]
pub struct Adb {
    path: Arc<PathBuf>,
    local_server: bool,
    pub(crate) port: Option<u16>,
    identities: Arc<Mutex<HashMap<String, Identity>>>,
    resources: Arc<Mutex<resources::Sampler>>,
}

#[derive(Clone, Debug)]
struct Identity {
    transport_id: Option<u64>,
    checked: Instant,
    physical: bool,
    name: Option<String>,
}

impl Identity {
    fn parse(output: &str, transport_id: Option<u64>) -> Option<Self> {
        let mut lines = output.lines().map(str::trim);
        let hardware = lines.next()?.to_ascii_lowercase();
        let kernel = lines.next()?;
        let boot = lines.next()?;
        let physical = !hardware.is_empty()
            && !matches!(
                hardware.as_str(),
                "ranchu" | "goldfish" | "vbox86" | "qemu" | "cuttlefish"
            )
            && ![kernel, boot].iter().any(|v| matches!(*v, "1" | "true"));
        let name = lines
            .next()
            .filter(|v| !v.is_empty() && *v != "unknown")
            .map(|v| crate::store::clean(v, 96));
        Some(Self {
            transport_id,
            checked: Instant::now(),
            physical,
            name,
        })
    }
}

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Device {
    pub serial: String,
    pub state: String,
    pub model: String,
    pub transport: String,
    #[serde(skip)]
    transport_id: Option<u64>,
}

impl Device {
    /// The serial may be unchanged across a reconnect between two status polls.
    pub fn transport_id(&self) -> Option<u64> {
        self.transport_id
    }
}

// Filter before selection, including unauthorized or offline transports which cannot run getprop.
pub(crate) fn unsupported_serial(serial: &str) -> bool {
    let id = serial.to_ascii_lowercase();
    id.starts_with("emulator-")
        || id.starts_with("localhost:")
        || id.parse::<SocketAddr>().is_ok_and(|a| {
            let ip = a.ip().to_canonical();
            ip.is_loopback() || ip.is_unspecified()
        })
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
                || unsupported_serial(serial)
            {
                return None;
            }
            let mut model = serial;
            let mut transport_id = None;
            for field in row {
                if field.starts_with("product:sdk_gphone")
                    || field.starts_with("model:Android_SDK_built_for_")
                    || field.starts_with("device:emu64")
                {
                    return None;
                }
                if let Some(value) = field.strip_prefix("model:") {
                    model = value;
                } else if let Some(value) = field.strip_prefix("transport_id:") {
                    transport_id = value.parse().ok();
                }
            }
            let transport = if serial.contains(':') || serial.contains("._adb-tls-connect.") {
                "wireless"
            } else {
                "usb"
            };
            Some(Device {
                serial: serial.to_string(),
                state: state.to_string(),
                model: model.replace('_', " "),
                transport: transport.into(),
                transport_id,
            })
        })
        .collect()
}

pub fn resolve(devices: &[Device], requested: Option<&str>) -> Result<String> {
    Ok(selected(devices, requested)?.serial.clone())
}

pub fn selected<'a>(devices: &'a [Device], requested: Option<&str>) -> Result<&'a Device> {
    if let Some(serial) = requested.filter(|s| !s.is_empty()) {
        let device = devices
            .iter()
            .find(|d| d.serial == serial)
            .context("The selected device disconnected. Reconnect it or select another device.")?;
        ensure!(
            device.state == "device",
            "Unlock the phone and allow debugging. Device status · {}",
            device.state
        );
        return Ok(device);
    }
    let mut ready = devices.iter().filter(|d| d.state == "device");
    let first = ready
        .next()
        .context("No authorized device is online. Check USB debugging or wireless pairing.")?;
    ensure!(
        ready.next().is_none(),
        "Several devices are online. Specify a serial or select a device in AAPhone."
    );
    Ok(first)
}

/// The target is a phone on a private network. The ADB server itself stays on loopback.
pub fn endpoint(value: &str) -> Result<String> {
    let addr: SocketAddr = value.trim().parse().context(
        "Enter the IP and port shown under Wireless debugging, such as 192.168.1.8:37019.",
    )?;
    let local = match addr.ip() {
        std::net::IpAddr::V4(ip) => {
            ip.is_private()
                || ip.is_link_local()
                || (ip.octets()[0] == 100 && (64..=127).contains(&ip.octets()[1]))
        }
        std::net::IpAddr::V6(ip) => ip.is_unique_local() || ip.is_unicast_link_local(),
    };
    ensure!(
        local && addr.port() != 0,
        "Enter the phone's LAN or private network address."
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
        #[cfg(unix)]
        places.extend(["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"].map(PathBuf::from));
        let paths = env::var_os("PATH").unwrap_or_default();
        places.extend(
            env::split_paths(&paths)
                .filter(|p| p.join("scrcpy.exe").is_file() || p.join("scrcpy").is_file()),
        );
        places.extend(env::split_paths(&paths));
        let mut adb = Self::at(
            places
                .into_iter()
                .map(|p| p.join(exe))
                .find(|p| p.is_file())
                .unwrap_or_else(|| exe.into()),
        );
        adb.local_server = true;
        adb
    }

    pub fn at(path: PathBuf) -> Self {
        Self {
            path: Arc::new(path),
            local_server: false,
            port: None,
            identities: Arc::default(),
            resources: Arc::default(),
        }
    }
    pub(crate) fn with_port(mut self, port: Option<u16>) -> Self {
        self.port = port;
        self
    }

    pub fn server_port(&self) -> Result<u16> {
        Ok(crate::transport::address(self.port)?.port())
    }

    pub fn path(&self) -> &Path {
        self.path.as_path()
    }

    fn command(&self, serial: Option<&str>) -> Command {
        let mut cmd = Command::new(self.path());
        if let Some(port) = self.port {
            // Keep command-line and direct socket transports on the same loopback daemon.
            cmd.env_remove("ADB_SERVER_SOCKET")
                .env_remove("ANDROID_ADB_SERVER_ADDRESS")
                .env_remove("ANDROID_ADB_SERVER_PORT")
                .arg("-P")
                .arg(port.to_string());
        }
        #[cfg(windows)]
        {
            cmd.creation_flags(0x08000000); // CREATE_NO_WINDOW
            // Some WinUSB interfaces are invisible to the native backend. The daemon
            // inherits this on first start. Leave an explicit user override intact.
            if env::var_os("ADB_LIBUSB").is_none_or(|v| v.is_empty()) {
                cmd.env("ADB_LIBUSB", "1");
            }
        }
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
                "Could not start ADB. Install Android Platform Tools or set AAPHONE_ADB · {}",
                self.path().display()
            )
        })?;
        if let Some(value) = input {
            let mut pipe = child
                .stdin
                .take()
                .context("Could not write to ADB standard input.")?;
            pipe.write_all(value.as_bytes()).await?;
            pipe.shutdown().await?;
        }
        let out = timeout(Duration::from_secs(seconds), child.wait_with_output())
            .await
            .context("ADB timed out. Check the phone connection.")??;
        if !out.status.success() {
            if args.first().is_some_and(|arg| arg.as_ref() == "pair") {
                bail!("Wireless pairing failed. Check the pairing port and code.");
            }
            let msg = clean_message(if out.stderr.is_empty() {
                &out.stdout
            } else {
                &out.stderr
            });
            bail!("ADB command failed · {} · {}", out.status, msg);
        }
        Ok(out.stdout)
    }

    async fn list_devices(&self) -> Result<Vec<u8>> {
        if self.local_server
            && let Ok(bytes) = crate::transport::devices(self.port).await
        {
            return Ok(bytes);
        }
        let args = &["devices", "-l"];
        match self.run(None, args, 9, None).await {
            Err(e) if e.to_string().contains("failed to start daemon") => {
                // Another process (for example the desktop) may have won the startup race.
                tokio::time::sleep(Duration::from_millis(450)).await;
                self.run(None, args, 9, None).await
            }
            other => other,
        }
    }

    pub async fn devices(&self) -> Result<Vec<Device>> {
        // Serialize discovery so concurrent calls cannot both start the daemon.
        let mut cache = self.identities.lock().await;
        let output = self.list_devices().await?;
        let devices = parse_devices(&String::from_utf8_lossy(&output));
        // A new transport ID invalidates the cache even if a wireless address is reused.
        cache.retain(|serial, id| {
            id.checked.elapsed() < Duration::from_secs(60)
                && devices.iter().any(|d| {
                    d.serial == *serial
                        && d.state == "device"
                        && d.transport_id.is_some()
                        && d.transport_id == id.transport_id
                })
        });
        let mut phones = Vec::new();
        for mut device in devices {
            if device.state == "device" {
                let identity = match cache.get(&device.serial) {
                    Some(id) => id,
                    None => {
                        let Some(id) = self.identity(&device).await else {
                            // A failed or partial probe must not make a target selectable.
                            device.state = "offline".into();
                            phones.push(device);
                            continue;
                        };
                        cache.entry(device.serial.clone()).or_insert(id)
                    }
                };
                if !identity.physical {
                    continue;
                }
                if let Some(name) = &identity.name {
                    device.model.clone_from(name);
                }
            }
            phones.push(device);
        }
        Ok(phones)
    }

    async fn identity(&self, device: &Device) -> Option<Identity> {
        const PROBE: &str = concat!(
            "getprop ro.hardware; getprop ro.kernel.qemu; getprop ro.boot.qemu; ",
            "getprop ro.product.marketname"
        );
        let bytes = self
            .run(Some(&device.serial), &["shell", PROBE], 4, None)
            .await
            .ok()?;
        Identity::parse(&String::from_utf8_lossy(&bytes), device.transport_id)
    }

    pub async fn connect(&self, address: &str) -> Result<String> {
        let addr = endpoint(address)?;
        let result = self.run(None, &["connect", &addr], 10, None).await?;
        let msg = clean_message(&result);
        ensure!(
            msg.starts_with("connected to") || msg.starts_with("already connected"),
            "Wireless connection failed. Check the connection port and pairing status · {msg}"
        );
        // adb connect can return before the device is ready. Don't save an unverified target.
        for _ in 0..8 {
            let devices = self.devices().await?;
            if devices
                .iter()
                .any(|d| d.serial == addr && d.state == "device")
            {
                return Ok(addr);
            }
            tokio::time::sleep(Duration::from_millis(300)).await;
        }
        bail!(
            "No authorized physical phone found. Check the wireless debugging address and pairing status."
        )
    }

    pub async fn pair(&self, address: &str, code: &str) -> Result<()> {
        let addr = endpoint(address)?;
        ensure!(
            code.len() == 6 && code.bytes().all(|c| c.is_ascii_digit()),
            "Enter the six-digit pairing code shown on the phone."
        );
        let result = self
            .run(None, &["pair", &addr], 30, Some(&format!("{code}\n")))
            .await?;
        ensure!(
            clean_message(&result).contains("Successfully paired"),
            "Pairing failed. Get a new pairing code and verify the pairing port."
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

    pub(crate) async fn send_tap(
        &self,
        serial: &str,
        x: u32,
        y: u32,
        hold_ms: u32,
    ) -> Result<String> {
        if self.local_server {
            crate::transport::tap(self.port, serial, x, y, hold_ms).await?;
            return Ok(String::new());
        }
        let (x, y) = (x.to_string(), y.to_string());
        self.shell(
            serial,
            &["input", "swipe", &x, &y, &x, &y, &hold_ms.to_string()],
        )
        .await
    }

    pub(crate) async fn shell(&self, serial: &str, args: &[&str]) -> Result<String> {
        let args = [&["shell"][..], args].concat();
        let out = self.run(Some(serial), &args, 16, None).await?;
        Ok(String::from_utf8_lossy(&out).trim().to_owned())
    }

    // The command is fixed. Pass text as data on stdin so it cannot be
    // interpreted as shell syntax or appear in the host's argument list.
    pub(crate) async fn type_lines(&self, serial: &str, lines: &str) -> Result<()> {
        const TYPE: &str = r#"sent=
        while IFS= read -r value; do
            if [ -n "$sent" ]; then sleep 0.16; fi
            input text "$value" </dev/null || exit 1
            sent=1
        done"#;
        let out = self
            .run(Some(serial), &["shell", "-T", TYPE], 16, Some(lines))
            .await
            .map_err(|_| anyhow::anyhow!("Direct input failed. Check the text field."))?;
        let result = String::from_utf8_lossy(&out);
        ensure!(
            !result.contains("Exception") && !result.contains("Error"),
            "Android rejected the input. Check the text field."
        );
        Ok(())
    }

    pub(crate) async fn exec_out(&self, serial: &str, args: &[&str]) -> Result<Vec<u8>> {
        let args = [&["exec-out"][..], args].concat();
        self.run(Some(serial), &args, 18, None).await
    }

    pub async fn install_companion(&self, serial: &str, apk: &Path) -> Result<()> {
        ensure!(apk.is_file(), "The bundled AAPhone APK is missing.");
        self.install_apk(serial, apk, 100).await?;
        self.shell(
            serial,
            &["am", "start", "-n", "dev.aaphone.bridge/.MainActivity"],
        )
        .await?;
        Ok(())
    }

    async fn install_apk(&self, serial: &str, apk: &Path, seconds: u64) -> Result<()> {
        let out = self
            .run(
                Some(serial),
                &[OsStr::new("install"), OsStr::new("-r"), apk.as_os_str()],
                seconds,
                None,
            )
            .await?;
        ensure!(
            String::from_utf8_lossy(&out)
                .lines()
                .any(|line| line.trim() == "Success"),
            "Installation did not finish · {}",
            clean_message(&out)
        );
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
    use crate::android::Action;
    use tokio::{
        io::AsyncReadExt,
        net::{TcpListener, TcpStream},
    };

    async fn fake_service(server: &TcpListener, reply: &str) -> Result<String> {
        async fn read_request(socket: &mut TcpStream) -> Result<String> {
            let mut header = [0; 4];
            socket.read_exact(&mut header).await?;
            let len = usize::from_str_radix(std::str::from_utf8(&header)?, 16)?;
            let mut bytes = vec![0; len];
            socket.read_exact(&mut bytes).await?;
            socket.write_all(b"OKAY").await?;
            Ok(String::from_utf8(bytes)?)
        }
        let (mut socket, _) = server.accept().await?;
        assert_eq!(
            read_request(&mut socket).await?,
            "host:transport:test-phone"
        );
        let command = read_request(&mut socket).await?;
        socket.write_all(reply.as_bytes()).await?;
        Ok(command)
    }

    #[tokio::test]
    async fn screenshot_tap_uses_one_probe_and_never_replays_an_uncertain_write() -> Result<()> {
        let server = TcpListener::bind("127.0.0.1:0").await?;
        let mut adb =
            Adb::at("unused-test-adb".into()).with_port(Some(server.local_addr()?.port()));
        adb.local_server = true;
        for (size, state, result, success) in [
            ("720x1600", "ON", Some("AAPHONE_TAP_OK\n"), true),
            ("720x1600", "ON", Some(""), false),
            ("1600x720", "ON", None, false),
            ("720x1600", "OFF", None, false),
        ] {
            let fake = async {
                let output = format!(
                    "Display: mDisplayId=1\ncur=800x800\nDisplay: mDisplayId=0\ncur={size}\nmDisplayId=0\nmPowerRequest=policy=BRIGHT\nmScreenState={state}\n"
                );
                let probe = fake_service(&server, &output).await?;
                assert!(probe.starts_with("exec:dumpsys window displays"));
                assert!(probe.contains("dumpsys display"));
                for unwanted in ["battery", "getprop", "wm size", "mCurrentFocus"] {
                    assert!(!probe.contains(unwanted));
                }
                if let Some(reply) = result {
                    let command = fake_service(&server, reply).await?;
                    let hold: u32 = command
                        .strip_prefix("exec:input swipe 181 401 181 401 ")
                        .unwrap()
                        .strip_suffix(" && echo AAPHONE_TAP_OK")
                        .unwrap()
                        .parse()?;
                    assert!((5..=8).contains(&hold));
                }
                Ok::<_, anyhow::Error>(())
            };
            let tap = Action::FrameTap {
                interval_ms: Some(10),
                x: 90,
                y: 200,
                width: 360,
                height: 800,
            };
            let (mock, sent) = timeout(Duration::from_secs(3), async {
                tokio::join!(fake, adb.act("test-phone", tap))
            })
            .await?;
            mock?;
            assert_eq!(sent.is_ok(), success);
        }
        let invalid = Action::FrameTap {
            interval_ms: None,
            x: 360,
            y: 0,
            width: 360,
            height: 800,
        };
        assert!(adb.act("test-phone", invalid).await.is_err());
        assert!(
            timeout(Duration::from_millis(30), server.accept())
                .await
                .is_err()
        );
        Ok(())
    }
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
    fn only_physical_phone_transports_are_selectable() {
        let list = parse_devices(concat!(
            "emulator-5554 device model:Stock\n",
            "emulator-5560 unauthorized\n",
            "127.0.0.1:5555 device\n",
            "localhost:7654 offline\n",
            "[::1]:5555 device\n",
            "[::ffff:127.0.0.1]:5555 device\n",
            "10.0.0.3:5555 device product:sdk_gphone64_x86_64 model:Pixel_9\n",
            "phone device usb:1-3 model:Redmi_K50 transport_id:41\n",
            "adb-phone-xyz._adb-tls-connect._tcp unauthorized\n"
        ));
        assert_eq!(list.len(), 2);
        assert_eq!(list[0].transport, "usb");
        assert_eq!(list[0].transport_id, Some(41));
        assert_eq!(list[1].transport, "wireless");
        assert_eq!(resolve(&list, None).unwrap(), "phone");
        assert!(resolve(&list, Some("emulator-5554")).is_err());
        assert!(
            serde_json::to_value(&list[0])
                .unwrap()
                .get("transport_id")
                .is_none()
        );
    }
    #[test]
    fn check_hardware_and_prefer_marketing_name() {
        let real = Identity::parse("mt6895\r\n\r\n\r\nRedmi K50\r\n", Some(1)).unwrap();
        assert!(real.physical);
        assert_eq!(real.name.as_deref(), Some("Redmi K50"));
        let generic = Identity::parse("qcom\n0\n0\n\n", None).unwrap();
        assert!(generic.physical && generic.name.is_none());
        for output in [
            "ranchu\n\n\n\n",
            "goldfish\n0\n0\n\n",
            "x86\n1\n0\n\n",
            "soc\n\n1\n\n",
        ] {
            assert!(!Identity::parse(output, None).unwrap().physical);
        }
        assert!(Identity::parse("truncated", None).is_none());
    }
    #[test]
    fn limited_inputs() {
        for bad in [
            "127.0.0.1:0",
            "127.0.0.1:5555",
            "[::1]:5555",
            "0.0.0.0:5000",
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
