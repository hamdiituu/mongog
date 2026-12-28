//! Secrets at rest: AES-256-GCM ciphertext in SQLite under one random key that
//! lives in the operating system's credential store. If that store is missing
//! the vault refuses to save; it never falls back to plaintext.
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
}

/// macOS Keychain, Windows Credential Manager or the Linux Secret Service.
pub struct OsKeyStore;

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
            let sealed =
                self.cipher(true)?.encrypt(&Nonce::from(nonce), payload).map_err(|error| error.to_string())?;
            Ok([ENVELOPE, &nonce, &sealed].concat())
        };
        self.db.save_secret_blob(key, &encrypt().map_err(|reason| failure("encrypt", reason))?)
    }

    pub fn get(&self, key: &str) -> Result<Option<String>> {
        let Some(blob) = self.db.secret_blob(key)? else { return Ok(None) };
        let Some((nonce, sealed)) = blob.strip_prefix(ENVELOPE).and_then(|rest| rest.split_first_chunk::<NONCE_BYTES>())
        else {
            return Err(failure("decrypt", "it was saved by the Electron version of MongoG").with_hint(
                "Open the connection settings and enter the password again to store it for this version.",
            ));
        };
        let decrypt = || -> Result<String, String> {
            let payload = Payload { msg: sealed, aad: key.as_bytes() };
            let plain = self
                .cipher(false)?
                .decrypt(&Nonce::from(*nonce), payload)
                .map_err(|_| "the stored value does not match the vault key")?;
            String::from_utf8(plain).map_err(|_| "the stored value is not text".into())
        };
        decrypt().map(Some).map_err(|reason| failure("decrypt", reason))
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

    #[test]
    fn asks_for_electron_secrets_again() {
        let (_dir, db) = database();
        db.save_secret_blob("conn:1", b"mongog:v1:async\0blob").unwrap();
        let error = SecretVault::new(db, Box::new(MemoryStore::default())).get("conn:1").unwrap_err();
        assert!(error.hint.unwrap().contains("password again"));
    }
}
