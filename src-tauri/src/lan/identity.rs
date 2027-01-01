use super::Network;
use anyhow::{Context, Result, ensure};
use argon2::{Argon2, PasswordHash, PasswordHasher, PasswordVerifier, password_hash::SaltString};
use rcgen::{CertificateParams, DistinguishedName, DnType, ExtendedKeyUsagePurpose, KeyPair};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{io::Write, net::Ipv4Addr, path::Path, sync::Arc};
use time::{Duration, OffsetDateTime};
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        ServerConfig,
        pki_types::{CertificateDer, PrivatePkcs8KeyDer},
    },
};
use uuid::Uuid;

const FILE: &str = if cfg!(windows) {
    "lan.dpapi"
} else {
    "lan.secure"
};

// The OS protects this record as a unit for the current user.
// Only generated passwords are recoverable. User-chosen ones are stored as an Argon2id hash.
#[derive(Default, Serialize, Deserialize, Clone)]
pub(super) struct Profile {
    pub enabled: bool,
    /// Persistent STUN / public UDP switch controlled from the desktop LAN dialog.
    #[serde(default)]
    pub public_udp: bool,
    /// Rotated when a new share or password invalidates previously remembered browsers.
    #[serde(default)]
    pub remember_scope: String,
    /// `None` listens on all IPv4 addresses (0.0.0.0); `Some` restricts to one subnet.
    pub network: Option<Network>,
    /// True only when the user explicitly chose a single subnet after all-IP support was added.
    #[serde(default)]
    pub restrict_network: bool,
    #[serde(default)]
    pub cert_ips: Vec<Ipv4Addr>,
    pub target: String,
    pub model: String,
    pub hash: String,
    pub generated: Option<String>,
    pub certificate: Vec<u8>,
    pub(super) key: Vec<u8>,
    pub(super) renew_at: i64,
}

pub(super) fn verify(hash: &str, supplied: &str) -> bool {
    PasswordHash::new(hash).is_ok_and(|parsed| {
        Argon2::default()
            .verify_password(supplied.as_bytes(), &parsed)
            .is_ok()
    })
}

pub(super) fn read_private<T: serde::de::DeserializeOwned>(path: &Path) -> Result<Option<T>> {
    if !path.try_exists()? {
        return Ok(None);
    }
    ensure!(
        std::fs::metadata(path)?.len() <= 65536,
        "Invalid LAN configuration file."
    );
    let plain = protect(path, std::fs::read(path)?, false)
        .context("Could not read this user's LAN credentials.")?;
    Ok(Some(serde_json::from_slice(&plain)?))
}

pub(super) fn write_private(path: &Path, record: &impl Serialize) -> Result<()> {
    let bytes = protect(path, serde_json::to_vec(record)?, true)?;
    let mut file =
        tempfile::NamedTempFile::new_in(path.parent().context("Invalid LAN configuration path.")?)?;
    file.write_all(&bytes)?;
    file.as_file().sync_all()?;
    file.persist(path).context("Could not save LAN settings.")?;
    Ok(())
}

impl Profile {
    pub fn load(dir: &Path) -> Result<Self> {
        Ok(read_private(&dir.join(FILE))?.unwrap_or_default())
    }

    pub fn save(&self, dir: &Path) -> Result<()> {
        write_private(&dir.join(FILE), self)
    }

    pub fn password(&mut self, custom: Option<String>) -> Result<()> {
        let secret = match custom {
            Some(ref value) => {
                ensure!(
                    value.trim() == value
                        && value.chars().count() >= 12
                        && value.len() <= 128
                        && !value.chars().any(char::is_control),
                    "Use at least 12 characters and at most 128 bytes, without leading or trailing spaces."
                );
                value.clone()
            }
            None => {
                // Two independent random fragments avoid the fixed UUID version and variant bits.
                let a = Uuid::new_v4().simple().to_string();
                let b = Uuid::new_v4().simple().to_string();
                format!("{}-{}-{}-{}", &a[..6], &a[6..12], &b[..6], &b[6..12])
            }
        };
        let salt = SaltString::encode_b64(Uuid::new_v4().as_bytes())
            .map_err(|_| anyhow::anyhow!("Could not generate a random salt."))?;
        self.hash = Argon2::default()
            .hash_password(secret.as_bytes(), &salt)
            .map_err(|_| anyhow::anyhow!("Could not save the password securely."))?
            .to_string();
        self.generated = custom.is_none().then_some(secret);
        self.remember_scope = Uuid::new_v4().to_string();
        Ok(())
    }

    pub fn prepare(&mut self, network: Option<Network>, available_ips: &[Ipv4Addr]) -> Result<()> {
        if self.hash.is_empty() {
            self.password(None)?;
        }
        let migrating_to_all =
            self.enabled && !self.restrict_network && self.network.is_some() && network.is_none();
        if !self.enabled
            || self.remember_scope.is_empty()
            || (self.network != network && !migrating_to_all)
        {
            self.remember_scope = Uuid::new_v4().to_string();
        }
        let mut san_ips: Vec<Ipv4Addr> = match network {
            Some(net) => vec![net.ip],
            None => available_ips.to_vec(),
        };
        san_ips.sort();
        san_ips.dedup();
        let now = OffsetDateTime::now_utc();
        let missing_san = network.is_none() && san_ips.iter().any(|ip| !self.cert_ips.contains(ip));
        if self.certificate.is_empty()
            || self.network != network
            || missing_san
            || now.unix_timestamp() >= self.renew_at
        {
            let mut names: Vec<String> = san_ips.iter().map(ToString::to_string).collect();
            names.push("localhost".into());
            names.push("127.0.0.1".into());
            let mut params = CertificateParams::new(names)?;
            params.distinguished_name = DistinguishedName::new();
            params
                .distinguished_name
                .push(DnType::CommonName, "AAPhone LAN");
            params.not_before = now - Duration::hours(1);
            params.not_after = now + Duration::days(180);
            params.extended_key_usages = vec![ExtendedKeyUsagePurpose::ServerAuth];
            let signing_key = KeyPair::generate()?;
            let cert = params.self_signed(&signing_key)?;
            self.key = signing_key.serialize_der();
            self.certificate = cert.der().to_vec();
            self.cert_ips = san_ips;
            self.renew_at = (now + Duration::days(165)).unix_timestamp();
        }
        self.network = network;
        self.restrict_network = network.is_some();
        Ok(())
    }

    pub fn fingerprint(&self) -> String {
        if self.certificate.is_empty() {
            return String::new();
        }
        Sha256::digest(&self.certificate)
            .iter()
            .map(|byte| format!("{byte:02X}"))
            .collect::<Vec<_>>()
            .join(":")
    }

    pub fn tls(&self) -> Result<TlsAcceptor> {
        let provider = tokio_rustls::rustls::crypto::aws_lc_rs::default_provider();
        let config = ServerConfig::builder_with_provider(Arc::new(provider))
            .with_safe_default_protocol_versions()?
            .with_no_client_auth()
            .with_single_cert(
                vec![CertificateDer::from(self.certificate.clone())],
                PrivatePkcs8KeyDer::from(self.key.clone()).into(),
            )?;
        Ok(TlsAcceptor::from(Arc::new(config)))
    }
}

#[cfg(windows)]
fn protect(_: &Path, mut data: Vec<u8>, encrypt: bool) -> Result<Vec<u8>> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::{
        Foundation::LocalFree,
        Security::Cryptography::{
            CRYPT_INTEGER_BLOB, CRYPTPROTECT_UI_FORBIDDEN, CryptProtectData, CryptUnprotectData,
        },
    };
    let input = CRYPT_INTEGER_BLOB {
        cbData: data.len().try_into()?,
        pbData: data.as_mut_ptr(),
    };
    let mut out = CRYPT_INTEGER_BLOB::default();
    // SAFETY: input borrows the live Vec for the call. DPAPI owns the returned buffer
    // until LocalFree, which is called exactly once after copying it.
    unsafe {
        let flags = CRYPTPROTECT_UI_FORBIDDEN;
        let ok = if encrypt {
            CryptProtectData(&input, null(), null(), null(), null(), flags, &mut out)
        } else {
            CryptUnprotectData(&input, null_mut(), null(), null(), null(), flags, &mut out)
        };
        if ok == 0 {
            return Err(std::io::Error::last_os_error().into());
        }
        ensure!(!out.pbData.is_null(), "Windows did not return credentials.");
        let result = std::slice::from_raw_parts(out.pbData, out.cbData as usize).to_vec();
        LocalFree(out.pbData.cast());
        Ok(result)
    }
}

#[cfg(not(windows))]
fn protect(path: &Path, data: Vec<u8>, encrypt: bool) -> Result<Vec<u8>> {
    // The disk file is only a marker. Never fall back to plaintext on a
    // locked keychain or a desktop without a Secret Service provider.
    let parent = path
        .parent()
        .context("Invalid LAN configuration path.")?
        .canonicalize()?;
    let id = parent.join(
        path.file_name()
            .context("Invalid LAN configuration file name.")?,
    );
    let account = Sha256::digest(id.as_os_str().as_encoded_bytes())
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect::<Vec<_>>()
        .join("");
    let entry = keyring::Entry::new("dev.aaphone.desktop", &account)?;
    secret_record(&entry, data, encrypt)
}

#[cfg(not(windows))]
fn secret_record(entry: &keyring::Entry, data: Vec<u8>, encrypt: bool) -> Result<Vec<u8>> {
    const MARKER: &[u8] = b"AAPhone OS credential v1";
    if encrypt {
        entry.set_secret(&data).context(
            "Could not save credentials. Unlock the system keychain or enable Secret Service.",
        )?;
        Ok(MARKER.to_vec())
    } else {
        ensure!(data == MARKER, "Invalid LAN credential marker.");
        Ok(entry
            .get_secret()
            .context("Unlock the system keychain or enable Secret Service.")?)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    #[cfg(not(windows))]
    fn unix_files_contain_only_a_marker() -> Result<()> {
        let entry =
            keyring::Entry::new_with_credential(Box::<keyring::mock::MockCredential>::default());
        let secret = b"synthetic-profile".to_vec();
        let marker = secret_record(&entry, secret.clone(), true)?;
        assert_ne!(marker, secret);
        assert!(secret_record(&entry, Vec::new(), false).is_err());
        assert_eq!(secret_record(&entry, marker, false)?, secret);
        Ok(())
    }

    #[test]
    fn generated_and_custom_passwords_can_be_rotated() -> Result<()> {
        let mut p = Profile::default();
        p.password(None)?;
        let initial = p.generated.clone().unwrap();
        assert!(verify(&p.hash, &initial));
        assert!(p.password(Some("short".into())).is_err());
        p.password(Some("local-test-passphrase".into()))?;
        assert!(p.generated.is_none());
        assert!(!verify(&p.hash, &initial));
        assert!(verify(&p.hash, "local-test-passphrase"));
        Ok(())
    }

    #[test]
    #[cfg(windows)]
    fn saved_profile_protects_the_key_and_credentials() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let mut p = Profile::default();
        let ip: Ipv4Addr = "192.168.2.5".parse()?;
        p.prepare(Some(Network { ip, prefix: 24 }), &[ip])?;
        p.save(dir.path())?;
        let file = std::fs::read(dir.path().join(FILE))?;
        for plain in [
            p.key.as_slice(),
            p.generated.as_deref().unwrap().as_bytes(),
            p.hash.as_bytes(),
        ] {
            assert!(!file.windows(plain.len()).any(|w| w == plain));
        }
        let restored = Profile::load(dir.path())?;
        assert_eq!(p.fingerprint(), restored.fingerprint());
        assert!(restored.tls().is_ok());
        assert!(p.generated == restored.generated);
        Ok(())
    }
}
