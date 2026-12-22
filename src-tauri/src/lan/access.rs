use super::identity;
use axum::http::{HeaderMap, StatusCode, header};
use std::{
    collections::HashMap,
    net::IpAddr,
    sync::Mutex,
    time::{Duration, Instant},
};
use tokio::sync::Semaphore;
use tokio_util::sync::CancellationToken;
use uuid::Uuid;

const COOKIE: &str = "__Host-aaphone";
const SESSION_SECONDS: u64 = 8 * 60 * 60;
const MAX_SESSIONS: usize = 6;
const WINDOW: Duration = Duration::from_secs(60);
type Reject = StatusCode;

#[derive(Clone)]
pub(super) struct Grant {
    pub cancel: CancellationToken,
    pub expires: Instant,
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
    sessions: HashMap<String, Grant>,
    attempts: Vec<(IpAddr, Instant)>,
}
impl State {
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
    pub fn new(hash: String) -> Self {
        Self {
            state: Mutex::new(State {
                hash,
                epoch: 0,
                sessions: HashMap::new(),
                attempts: vec![],
            }),
            workers: Semaphore::new(2),
        }
    }
    pub fn count(&self) -> usize {
        let mut state = self.state.lock().unwrap();
        state.purge(Instant::now());
        state.sessions.len()
    }
    pub fn replace(&self, hash: String) {
        let mut s = self.state.lock().unwrap();
        s.clear();
        s.hash = hash;
        s.attempts.clear();
    }
    pub fn revoke_all(&self) {
        self.state.lock().unwrap().clear();
    }
    pub async fn login(&self, ip: IpAddr, password: String) -> Result<String, Reject> {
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
        if s.sessions.len() >= MAX_SESSIONS
            && let Some(oldest) = s
                .sessions
                .iter()
                .min_by_key(|(_, g)| g.expires)
                .map(|(k, _)| k.clone())
            && let Some(old) = s.sessions.remove(&oldest)
        {
            old.cancel.cancel();
        }
        let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
        let grant = Grant {
            ip,
            expires: Instant::now() + Duration::from_secs(SESSION_SECONDS),
            cancel: CancellationToken::new(),
        };
        s.sessions.insert(token.clone(), grant);
        Ok(cookie(&token, SESSION_SECONDS))
    }

    pub fn grant(&self, ip: IpAddr, headers: &HeaderMap) -> Result<Grant, Reject> {
        let token = token(headers).ok_or(Reject::UNAUTHORIZED)?;
        let mut s = self.state.lock().unwrap();
        s.purge(Instant::now());
        s.sessions
            .get(token)
            .filter(|g| g.ip == ip)
            .cloned()
            .ok_or(Reject::UNAUTHORIZED)
    }

    pub fn logout(&self, ip: IpAddr, headers: &HeaderMap) -> String {
        let mut s = self.state.lock().unwrap();
        if let Some(t) = token(headers)
            && s.sessions.get(t).is_some_and(|g| g.ip == ip)
            && let Some(g) = s.sessions.remove(t)
        {
            g.cancel.cancel();
        }
        cookie("", 0)
    }
}

fn cookie(token: &str, seconds: u64) -> String {
    format!("{COOKIE}={token}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age={seconds}")
}
fn token(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::COOKIE)?
        .to_str()
        .ok()?
        .split(';')
        .filter_map(|c| c.trim().split_once('='))
        .find(|(name, _)| *name == COOKIE)
        .map(|(_, value)| value)
}

#[cfg(test)]
mod tests {
    use super::super::identity::Profile;
    use super::*;

    #[test]
    fn login_throttle_has_per_ip_and_total_bounds() {
        let a = Access::new("test".into());
        let mut s = a.state.lock().unwrap();
        let ip = "192.168.3.2".parse().unwrap();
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
        let access = Access::new(p.hash);
        let ip = "192.168.3.1".parse()?;
        let mut h = HeaderMap::new();
        assert!(access.grant(ip, &h).is_err());
        let c = access.login(ip, p.generated.unwrap()).await.unwrap();
        assert!(c.contains("Secure; HttpOnly; SameSite=Strict"));
        h.insert(header::COOKIE, c.split(';').next().unwrap().parse()?);
        let g = access.grant(ip, &h).unwrap();
        assert!(access.grant("192.168.3.2".parse()?, &h).is_err());
        access.replace("changed".into());
        assert!(g.cancel.is_cancelled());
        assert!(access.grant(ip, &h).is_err());
        Ok(())
    }
}
