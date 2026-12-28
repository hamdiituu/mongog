//! Reads secrets saved by the Electron versions, which used Chromium's
//! `os_crypt`: a tag, then AES under a key kept by the operating system.
//! The formats are those of Electron 43 (`components/os_crypt/async`).
use std::path::Path;

const ENVELOPES: [&[u8]; 2] = [b"mongog:v1:async\0", b"mongog:v1:sync\0"];
/// Marks a secret that Electron kept in the macOS Keychain itself.
#[cfg(target_os = "macos")]
const KEYCHAIN_ENVELOPE: &[u8] = b"mongog:v1:mac-keychain\0";
/// Name of the entry that holds Chromium's key.
#[cfg(target_os = "macos")]
const KEY_SERVICE: &str = "MongoG Safe Storage";

/// Decrypt what the Electron version stored under `name`. `directory` is its data folder.
#[cfg_attr(not(target_os = "macos"), allow(unused_variables))]
pub fn decrypt(directory: &Path, name: &str, blob: &[u8]) -> Result<String, String> {
    #[cfg(target_os = "macos")]
    if blob == KEYCHAIN_ENVELOPE {
        return keychain_secret(name);
    }
    // The first versions wrote no envelope.
    let sealed = ENVELOPES.iter().find_map(|envelope| blob.strip_prefix(*envelope)).unwrap_or(blob);
    let plain = open(directory, sealed)?;
    String::from_utf8(plain).map_err(|_| "the stored value is not text".into())
}

const MISMATCH: &str = "the stored value does not match its key";

#[cfg(not(windows))]
fn open_cbc(password: &[u8], iterations: u32, sealed: &[u8]) -> Result<Vec<u8>, String> {
    use cbc::cipher::block_padding::Pkcs7;
    use cbc::cipher::{BlockModeDecrypt, KeyIvInit};

    let mut key = [0; 16];
    pbkdf2::pbkdf2_hmac::<sha1::Sha1>(password, b"saltysalt", iterations, &mut key);
    cbc::Decryptor::<aes::Aes128>::new(&key.into(), &[b' '; 16].into())
        .decrypt_padded_vec::<Pkcs7>(sealed)
        .map_err(|_| MISMATCH.into())
}

#[cfg(target_os = "macos")]
fn open(_: &Path, sealed: &[u8]) -> Result<Vec<u8>, String> {
    use security_framework::passwords::{PasswordOptions, generic_password};

    let sealed = sealed.strip_prefix(b"v10").ok_or("its format is unknown")?;
    // Electron 43 renames the account `MongoG` of earlier versions. Like
    // Chromium, this searches all keychains of the user.
    let read = |account| generic_password(PasswordOptions::new_generic_password(KEY_SERVICE, account));
    let password = read("MongoG Key").or_else(|_| read("MongoG")).map_err(|error| error.to_string())?;
    open_cbc(&password, 1003, sealed)
}

/// Electron used this command, so only it may read these entries without a question.
#[cfg(target_os = "macos")]
fn keychain_secret(name: &str) -> Result<String, String> {
    use base64::Engine;

    let output = std::process::Command::new("/usr/bin/security")
        .args(["find-generic-password", "-a", name, "-s", "com.mongog.desktop.secrets", "-w"])
        .output()
        .map_err(|error| error.to_string())?;
    if !output.status.success() {
        return Err("the macOS Keychain did not return it".into());
    }
    let plain = super::BASE64.decode(output.stdout.trim_ascii()).map_err(|_| "the stored value is malformed")?;
    String::from_utf8(plain).map_err(|_| "the stored value is not text".into())
}

#[cfg(target_os = "linux")]
fn open(_: &Path, sealed: &[u8]) -> Result<Vec<u8>, String> {
    // Without a keyring Chromium used a fixed password.
    if let Some(sealed) = sealed.strip_prefix(b"v10") {
        return open_cbc(b"peanuts", 1, sealed);
    }
    let sealed = sealed.strip_prefix(b"v11").ok_or("its format is unknown")?;
    open_cbc(&keyring_password().map_err(|error| error.to_string())?, 1, sealed)
}

#[cfg(target_os = "linux")]
fn keyring_password() -> Result<Vec<u8>, dbus_secret_service::Error> {
    use dbus_secret_service::{EncryptionType, Error, SecretService};

    let service = SecretService::connect(EncryptionType::Dh)?;
    let collection = service.get_default_collection()?;
    collection.ensure_unlocked().or_else(|_| collection.unlock())?;
    let attributes = [("application", "MongoG"), ("xdg:schema", "chrome_libsecret_os_crypt_password_v2")];
    collection.search_items(attributes.into())?.first().ok_or(Error::NoResult)?.get_secret()
}

#[cfg(windows)]
fn open(directory: &Path, sealed: &[u8]) -> Result<Vec<u8>, String> {
    use aes_gcm::aead::Aead;
    use aes_gcm::{Aes256Gcm, KeyInit, Nonce};
    use base64::Engine;

    let (nonce, sealed) =
        sealed.strip_prefix(b"v10").and_then(|rest| rest.split_first_chunk::<12>()).ok_or("its format is unknown")?;
    let state = std::fs::read(directory.join("Local State")).map_err(|error| error.to_string())?;
    let state: serde_json::Value = serde_json::from_slice(&state).map_err(|error| error.to_string())?;
    let key = state["os_crypt"]["encrypted_key"].as_str().ok_or("its key is missing")?;
    let key = super::BASE64.decode(key).map_err(|_| "its key is malformed")?;
    let key = unprotect(key.strip_prefix(b"DPAPI").ok_or("its key is malformed")?)?;
    let cipher = Aes256Gcm::new_from_slice(&key).map_err(|_| "its key is malformed")?;
    cipher.decrypt(&Nonce::from(*nonce), sealed).map_err(|_| MISMATCH.into())
}

/// Windows encrypts Chromium's key for the signed-in user.
#[cfg(windows)]
fn unprotect(sealed: &[u8]) -> Result<Vec<u8>, String> {
    use std::ptr::{null, null_mut};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CRYPT_INTEGER_BLOB, CryptUnprotectData};

    let input = CRYPT_INTEGER_BLOB { cbData: sealed.len() as u32, pbData: sealed.as_ptr().cast_mut() };
    let mut output = CRYPT_INTEGER_BLOB { cbData: 0, pbData: null_mut() };
    // SAFETY: both blobs outlive the call. Windows allocates the output, which
    // is copied before it is freed.
    unsafe {
        if CryptUnprotectData(&input, null_mut(), null(), null(), null(), 0, &mut output) == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let key = std::slice::from_raw_parts(output.pbData, output.cbData as usize).to_vec();
        LocalFree(output.pbData.cast());
        Ok(key)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::Engine;

    const SECRET: &str = r#"{"password":"pâss wörd 123"}"#;

    #[cfg(target_os = "linux")]
    #[test]
    fn reads_every_envelope() {
        // Written by Electron 43.2.0 on a computer without a keyring.
        let sealed = "djEwRu0mOWMxyeXYwen6YdxopHdFzPWS3ay4juHlbFSGHQ4=";
        let sealed = crate::vault::BASE64.decode(sealed).unwrap();
        for envelope in [ENVELOPES[0], ENVELOPES[1], b""] {
            let blob = [envelope, &sealed].concat();
            assert_eq!(decrypt(Path::new(""), "conn:1", &blob).unwrap(), SECRET);
        }
        assert!(decrypt(Path::new(""), "conn:1", b"mongog:v1:async\0blob").is_err());
    }

    /// `scripts/write-electron-secret.cjs` writes the secret first; `packages.yml` runs both.
    #[test]
    #[ignore = "needs a secret written by Electron on this computer"]
    fn reads_what_electron_wrote_here() {
        let directory = std::env::var("MONGOG_ELECTRON_DATA").expect("MONGOG_ELECTRON_DATA is set");
        let directory = Path::new(&directory);
        let sealed = std::fs::read_to_string(directory.join("secret.txt")).unwrap();
        let sealed = crate::vault::BASE64.decode(sealed).unwrap();
        assert_eq!(decrypt(directory, "conn:1", &[ENVELOPES[0], &sealed].concat()).unwrap(), SECRET);
    }
}
