// Секреты (прокси, passphrase ключа) — шифруются ключом, который хранит DPAPI Windows
// (Chromium OSCrypt): AES-256-GCM, ключ лежит в «Local State», сам зашифрован DPAPI текущего пользователя.
use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::{Aes256Gcm, Nonce};
use anyhow::{anyhow, bail, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use once_cell::sync::OnceCell;
use rand::RngCore;
use std::path::PathBuf;

static KEY: OnceCell<[u8; 32]> = OnceCell::new();
static DATA: OnceCell<PathBuf> = OnceCell::new();

pub fn init(data_dir: PathBuf) { let _ = DATA.set(data_dir); }

#[cfg(windows)]
mod dpapi {
    use anyhow::{bail, Result};
    use windows_sys::Win32::Foundation::LocalFree;
    use windows_sys::Win32::Security::Cryptography::{CryptProtectData, CryptUnprotectData, CRYPT_INTEGER_BLOB};
    fn take(b: CRYPT_INTEGER_BLOB) -> Vec<u8> {
        let v = unsafe { std::slice::from_raw_parts(b.pbData, b.cbData as usize) }.to_vec();
        unsafe { LocalFree(b.pbData as _) };
        v
    }
    pub fn unprotect(data: &[u8]) -> Result<Vec<u8>> {
        let inp = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = unsafe { CryptUnprotectData(&inp, std::ptr::null_mut(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut out) };
        if ok == 0 { bail!("DPAPI не расшифровал ключ (другой пользователь Windows?)") }
        Ok(take(out))
    }
    pub fn protect(data: &[u8]) -> Result<Vec<u8>> {
        let inp = CRYPT_INTEGER_BLOB { cbData: data.len() as u32, pbData: data.as_ptr() as *mut u8 };
        let mut out = CRYPT_INTEGER_BLOB { cbData: 0, pbData: std::ptr::null_mut() };
        let ok = unsafe { CryptProtectData(&inp, std::ptr::null(), std::ptr::null(), std::ptr::null(), std::ptr::null(), 0, &mut out) };
        if ok == 0 { bail!("шифрование Windows недоступно — секрет не сохраняю") }
        Ok(take(out))
    }
}
#[cfg(not(windows))]
mod dpapi {
    use anyhow::{bail, Result};
    pub fn unprotect(_: &[u8]) -> Result<Vec<u8>> { bail!("хранилище секретов есть только в Windows-сборке") }
    pub fn protect(_: &[u8]) -> Result<Vec<u8>> { bail!("хранилище секретов есть только в Windows-сборке") }
}

fn key() -> Result<&'static [u8; 32]> {
    KEY.get_or_try_init(|| {
        let ls = DATA.get().ok_or_else(|| anyhow!("нет папки данных"))?.join("Local State");
        let mut doc: serde_json::Value = std::fs::read_to_string(&ls).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_else(|| serde_json::json!({}));
        if let Some(enc) = doc.pointer("/os_crypt/encrypted_key").and_then(|v| v.as_str()) {
            let raw = B64.decode(enc)?;
            if raw.len() < 5 || &raw[..5] != b"DPAPI" { bail!("Local State: неизвестный формат ключа") }
            let k = dpapi::unprotect(&raw[5..])?;
            if k.len() != 32 { bail!("Local State: ключ не той длины") }
            let mut out = [0u8; 32]; out.copy_from_slice(&k); return Ok(out);
        }
        // ключа ещё нет (первый запуск) — создаём, как это сделал бы Chromium
        let mut k = [0u8; 32]; rand::thread_rng().fill_bytes(&mut k);
        let mut blob = b"DPAPI".to_vec(); blob.extend(dpapi::protect(&k)?);
        if !doc.is_object() { doc = serde_json::json!({}); }
        doc["os_crypt"] = serde_json::json!({ "encrypted_key": B64.encode(blob) });
        std::fs::write(&ls, serde_json::to_vec(&doc)?)?;
        Ok(k)
    })
}

pub fn seal(text: &str) -> Result<String> {
    let c = Aes256Gcm::new_from_slice(key()?).map_err(|_| anyhow!("ключ"))?;
    let mut n = [0u8; 12]; rand::thread_rng().fill_bytes(&mut n);
    let ct = c.encrypt(Nonce::from_slice(&n), text.as_bytes()).map_err(|_| anyhow!("шифрование не удалось"))?;
    let mut out = b"v10".to_vec(); out.extend(n); out.extend(ct);
    Ok(B64.encode(out))
}

pub fn unseal(b64: &str) -> Result<String> {
    if b64.is_empty() { return Ok(String::new()); }
    let raw = B64.decode(b64)?;
    if raw.len() < 3 + 12 + 16 || &raw[..3] != b"v10" { bail!("секрет в неизвестном формате") }
    let c = Aes256Gcm::new_from_slice(key()?).map_err(|_| anyhow!("ключ"))?;
    let pt = c.decrypt(Nonce::from_slice(&raw[3..15]), &raw[15..]).map_err(|_| anyhow!("секрет не расшифровался"))?;
    Ok(String::from_utf8(pt)?)
}

pub fn available() -> bool { key().is_ok() }
