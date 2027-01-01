use super::identity::{self, Profile};
use axum::http::{HeaderMap, StatusCode, header};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::Mutex,
    time::{Duration, Instant},
};
use time::OffsetDateTime;
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const COOKIE: &str = "__Host-aaphone";
const SESSION_SECONDS: u64 = 8 * 60 * 60;
const REMEMBER_SECONDS: u64 = 30 * 24 * 60 * 60;
const FILE: &str = if cfg!(windows) {
    "lan-browsers.dpapi"
} else {
    "lan-browsers.secure"
};
type TokenId = [u8; 32];
fn digest(raw: &str) -> TokenId {
    Sha256::digest(raw.as_bytes()).into()
}

#[derive(Serialize, Deserialize)]
struct Remembered {
    scope: String,
    entries: Vec<Record>,
}
#[derive(Serialize, Deserialize)]
struct Record {
    id: TokenId,
    ip: IpAddr,
    until: i64,
}

const MAX_SESSIONS: usize = 6;
const WINDOW: Duration = Duration::from_secs(60);
type Reject = StatusCode;

#[derive(Clone)]
pub(super) struct Grant {
    pub cancel: CancellationToken,
    pub expires: Instant,
    remembered_until: Option<i64>,
    ip: IpAddr,
}
impl Grant {
    pub async fn ended(&self) {
        tokio::select! {
            _=self.cancel.cancelled()=>{},
            _=tokio::time::sleep_until(self.expires.into())=>{}
        }
    }
}

struct State {
    hash: String,
    epoch: u64,
    sessions: HashMap<TokenId, Grant>,
    file: PathBuf,
    scope: String,
    attempts: Vec<(IpAddr, Instant)>,
}
impl State {
    fn save(&self) -> anyhow::Result<()> {
        let entries = self
            .sessions
            .iter()
            .filter_map(|(&id, g)| {
                Some(Record {
                    id,
                    ip: g.ip,
                    until: g.remembered_until?,
                })
            })
            .collect();
        identity::write_private(
            &self.file,
            &Remembered {
                scope: self.scope.clone(),
                entries,
            },
        )
    }
    fn restore(&mut self) {
        // A missing or unreadable browser list must never grant access or block
        // password login. Only the encrypted token digests survive restart.
        let Ok(Some(list)) = identity::read_private::<Remembered>(&self.file) else {
            return;
        };
        if self.scope.is_empty() || list.scope != self.scope || list.entries.len() > MAX_SESSIONS {
            return;
        }
        let now = OffsetDateTime::now_utc().unix_timestamp();
        for Record { id, ip, until } in list.entries {
            let remaining = until.saturating_sub(now);
            if !(1..=REMEMBER_SECONDS as i64).contains(&remaining) {
                continue;
            }
            self.sessions.insert(
                id,
                Grant {
                    ip,
                    expires: Instant::now() + Duration::from_secs(remaining as u64),
                    remembered_until: Some(until),
                    cancel: CancellationToken::new(),
                },
            );
        }
    }

    fn clear(&mut self) {
        self.epoch = self.epoch.wrapping_add(1);
        for (_, g) in self.sessions.drain() {
            g.cancel.cancel();
        }
    }
    fn purge(&mut self, now: Instant) {
        self.sessions.retain(|_, g| {
            if now >= g.expires {
                g.cancel.cancel();
                false
            } else {
                true
            }
        });
        self.attempts
            .retain(|(_, time)| now.duration_since(*time) < WINDOW);
    }
    fn attempt(&mut self, ip: IpAddr, now: Instant) -> bool {
        self.purge(now);
        if self.attempts.len() >= 32 || self.attempts.iter().filter(|(a, _)| *a == ip).count() >= 6
        {
            return false;
        }
        self.attempts.push((ip, now));
        true
    }
}

pub(super) struct Access {
    state: Mutex<State>,
    workers: Semaphore,
}

impl Access {
    pub fn new(profile: &Profile, dir: &Path) -> Self {
        let mut state = State {
            hash: profile.hash.clone(),
            scope: profile.remember_scope.clone(),
            file: dir.join(FILE),
            epoch: 0,
            sessions: HashMap::new(),
            attempts: vec![],
        };
        state.restore();
        Self {
            state: Mutex::new(state),
            workers: Semaphore::new(2),
        }
    }
    pub fn count(&self) -> usize {
        let mut state = self.state.lock().unwrap();
        state.purge(Instant::now());
        state.sessions.len()
    }
    pub fn replace(&self, profile: &Profile) {
        let mut s = self.state.lock().unwrap();
        s.clear();
        s.hash = profile.hash.clone();
        s.scope = profile.remember_scope.clone();
        s.attempts.clear();
    }
    pub fn revoke_all(&self) -> anyhow::Result<()> {
        let mut s = self.state.lock().unwrap();
        s.clear();
        s.save()
    }
    pub async fn login(
        &self,
        ip: IpAddr,
        password: String,
        remember: bool,
    ) -> Result<String, Reject> {
        if password.is_empty() || password.len() > 128 {
            return Err(Reject::UNAUTHORIZED);
        }
        let _permit = self
            .workers
            .try_acquire()
            .map_err(|_| Reject::TOO_MANY_REQUESTS)?;
        let (hash, epoch) = {
            let mut s = self.state.lock().unwrap();
            if !s.attempt(ip, Instant::now()) {
                return Err(Reject::TOO_MANY_REQUESTS);
            }
            (s.hash.clone(), s.epoch)
        };
        let verified = tokio::task::spawn_blocking(move || identity::verify(&hash, &password))
            .await
            .map_err(|_| Reject::SERVICE_UNAVAILABLE)?;
        let mut s = self.state.lock().unwrap();
        if !verified || s.epoch != epoch {
            return Err(Reject::UNAUTHORIZED);
        }
        s.attempts.retain(|(a, _)| *a != ip);
        let mut persist = remember;
        if s.sessions.len() >= MAX_SESSIONS
            && let Some(oldest) = s
                .sessions
                .iter()
                .min_by_key(|(_, g)| g.expires)
                .map(|(k, _)| *k)
            && let Some(old) = s.sessions.remove(&oldest)
        {
            persist |= old.remembered_until.is_some();
            old.cancel.cancel();
        }
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let seconds = if remember {
            REMEMBER_SECONDS
        } else {
            SESSION_SECONDS
        };
        let grant = Grant {
            ip,
            expires: Instant::now() + Duration::from_secs(seconds),
            remembered_until: remember
                .then(|| OffsetDateTime::now_utc().unix_timestamp() + seconds as i64),
            cancel: CancellationToken::new(),
        };
        let id = digest(&token);
        s.sessions.insert(id, grant);
        if persist && s.save().is_err() {
            s.sessions.remove(&id);
            return Err(Reject::SERVICE_UNAVAILABLE);
        }
        Ok(cookie(&token, remember.then_some(seconds)))
    }

    pub fn grant(&self, ip: IpAddr, headers: &HeaderMap) -> Result<Grant, Reject> {
        let token = token(headers).ok_or(Reject::UNAUTHORIZED)?;
        let mut s = self.state.lock().unwrap();
        s.purge(Instant::now());
        s.sessions
            .get(&token)
            .filter(|g| g.ip == ip)
            .cloned()
            .ok_or(Reject::UNAUTHORIZED)
    }

    pub fn logout(&self, ip: IpAddr, headers: &HeaderMap) -> Result<String, Reject> {
        let mut s = self.state.lock().unwrap();
        if let Some(t) = token(headers)
            && s.sessions.get(&t).is_some_and(|g| g.ip == ip)
            && let Some(g) = s.sessions.remove(&t)
        {
            g.cancel.cancel();
            if g.remembered_until.is_some() {
                s.save().map_err(|_| Reject::SERVICE_UNAVAILABLE)?;
            }
        }
        Ok(cookie("", Some(0)))
    }
}

fn cookie(token: &str, seconds: Option<u64>) -> String {
    let max_age = seconds.map_or_else(String::new, |n| format!("; Max-Age={n}"));
    format!("{COOKIE}={token}; Path=/; Secure; HttpOnly; SameSite=Strict{max_age}")
}
fn token(headers: &HeaderMap) -> Option<TokenId> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .filter_map(|c| c.trim().split_once('='))
        .find(|(name, _)| *name == COOKIE)
        .map(|(_, value)| value)
        .filter(|value| value.len() == 64 && value.bytes().all(|c| c.is_ascii_hexdigit()))
        .map(digest)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn login_throttle_has_per_ip_and_total_bounds() {
        let dir = tempfile::tempdir().unwrap();
        let a = Access::new(&Profile::default(), dir.path());
        let mut s = a.state.lock().unwrap();
        let ip = "192.168.77.2".parse().unwrap();
        let t = Instant::now();
        for _ in 0..6 {
            assert!(s.attempt(ip, t));
        }
        assert!(!s.attempt(ip, t));
        for i in 3..29 {
            assert!(s.attempt(IpAddr::from([192, 168, 3, i]), t));
        }
        assert!(!s.attempt(IpAddr::from([192, 168, 3, 31]), t));
        assert!(s.attempt(ip, t + WINDOW));
    }

    #[tokio::test]
    async fn secure_sessions_are_bound_and_revocable() -> anyhow::Result<()> {
        let mut p = Profile::default();
        p.password(None)?;
        let dir = tempfile::tempdir()?;
        let access = Access::new(&p, dir.path());
        let ip = "192.168.77.1".parse()?;
        let mut h = HeaderMap::new();
        assert!(access.grant(ip, &h).is_err());
        let c = access
            .login(ip, p.generated.clone().unwrap(), false)
            .await
            .unwrap();
        assert!(c.contains("Secure; HttpOnly; SameSite=Strict"));
        h.insert(header::COOKIE, c.split(';').next().unwrap().parse()?);
        let g = access.grant(ip, &h).unwrap();
        assert!(access.grant("192.168.77.2".parse()?, &h).is_err());
        p.password(None)?;
        access.replace(&p);
        assert!(g.cancel.is_cancelled());
        assert!(access.grant(ip, &h).is_err());
        Ok(())
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn only_opted_in_browsers_survive_a_restart() -> anyhow::Result<()> {
        let dir = tempfile::tempdir()?;
        let network = super::super::Network {
            ip: "192.168.4.1".parse()?,
            prefix: 24,
        };
        let mut profile = Profile::default();
        profile.prepare(Some(network), &[network.ip])?;
        profile.enabled = true;
        profile.save(dir.path())?;
        let secret = profile.generated.clone().unwrap();
        let ip = "192.168.4.3".parse()?;
        let headers = |cookie: &str| {
            let mut h = HeaderMap::new();
            h.insert(
                header::COOKIE,
                cookie.split(';').next().unwrap().parse().unwrap(),
            );
            h
        };
        let access = Access::new(&profile, dir.path());
        let c = access.login(ip, secret.clone(), true).await.unwrap();
        let ephemeral = access.login(ip, secret.clone(), false).await.unwrap();
        assert!(c.contains("Secure; HttpOnly; SameSite=Strict; Max-Age=2592000"));
        assert!(!ephemeral.contains("Max-Age"));
        let remembered = headers(&c);
        let raw = c.split(';').next().unwrap().split_once('=').unwrap().1;
        let path = dir.path().join(FILE);
        let encrypted = std::fs::read(&path)?;
        for value in [
            secret.as_bytes(),
            raw.as_bytes(),
            profile.remember_scope.as_bytes(),
        ] {
            assert!(!encrypted.windows(value.len()).any(|w| w == value));
        }
        let mut list = identity::read_private::<Remembered>(&path)?.unwrap();
        assert_eq!(list.entries.len(), 1);
        assert!(list.entries[0].id == digest(raw));
        drop(access);

        let mut restored = Profile::load(dir.path())?;
        restored.prepare(Some(network), &[network.ip])?;
        let access = Access::new(&restored, dir.path());
        assert_eq!(access.count(), 1);
        assert!(access.grant(ip, &headers(&ephemeral)).is_err());
        assert!(access.grant("192.168.4.4".parse()?, &remembered).is_err());
        let grant = access.grant(ip, &remembered).unwrap();
        assert!(
            access
                .logout(ip, &remembered)
                .unwrap()
                .contains("Max-Age=0")
        );
        assert!(grant.cancel.is_cancelled());
        assert_eq!(Access::new(&restored, dir.path()).count(), 0);
        std::fs::write(&path, &encrypted)?;
        let access = Access::new(&restored, dir.path());
        let grant = access.grant(ip, &remembered).unwrap();
        access.revoke_all()?;
        assert!(grant.cancel.is_cancelled());
        assert_eq!(Access::new(&restored, dir.path()).count(), 0);

        std::fs::write(&path, &encrypted)?;
        let mut disabled = restored.clone();
        disabled.enabled = false;
        disabled.prepare(Some(network), &[network.ip])?;
        assert_eq!(Access::new(&disabled, dir.path()).count(), 0);
        let mut rotated = restored.clone();
        rotated.password(None)?;
        assert_eq!(Access::new(&rotated, dir.path()).count(), 0);
        let mut moved = restored.clone();
        let moved_ip: std::net::Ipv4Addr = "192.168.4.7".parse()?;
        moved.prepare(
            Some(super::super::Network {
                ip: moved_ip,
                ..network
            }),
            &[moved_ip],
        )?;
        assert_eq!(Access::new(&moved, dir.path()).count(), 0);
        list.entries[0].until = OffsetDateTime::now_utc().unix_timestamp() - 1;
        identity::write_private(&path, &list)?;
        assert_eq!(Access::new(&restored, dir.path()).count(), 0);
        std::fs::write(&path, b"corrupt")?;
        assert_eq!(Access::new(&restored, dir.path()).count(), 0);
        Ok(())
    }
}
