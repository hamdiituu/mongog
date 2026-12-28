//! Secrets at rest: AES-256-GCM ciphertext in SQLite under one random key that
//! lives in the operating system's credential store. If that store is missing
//! the vault refuses to save; it never falls back to plaintext.
mod electron;

use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use aes_gcm::aead::{Aead, Payload};
use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;

use crate::error::{AppError, Category, Result};
use crate::storage::Database;

const ENVELOPE: &[u8] = b"mongog:v2:aes256gcm\0";
const NONCE_BYTES: usize = 12;
const KEY_BYTES: usize = 32;

/// Holds the vault key outside the database.
pub trait KeyStore: Send + Sync {
    fn load(&self) -> Result<Option<String>, String>;
    fn save(&self, key: &str) -> Result<(), String>;
    /// Decrypt a secret that the Electron version saved under `name`.
    fn electron_secret(&self, _name: &str, _blob: &[u8]) -> Result<String, String> {
        Err("it was saved by an earlier version of MongoG".into())
    }
}

/// macOS Keychain, Windows Credential Manager or the Linux Secret Service.
pub struct OsKeyStore {
    /// The data folder, which the Electron version used too.
    pub directory: PathBuf,
}

impl OsKeyStore {
    fn entry() -> Result<keyring::Entry, String> {
        keyring::Entry::new("com.mongog.desktop.vault", "vault-key").map_err(|error| error.to_string())
    }
}

impl KeyStore for OsKeyStore {
    fn load(&self) -> Result<Option<String>, String> {
        match Self::entry()?.get_password() {
            Ok(key) => Ok(Some(key)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(error) => Err(error.to_string()),
        }
    }

    fn save(&self, key: &str) -> Result<(), String> {
        Self::entry()?.set_password(key).map_err(|error| error.to_string())
    }

    fn electron_secret(&self, name: &str, blob: &[u8]) -> Result<String, String> {
        electron::decrypt(&self.directory, name, blob)
    }
}

pub struct SecretVault {
    db: Arc<Database>,
    store: Box<dyn KeyStore>,
    cipher: Mutex<Option<Aes256Gcm>>,
}

fn failure(action: &str, reason: impl std::fmt::Display) -> AppError {
    AppError::new(Category::SecureStorageFailure, format!("Failed to {action} secret: {reason}"))
}

fn random<const N: usize>() -> Result<[u8; N], String> {
    let mut bytes = [0; N];
    getrandom::fill(&mut bytes).map_err(|error| error.to_string())?;
    Ok(bytes)
}

impl SecretVault {
    pub fn new(db: Arc<Database>, store: Box<dyn KeyStore>) -> Self {
        Self { db, store, cipher: Mutex::new(None) }
    }

    /// `create` allows a first key to be generated; reading never creates one.
    fn cipher(&self, create: bool) -> Result<Aes256Gcm, String> {
        let mut cached = self.cipher.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
        if let Some(cipher) = cached.as_ref() {
            return Ok(cipher.clone());
        }
        let key = match self.store.load()? {
            Some(text) => BASE64.decode(text).map_err(|_| "the stored vault key is malformed")?,
            None if create => {
                let key = random::<KEY_BYTES>()?;
                self.store.save(&BASE64.encode(key))?;
                key.to_vec()
            }
            None => return Err("the vault key is missing from the system credential store".into()),
        };
        let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "the stored vault key is malformed")?;
        *cached = Some(cipher.clone());
        Ok(cipher)
    }

    pub fn set(&self, key: &str, plaintext: &str) -> Result<()> {
        let encrypt = || -> Result<Vec<u8>, String> {
            let nonce = random::<NONCE_BYTES>()?;
            let payload = Payload { msg: plaintext.as_bytes(), aad: key.as_bytes() };
            let sealed = self.cipher(true)?.encrypt(&Nonce::from(nonce), payload).map_err(|error| error.to_string())?;
            Ok([ENVELOPE, &nonce, &sealed].concat())
        };
        self.db.save_secret_blob(key, &encrypt().map_err(|reason| failure("encrypt", reason))?)
    }

    pub fn get(&self, key: &str) -> Result<Option<String>> {
        let Some(blob) = self.db.secret_blob(key)? else { return Ok(None) };
        let Some(rest) = blob.strip_prefix(ENVELOPE) else { return self.take_over(key, &blob).map(Some) };
        let decrypt = || -> Result<String, String> {
            let (nonce, sealed) = rest.split_first_chunk::<NONCE_BYTES>().ok_or("the stored value is malformed")?;
            let payload = Payload { msg: sealed, aad: key.as_bytes() };
            let plain = self
                .cipher(false)?
                .decrypt(&Nonce::from(*nonce), payload)
                .map_err(|_| "the stored value does not match the vault key")?;
            String::from_utf8(plain).map_err(|_| "the stored value is not text".into())
        };
        decrypt().map(Some).map_err(|reason| failure("decrypt", reason))
    }

    /// Read a secret of the Electron version and store it for this one.
    fn take_over(&self, key: &str, blob: &[u8]) -> Result<String> {
        let plaintext = self.store.electron_secret(key, blob).map_err(|reason| {
            failure("decrypt", reason)
                .with_hint("Enter the password of this connection again to store it for this version.")
        })?;
        // It can be read again next time if it cannot be stored now.
        let _ = self.set(key, &plaintext);
        Ok(plaintext)
    }

    pub fn clear(&self, key: &str) -> Result<()> {
        self.db.remove_secret_blob(key)
    }
}

#[cfg(test)]
pub mod tests {
    use super::*;

    #[derive(Default, Clone)]
    pub struct MemoryStore(Arc<Mutex<Option<String>>>);

    impl KeyStore for MemoryStore {
        fn load(&self) -> Result<Option<String>, String> {
            Ok(self.0.lock().unwrap().clone())
        }
        fn save(&self, key: &str) -> Result<(), String> {
            *self.0.lock().unwrap() = Some(key.into());
            Ok(())
        }
    }

    struct Unavailable;

    impl KeyStore for Unavailable {
        fn load(&self) -> Result<Option<String>, String> {
            Err("no credential store".into())
        }
        fn save(&self, _: &str) -> Result<(), String> {
            Err("no credential store".into())
        }
    }

    fn database() -> (tempfile::TempDir, Arc<Database>) {
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Database::open(&dir.path().join("v.db")).unwrap());
        (dir, db)
    }

    #[test]
    fn round_trips_without_writing_plaintext() {
        let (_dir, db) = database();
        let store = MemoryStore::default();
        SecretVault::new(db.clone(), Box::new(store.clone())).set("conn:1", "hunter2").unwrap();
        let blob = db.secret_blob("conn:1").unwrap().unwrap();
        assert!(!blob.windows(7).any(|window| window == b"hunter2"));
        let reopened = SecretVault::new(db.clone(), Box::new(store));
        assert_eq!(reopened.get("conn:1").unwrap().as_deref(), Some("hunter2"));
        db.save_secret_blob("conn:2", &blob).unwrap();
        assert!(reopened.get("conn:2").is_err(), "a blob must not decrypt under another key name");
        reopened.clear("conn:1").unwrap();
        assert_eq!(reopened.get("conn:1").unwrap(), None);
    }

    #[test]
    fn fails_closed_without_a_credential_store() {
        let (_dir, db) = database();
        let vault = SecretVault::new(db.clone(), Box::new(Unavailable));
        assert_eq!(vault.set("conn:1", "hunter2").unwrap_err().category, Category::SecureStorageFailure);
        assert_eq!(db.secret_blob("conn:1").unwrap(), None);
    }

    /// A store whose Electron secrets are readable unless they say `broken`.
    #[derive(Default)]
    struct WithElectron(MemoryStore);

    impl KeyStore for WithElectron {
        fn load(&self) -> Result<Option<String>, String> {
            self.0.load()
        }
        fn save(&self, key: &str) -> Result<(), String> {
            self.0.save(key)
        }
        fn electron_secret(&self, _: &str, blob: &[u8]) -> Result<String, String> {
            if blob == b"broken" { Err("no key".into()) } else { Ok("hunter2".into()) }
        }
    }

    #[test]
    fn takes_over_electron_secrets_once() {
        let (_dir, db) = database();
        db.save_secret_blob("conn:1", b"mongog:v1:async\0blob").unwrap();
        let vault = SecretVault::new(db.clone(), Box::new(WithElectron::default()));
        assert_eq!(vault.get("conn:1").unwrap().as_deref(), Some("hunter2"));
        assert!(db.secret_blob("conn:1").unwrap().unwrap().starts_with(ENVELOPE));
        assert_eq!(vault.get("conn:1").unwrap().as_deref(), Some("hunter2"));
    }

    #[test]
    fn asks_again_for_electron_secrets_it_cannot_read() {
        let (_dir, db) = database();
        db.save_secret_blob("conn:1", b"broken").unwrap();
        let error = SecretVault::new(db.clone(), Box::new(WithElectron::default())).get("conn:1").unwrap_err();
        assert_eq!(error.category, Category::SecureStorageFailure);
        assert!(error.hint.unwrap().contains("password of this connection again"));
        assert_eq!(db.secret_blob("conn:1").unwrap().unwrap(), b"broken", "it may be readable later");
    }
}
