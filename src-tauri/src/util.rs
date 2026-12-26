use base64::Engine;
use rand::RngCore;
use std::path::{Path, PathBuf};

pub fn is_win() -> bool { cfg!(windows) }
pub fn is_mac() -> bool { cfg!(target_os = "macos") }
pub fn home() -> PathBuf { dirs::home_dir().unwrap_or_else(|| PathBuf::from(".")) }
pub fn now_ms() -> u128 { std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis()).unwrap_or(0) }
pub fn rand_hex(n: usize) -> String { let mut b = vec![0u8; n]; rand::thread_rng().fill_bytes(&mut b); b.iter().map(|x| format!("{:02x}", x)).collect() }

// '~' → домашняя, '~/x' или '~\x' → дом/x
pub fn expand(p: &str) -> PathBuf {
    if p.is_empty() || p == "~" { return home(); }
    if let Some(rest) = p.strip_prefix("~/").or_else(|| p.strip_prefix("~\\")) { return home().join(rest); }
    PathBuf::from(p)
}

// путь с пробелами/спецсимволами — в кавычки (для вставки в терминал)
pub fn quote(p: &str) -> String {
    if p.chars().any(|c| c.is_whitespace() || "&()^;,".contains(c)) { format!("\"{}\"", p) } else { p.to_string() }
}

// процесс без всплывающего окна консоли
pub fn cmd(exe: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    let mut c = std::process::Command::new(exe);
    #[cfg(windows)] { use std::os::windows::process::CommandExt; c.creation_flags(0x0800_0000); }
    c
}
pub fn tcmd(exe: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
    let mut c = tokio::process::Command::new(exe);
    #[cfg(windows)] { c.creation_flags(0x0800_0000); }
    c.kill_on_drop(true);
    c
}

// перезапись случайными байтами и удаление
pub fn shred(f: &Path) {
    if let Ok(m) = std::fs::metadata(f) {
        let n = (m.len() as usize).min(64 << 20);
        if let Ok(mut h) = std::fs::OpenOptions::new().write(true).open(f) {
            use std::io::Write;
            let mut buf = vec![0u8; n]; rand::thread_rng().fill_bytes(&mut buf);
            let _ = h.write_all(&buf); let _ = h.sync_all();
        }
    }
    let _ = std::fs::remove_file(f);
}
pub fn rm_shred(dir: &Path) {
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() { let p = e.path(); if p.is_dir() { rm_shred(&p) } else { shred(&p) } }
    }
    let _ = std::fs::remove_dir(dir);
}

// тип картинки — по содержимому, не по расширению
pub fn img_mime(b: &[u8]) -> Option<&'static str> {
    let h = &b[..b.len().min(16)];
    let s = |a: usize, z: usize| h.get(a..z).map(|x| x.to_vec()).unwrap_or_default();
    if h.starts_with(&[0x89, 0x50, 0x4e, 0x47]) { return Some("image/png"); }
    if h.starts_with(&[0xff, 0xd8, 0xff]) { return Some("image/jpeg"); }
    if s(0, 4) == b"GIF8" { return Some("image/gif"); }
    if s(0, 4) == b"RIFF" && s(8, 12) == b"WEBP" { return Some("image/webp"); }
    if h.starts_with(&[0x42, 0x4d]) { return Some("image/bmp"); }
    if s(4, 8) == b"ftyp" && (s(8, 12) == b"avif" || s(8, 12) == b"avis") { return Some("image/avif"); }
    if h.starts_with(&[0, 0, 1, 0]) { return Some("image/x-icon"); }
    let head = String::from_utf8_lossy(&b[..b.len().min(512)]).trim_start().to_string();
    if regex::Regex::new(r"(?is)^(<\?xml[^>]*>\s*)?(<!--.*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]").unwrap().is_match(&head) { return Some("image/svg+xml"); }
    None
}
pub fn data_url(b: &[u8]) -> anyhow::Result<String> {
    let m = img_mime(b).ok_or_else(|| anyhow::anyhow!("это не картинка"))?;
    Ok(format!("data:{};base64,{}", m, base64::engine::general_purpose::STANDARD.encode(b)))
}
pub fn is_img_ext(p: &str) -> bool { regex::Regex::new(r"(?i)\.(png|jpe?g|gif|webp|bmp|svg|avif|ico)$").unwrap().is_match(p) }

pub fn basename(p: &str) -> String { Path::new(p).file_name().map(|x| x.to_string_lossy().into_owned()).unwrap_or_else(|| p.to_string()) }
pub fn safe_name(n: &str) -> String { n.chars().map(|c| if "\\/:*?\"<>|".contains(c) { '_' } else { c }).collect() }
