//! Local installation only. Account access stays under the user's control in ChatGPT.
use serde::Serialize;
use serde_json::Value;
use std::{
    env, fs,
    io::{self, Write},
    path::{Path, PathBuf},
    process::Stdio,
    time::Duration,
};
use tokio::process::Command;

const FILES: &[(&str, &[u8])] = include!(concat!(env!("OUT_DIR"), "/plugin.rs"));
const MARKET: &str = "aaphone-local";
const ID: &str = "aaphone@aaphone-local";
const VERSION: &str = env!("CARGO_PKG_VERSION");
const MANIFEST: &str = ".agents/plugins/marketplace.json";
const WRITE_ERROR: &str = "Could not save the plugin. Check disk space and folder permissions.";
const CLI_ERROR: &str =
    "Codex could not manage plugins. Update the desktop app or Codex CLI and retry.";
const MISSING: &str =
    "Could not find Codex. Install or update the desktop app or Codex CLI, then retry.";
const CONFLICT: &str =
    "Another installation uses aaphone-local. Check your Codex marketplaces before retrying.";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Clone, Copy, Debug, Serialize, PartialEq)]
#[serde(rename_all = "lowercase")]
pub enum Status {
    Install,
    Update,
    Enable,
    Ready,
}

pub fn market_path() -> Result<PathBuf> {
    dirs::data_local_dir()
        .map(|p| p.join("AAPhone/marketplace"))
        .ok_or(WRITE_ERROR)
}

pub fn manual_command() -> Result<String> {
    let path = env::current_exe().map_err(|_| WRITE_ERROR)?;
    let path = path.to_str().ok_or(WRITE_ERROR)?;
    Ok(if cfg!(windows) {
        format!(
            "& '{}' --install-plugin | Out-Host",
            path.replace('\'', "''")
        )
    } else {
        format!("'{}' --install-plugin", path.replace('\'', "'\\''"))
    })
}

#[cfg(target_os = "macos")]
fn bundled_dirs(applications: &Path) -> [PathBuf; 3] {
    [
        "Codex.app/Contents/Resources",
        "ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS",
        "ChatGPT.app/Contents/Resources/codex-cli/bin",
    ]
    .map(|dir| applications.join(dir))
}

// Desktop launchers may have a more limited PATH than a terminal.
async fn codex() -> Result<PathBuf> {
    let path = env::var_os("PATH").unwrap_or_default();
    let dirs = env::split_paths(&path);
    #[cfg(unix)]
    let dirs = dirs.chain([
        PathBuf::from("/opt/homebrew/bin"),
        PathBuf::from("/usr/local/bin"),
    ]);
    #[cfg(target_os = "macos")]
    let dirs = dirs.chain(bundled_dirs(Path::new("/Applications"))).chain(
        dirs::home_dir()
            .into_iter()
            .flat_map(|home| bundled_dirs(&home.join("Applications"))),
    );
    let name = format!("codex{}", env::consts::EXE_SUFFIX);
    if let Some(path) = dirs
        .filter(|dir| dir.is_absolute())
        .map(|dir| dir.join(&name))
        .find(|p| p.is_file())
    {
        return Ok(path);
    }
    #[cfg(windows)]
    {
        // The Store desktop app ships codex.exe without a PATH alias.
        let shell = PathBuf::from(env::var_os("SystemRoot").ok_or(MISSING)?)
            .join("System32/WindowsPowerShell/v1.0/powershell.exe");
        let mut lookup = Command::new(shell);
        lookup.args(["-NoProfile", "-NonInteractive", "-Command",
            "[Console]::OutputEncoding=[Text.Encoding]::UTF8; (Get-AppxPackage -Name OpenAI.Codex | Where-Object PackageFamilyName -eq OpenAI.Codex_2p2nqsd0c76g0).InstallLocation"]);
        if let Ok(bytes) = output(lookup).await {
            let base = PathBuf::from(String::from_utf8_lossy(&bytes).trim());
            let path = base.join("app/resources/codex.exe");
            if path.is_absolute() && path.is_file() {
                return Ok(path);
            }
        }
    }
    Err(MISSING)
}

async fn output(mut cmd: Command) -> Result<Vec<u8>> {
    #[cfg(windows)]
    cmd.creation_flags(0x08000000);
    let result = tokio::time::timeout(
        Duration::from_secs(30),
        cmd.kill_on_drop(true)
            .stdin(Stdio::null())
            .stderr(Stdio::null())
            .output(),
    )
    .await
    .map_err(|_| "Codex did not respond. Try again.")?
    .map_err(|_| CLI_ERROR)?;
    if !result.status.success() {
        return Err(CLI_ERROR);
    }
    Ok(result.stdout)
}

struct Installer {
    cli: PathBuf,
    market: PathBuf,
}

impl Installer {
    fn home(&self) -> Option<PathBuf> {
        #[cfg(test)]
        return Some(self.market.parent()?.join("test-codex"));
        #[cfg(not(test))]
        codex_home()
    }

    async fn run(&self, args: &[&str], with_path: bool) -> Result<Value> {
        let mut cmd = Command::new(&self.cli);
        #[cfg(test)]
        cmd.env("CODEX_HOME", self.home().unwrap());
        cmd.arg("plugin").args(args);
        if with_path {
            cmd.arg(&self.market);
        }
        cmd.arg("--json");
        serde_json::from_slice(&output(cmd).await?).map_err(|_| CLI_ERROR)
    }

    async fn registered(&self) -> Result<bool> {
        let list = self.run(&["marketplace", "list"], false).await?;
        self.matches_market(&list)
    }

    fn matches_market(&self, list: &Value) -> Result<bool> {
        let items = list["marketplaces"].as_array().ok_or(CLI_ERROR)?;
        if let Some(item) = items.iter().find(|item| item["name"] == MARKET) {
            let path = Path::new(item["root"].as_str().ok_or(CONFLICT)?);
            if path != self.market
                && !matches!((path.canonicalize(), self.market.canonicalize()), (Ok(a),Ok(b)) if a == b)
            {
                return Err(CONFLICT);
            }
            return Ok(true);
        }
        Ok(false)
    }

    async fn status(&self) -> Result<Status> {
        let list = self.run(&["list", "-m", MARKET], false).await?;
        let status = self.installed_status(&list)?;
        // Codex can report the right version even if a cached file was deleted.
        if status == Status::Ready
            && self
                .home()
                .and_then(|home| configured_status(&home, &self.market))
                == Some(Status::Update)
        {
            return Ok(Status::Update);
        }
        Ok(status)
    }

    fn installed_status(&self, list: &Value) -> Result<Status> {
        let installed = list["installed"].as_array().ok_or(CLI_ERROR)?;
        let Some(item) = installed.iter().find(|item| item["pluginId"] == ID) else {
            return Ok(Status::Install);
        };
        let root = self.market.join("plugins/aaphone");
        let version = item["version"].as_str().ok_or(CLI_ERROR)?;
        if semver::Version::parse(version).map_err(|_| CLI_ERROR)?
            > semver::Version::parse(VERSION).unwrap()
        {
            return Err("The plugin is newer than this app. Update AAPhone first.");
        }
        if item["version"] != VERSION || !FILES.iter().all(|(name, _)| root.join(name).is_file()) {
            return Ok(Status::Update);
        }
        if item["enabled"] != true {
            return Ok(Status::Enable);
        }
        Ok(Status::Ready)
    }

    async fn check(&self, install: bool) -> Result<Status> {
        let existing = self.registered().await?;
        let status = if existing {
            self.status().await?
        } else {
            Status::Install
        };
        if !install || status == Status::Ready {
            return Ok(status);
        }

        let market = self.market.clone();
        tokio::task::spawn_blocking(move || stage(&market))
            .await
            .map_err(|_| WRITE_ERROR)?
            .map_err(|_| WRITE_ERROR)?;
        if !existing {
            self.run(&["marketplace", "add"], true).await?;
        }
        self.run(&["add", ID], false).await?;
        if self.status().await? != Status::Ready {
            return Err("Open Plugins in Codex and enable AAPhone.");
        }
        Ok(Status::Ready)
    }
}

fn stage(market: &Path) -> io::Result<()> {
    for (name, bytes) in FILES {
        let path = market.join("plugins/aaphone").join(name);
        save(&path, bytes, name.starts_with("bin/"))?;
    }
    save(
        &market.join(MANIFEST),
        include_bytes!("../../.agents/plugins/marketplace.json"),
        false,
    )
}

fn save(path: &Path, data: &[u8], executable: bool) -> io::Result<()> {
    let parent = path.parent().unwrap();
    fs::create_dir_all(parent)?;
    if fs::read(path).is_ok_and(|old| old == data) {
        return Ok(());
    }
    let mut temp = tempfile::NamedTempFile::new_in(parent)?;
    temp.write_all(data)?;
    #[cfg(unix)]
    if executable {
        use std::os::unix::fs::PermissionsExt;
        temp.as_file()
            .set_permissions(fs::Permissions::from_mode(0o755))?;
    }
    #[cfg(windows)]
    let _ = executable;
    temp.persist(path)?;
    Ok(())
}

fn codex_home() -> Option<PathBuf> {
    env::var_os("CODEX_HOME")
        .filter(|v| !v.is_empty())
        .map(PathBuf::from)
        .or_else(|| dirs::home_dir().map(|home| home.join(".codex")))
}

// Leave ambiguous registrations and unfamiliar cache layouts to Codex.
fn configured_status(home: &Path, market: &Path) -> Option<Status> {
    let config = fs::read_to_string(home.join("config.toml"))
        .ok()?
        .parse::<toml::Table>()
        .ok()?;
    let registration = config.get("marketplaces").and_then(|m| m.get(MARKET));
    let plugin = config.get("plugins").and_then(|p| p.get(ID));
    if registration.is_none() && plugin.is_none() {
        return Some(Status::Install);
    }
    let source = registration?;
    if source.get("source_type")?.as_str()? != "local"
        || Path::new(source.get("source")?.as_str()?)
            .canonicalize()
            .ok()?
            != market.canonicalize().ok()?
        || !market.join(MANIFEST).is_file()
    {
        return None;
    }
    let enabled = plugin?.get("enabled")?.as_bool()?;
    let mut versions = fs::read_dir(home.join("plugins/cache/aaphone-local/aaphone")).ok()?;
    let cache = versions.next()?.ok()?.path();
    if versions.next().is_some() || cache.file_name()? != VERSION {
        return None;
    }
    for root in [market.join("plugins/aaphone"), cache] {
        let manifest: Value =
            serde_json::from_slice(&fs::read(root.join(".codex-plugin/plugin.json")).ok()?).ok()?;
        if manifest["name"] != "aaphone" || manifest["version"] != VERSION {
            return None;
        }
        if FILES.iter().any(|(name, _)| !root.join(name).is_file()) {
            return Some(Status::Update);
        }
    }
    Some(if enabled {
        Status::Ready
    } else {
        Status::Enable
    })
}

async fn setup(install: bool) -> Result<Status> {
    if FILES.is_empty() {
        return Err("Install the latest version of AAPhone to get the plugin.");
    }
    let market = market_path()?;
    if !install
        && let Some(status) = codex_home().and_then(|home| configured_status(&home, &market))
    {
        return Ok(status);
    }
    let cli = codex().await?;
    if !install {
        return Installer { cli, market }.check(false).await;
    }
    fs::create_dir_all(&market).map_err(|_| WRITE_ERROR)?;
    let lock = fs::File::create(market.join(".install.lock")).map_err(|_| WRITE_ERROR)?;
    lock.try_lock()
        .map_err(|_| "Installation is already in progress. Check again shortly.")?;
    Installer { cli, market }.check(true).await
}

#[tauri::command]
pub async fn plugin_status() -> Result<Status> {
    setup(false).await
}

#[tauri::command]
pub async fn install_plugin() -> Result<Status> {
    setup(true).await
}

pub fn install_from_terminal() -> i32 {
    match tauri::async_runtime::block_on(setup(true)) {
        Ok(_) => {
            println!("AAPhone {VERSION} is enabled on this computer.");
            0
        }
        Err(message) => {
            println!("{message}");
            1
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn checks_desktop_config_without_running_codex() {
        let temp = tempfile::tempdir().unwrap();
        let home = temp.path();
        let config = home.join("config.toml");
        let market = home.join("local market");
        fs::write(&config, "[plugins").unwrap();
        assert_eq!(configured_status(home, &market), None);
        fs::write(&config, "[plugins.other]\nenabled = true").unwrap();
        assert_eq!(configured_status(home, &market), Some(Status::Install));
        stage(&market).unwrap();
        let cache = home
            .join("plugins/cache/aaphone-local/aaphone")
            .join(VERSION);
        for dir in [market.join("plugins/aaphone"), cache.clone()] {
            fs::create_dir_all(dir.join(".codex-plugin")).unwrap();
            fs::write(
                dir.join(".codex-plugin/plugin.json"),
                include_bytes!("../../plugins/aaphone/.codex-plugin/plugin.json"),
            )
            .unwrap();
            for (name, data) in FILES {
                save(&dir.join(name), data, false).unwrap();
            }
        }
        for (enabled, expected) in [(false, Status::Enable), (true, Status::Ready)] {
            fs::write(
                &config,
                format!(
                    r#"
[marketplaces.aaphone-local]
source_type = "local"
source = '{}'
[plugins."aaphone@aaphone-local"]
enabled = {enabled}
"#,
                    market.display()
                ),
            )
            .unwrap();
            assert_eq!(configured_status(home, &market), Some(expected));
            assert_eq!(configured_status(home, home), None);
        }
        fs::remove_dir_all(cache).unwrap();
        assert_eq!(configured_status(home, &market), None);
    }

    #[tokio::test]
    #[ignore = "requires Codex CLI and AAPHONE_BUNDLED_MCP"]
    async fn install_with_isolated_codex() {
        assert!(!FILES.is_empty());
        let temp = tempfile::tempdir().unwrap();
        fs::create_dir(temp.path().join("test-codex")).unwrap();
        let app = Installer {
            cli: codex().await.unwrap(),
            market: temp.path().join("AAPhone 测试"),
        };
        assert_eq!(app.check(false).await, Ok(Status::Install));
        assert!(!app.market.exists());
        assert_eq!(app.check(true).await, Ok(Status::Ready));
        assert_eq!(
            configured_status(&temp.path().join("test-codex"), &app.market),
            Some(Status::Ready)
        );
        assert_eq!(app.check(true).await, Ok(Status::Ready));
        fs::remove_file(
            app.home()
                .unwrap()
                .join("plugins/cache/aaphone-local/aaphone")
                .join(VERSION)
                .join("assets/logo.svg"),
        )
        .unwrap();
        assert_eq!(app.check(false).await, Ok(Status::Update));
        assert_eq!(app.check(true).await, Ok(Status::Ready));
        fs::remove_file(app.market.join("plugins/aaphone/assets/logo.svg")).unwrap();
        assert_eq!(app.check(false).await, Ok(Status::Update));
        assert_eq!(app.check(true).await, Ok(Status::Ready));
        let other = Installer {
            cli: app.cli,
            market: temp.path().join("other"),
        };
        assert_eq!(other.check(true).await, Err(CONFLICT));
        assert!(!other.market.exists());
    }

    #[test]
    fn respects_existing_registration_and_rejects_unknown_results() {
        let temp = tempfile::tempdir().unwrap();
        let app = Installer {
            cli: PathBuf::new(),
            market: temp.path().join("my market"),
        };
        assert_eq!(app.matches_market(&json!({})), Err(CLI_ERROR));
        assert_eq!(app.matches_market(&json!({"marketplaces":[]})), Ok(false));
        assert_eq!(
            app.matches_market(&json!({"marketplaces":[{"name":MARKET,"root":"somewhere else"}]})),
            Err(CONFLICT)
        );
        assert_eq!(
            app.matches_market(&json!({"marketplaces":[{"name":MARKET,"root":app.market}]})),
            Ok(true)
        );
        assert_eq!(
            app.installed_status(&json!({"installed":[]})),
            Ok(Status::Install)
        );
        let plugin = |version: &str, enabled: bool| {
            app.installed_status(
                &json!({"installed":[{"pluginId":ID, "version":version, "enabled":enabled}]}),
            )
        };
        assert_eq!(plugin("0.0.1", true), Ok(Status::Update));
        assert!(plugin("999.0.0", true).is_err());
        stage(&app.market).unwrap();
        assert_eq!(plugin(VERSION, false), Ok(Status::Enable));
        assert_eq!(plugin(VERSION, true), Ok(Status::Ready));
    }

    #[test]
    fn repeated_install_keeps_unrelated_files() {
        let temp = tempfile::tempdir().unwrap();
        let market = temp.path().join("my market");
        stage(&market).unwrap();
        let other = market.join("other");
        fs::write(&other, b"unrelated").unwrap();
        stage(&market).unwrap();
        assert_eq!(fs::read(other).unwrap(), b"unrelated");
        for (name, data) in FILES {
            assert_eq!(
                fs::read(market.join("plugins/aaphone").join(name)).unwrap(),
                *data
            );
        }
    }
}
