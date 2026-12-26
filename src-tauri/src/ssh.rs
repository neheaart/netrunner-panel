// SSH/SFTP поверх того же туннеля, что и у терминальной вкладки (порт sftp.js на russh):
// прокси сервера → russh, сильная крипта, проверка ключа сервера по ~/.ssh/known_hosts.
use crate::proxy;
use crate::util::{expand, home};
use anyhow::{anyhow, Result};
use russh::client::{self, Handle};
use russh::keys::{self, HashAlg, PrivateKeyWithHashAlg, PublicKey};
use russh::{ChannelMsg, Preferred};
use russh_sftp::client::SftpSession;
use serde_json::{json, Value};
use std::borrow::Cow;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::sync::Mutex;

// ── ошибка входа с подсказкой интерфейсу: спросить пароль / passphrase / доверить ключ сервера ──
#[derive(Debug, Default, Clone)]
pub struct DialErr { pub msg: String, pub need_pass: bool, pub key_pass: bool, pub host_key_new: bool, pub host_key_changed: bool, pub fingerprint: String }
impl std::fmt::Display for DialErr { fn fmt(&self, f: &mut std::fmt::Formatter) -> std::fmt::Result { f.write_str(&self.msg) } }
impl std::error::Error for DialErr {}
impl DialErr {
    fn m(s: &str) -> Self { DialErr { msg: s.into(), ..Default::default() } }
    fn pass() -> Self { DialErr { msg: "нужен пароль".into(), need_pass: true, ..Default::default() } }
    fn key_pass() -> Self { DialErr { msg: "нужен пароль от ключа".into(), need_pass: true, key_pass: true, ..Default::default() } }
    pub fn json(&self) -> Value {
        json!({ "ok": false, "needPass": self.need_pass, "keyPass": self.key_pass, "hostKeyNew": self.host_key_new, "hostKeyChanged": self.host_key_changed, "fingerprint": self.fingerprint, "error": self.msg })
    }
}
pub fn auth_fail(e: &anyhow::Error) -> Value {
    match e.downcast_ref::<DialErr>() { Some(d) => d.json(), None => json!({ "ok": false, "error": e.to_string() }) }
}

fn known_file() -> PathBuf { home().join(".ssh").join("known_hosts") }
fn host_tag(host: &str, port: u16) -> String { if port != 22 { format!("[{}]:{}", host, port) } else { host.to_string() } }
// «ok» — такой ключ уже записан; «changed» — про этот хост записан ДРУГОЙ ключ (возможна подмена); «new» — не знаем
fn host_known(host: &str, port: u16, b64: &str) -> &'static str {
    let Ok(text) = std::fs::read_to_string(known_file()) else { return "new" };
    let h = host_tag(host, port);
    for line in text.lines() {
        let p: Vec<&str> = line.split_whitespace().collect();
        if p.len() >= 3 && p[2] == b64 { return "ok"; }
    }
    let has = text.lines().any(|l| { let p: Vec<&str> = l.split_whitespace().collect(); !p.is_empty() && !p[0].starts_with('|') && p[0].split(',').any(|x| x == h) });
    if has { "changed" } else { "new" }
}
fn add_known(host: &str, port: u16, typ: &str, b64: &str) {
    let f = known_file();
    let _ = std::fs::create_dir_all(f.parent().unwrap());
    use std::io::Write;
    if let Ok(mut h) = std::fs::OpenOptions::new().create(true).append(true).open(&f) { let _ = writeln!(h, "{} {} {}", host_tag(host, port), typ, b64); }
}

struct H { host: String, port: u16, accept_new: bool, verdict: Arc<parking_lot::Mutex<Option<DialErr>>> }
impl client::Handler for H {
    type Error = russh::Error;
    async fn check_server_key(&mut self, key: &PublicKey) -> Result<bool, Self::Error> {
        let fp = key.fingerprint(HashAlg::Sha256).to_string();
        let open = key.to_openssh().unwrap_or_default();
        let mut parts = open.split_whitespace();
        let typ = parts.next().unwrap_or("ssh-ed25519").to_string();
        let b64 = parts.next().unwrap_or("").to_string();
        match host_known(&self.host, self.port, &b64) {
            "ok" => Ok(true),
            "changed" if !self.accept_new => {
                *self.verdict.lock() = Some(DialErr { msg: format!("КЛЮЧ СЕРВЕРА ИЗМЕНИЛСЯ — возможна подмена. Отпечаток {}", fp), host_key_changed: true, fingerprint: fp, ..Default::default() });
                Ok(false)
            }
            "new" if !self.accept_new => {
                *self.verdict.lock() = Some(DialErr { msg: "новый сервер, ключ ещё не доверен".into(), host_key_new: true, fingerprint: fp, ..Default::default() });
                Ok(false)
            }
            _ => { add_known(&self.host, self.port, &typ, &b64); Ok(true) }
        }
    }
}

pub struct Sess { pub h: Handle<H>, pub sftp: SftpSession, pub server_id: String }
#[derive(Default)]
pub struct Sessions { pub map: Mutex<HashMap<String, Arc<Sess>>> }

#[derive(Default, Clone)]
pub struct DialOpts { pub password: Option<String>, pub passphrase: Option<String>, pub accept_new: bool, pub proxy_raw: Option<String> }

fn default_key() -> Option<PathBuf> {
    ["id_ed25519", "id_ecdsa", "id_rsa"].iter().map(|n| home().join(".ssh").join(n)).find(|p| p.exists())
}

// только сильное: curve25519 / пост-квантовые kex, chacha20/aes-gcm, etm-MAC (служебные ext-info/strict-kex оставляем)
fn strong() -> Preferred {
    let d = Preferred::default();
    let kex = d.kex.iter().filter(|n| { let s: &str = n.as_ref(); s.contains("curve25519") || s.contains("mlkem") || s.contains("sntrup") || s.starts_with("ext-info") || s.starts_with("kex-strict") }).cloned().collect::<Vec<_>>();
    let cipher = d.cipher.iter().filter(|n| { let s: &str = n.as_ref(); s.contains("chacha20") || s.contains("gcm") }).cloned().collect::<Vec<_>>();
    let mac = d.mac.iter().filter(|n| { let s: &str = n.as_ref(); s.contains("etm") && s.contains("sha2") }).cloned().collect::<Vec<_>>();
    Preferred { kex: Cow::Owned(kex), cipher: Cow::Owned(cipher), mac: if mac.is_empty() { d.mac.clone() } else { Cow::Owned(mac) }, ..d }
}

fn ssh_err(e: &str) -> String {
    let m = e.to_string();
    if m.contains("No such host") || m.contains("failed to lookup") || m.contains("os error 11001") { return "адрес сервера не найден — проверь host".into(); }
    if m.contains("refused") || m.contains("os error 10061") { return "соединение отклонено (порт/файрвол)".into(); }
    if m.to_lowercase().contains("timeout") || m.contains("таймаут") { return "сервер не отвечает".into(); }
    if m.contains("NoCommonAlgo") || m.to_lowercase().contains("no common") { return "не договорились о шифровании (сними «только сильное» или обнови сервер)".into(); }
    m.chars().take(160).collect()
}

pub async fn dial(s: &Value, o: &DialOpts) -> Result<Handle<H>> {
    let host = s["host"].as_str().unwrap_or("").to_string();
    let port = s["port"].as_u64().unwrap_or(22) as u16;
    let user = s["user"].as_str().filter(|x| !x.is_empty()).unwrap_or("root").to_string();
    let ident = s["identityFile"].as_str().unwrap_or("");
    let user_key = !ident.is_empty();
    // ключ разбираем ДО сети. Дефолтный ключ из ~/.ssh не должен мешать входу по паролю.
    let key_path = if user_key { Some(expand(ident)) } else { default_key() };
    let mut key = None;
    if let (Some(kp), None) = (&key_path, &o.password) {
        if kp.exists() {
            match keys::load_secret_key(kp, o.passphrase.as_deref()) {
                Ok(k) => key = Some(k),
                Err(e) => {
                    let enc = matches!(e, keys::Error::KeyIsEncrypted) || o.passphrase.is_some();
                    if user_key && enc { return Err(DialErr::key_pass().into()); }
                    if user_key { return Err(DialErr::m(&format!("ключ не читается ({}). Заходи по паролю или пересохрани ключ.", e)).into()); }
                }
            }
        }
    }
    let stream: proxy::BoxIo = match &o.proxy_raw {
        Some(raw) => {
            let p = proxy::parse(raw)?.ok_or_else(|| anyhow!("прокси не задан"))?;
            Box::new(proxy::connect_via(&p, &host, port, Duration::from_secs(15)).await?.stream())
        }
        None => Box::new(proxy::tcp(&host, port, Duration::from_secs(15)).await.map_err(|e| anyhow!(ssh_err(&e.to_string())))?),
    };
    let mut cfg = client::Config { keepalive_interval: Some(Duration::from_secs(20)), inactivity_timeout: None, ..Default::default() };
    if s["strictCrypto"].as_bool() != Some(false) { cfg.preferred = strong(); }
    let verdict = Arc::new(parking_lot::Mutex::new(None));
    let handler = H { host: host.clone(), port, accept_new: o.accept_new, verdict: verdict.clone() };
    let mut h = match tokio::time::timeout(Duration::from_secs(20), client::connect_stream(Arc::new(cfg), stream, handler)).await {
        Err(_) => return Err(anyhow!("сервер не отвечает")),
        Ok(Err(e)) => { if let Some(v) = verdict.lock().take() { return Err(v.into()); } return Err(anyhow!(ssh_err(&e.to_string()))); }
        Ok(Ok(h)) => h,
    };
    // вход: пароль (и keyboard-interactive тем же паролем) или ключ
    if let Some(pw) = &o.password {
        if h.authenticate_password(&user, pw).await?.success() { return Ok(h); }
        if let Ok(r) = h.authenticate_keyboard_interactive_start(&user, None::<String>).await {
            let mut r = r;
            for _ in 0..4 {
                match r {
                    client::KeyboardInteractiveAuthResponse::Success => return Ok(h),
                    client::KeyboardInteractiveAuthResponse::Failure { .. } => break,
                    client::KeyboardInteractiveAuthResponse::InfoRequest { ref prompts, .. } => {
                        let answers = prompts.iter().map(|_| pw.clone()).collect();
                        r = h.authenticate_keyboard_interactive_respond(answers).await?;
                    }
                }
            }
        }
        return Err(DialErr::m("сервер не принял вход (ключ/пароль)").into());
    }
    if let Some(k) = key {
        let hash = h.best_supported_rsa_hash().await.ok().flatten().flatten();
        if h.authenticate_publickey(&user, PrivateKeyWithHashAlg::new(Arc::new(k), hash)).await?.success() { return Ok(h); }
    }
    Err(DialErr::pass().into())
}

impl Sessions {
    pub async fn open(&self, sid: &str, s: &Value, o: &DialOpts) -> Result<Arc<Sess>> {
        self.close(sid).await;
        let h = dial(s, o).await?;
        let ch = h.channel_open_session().await?;
        ch.request_subsystem(true, "sftp").await?;
        let sftp = SftpSession::new(ch.into_stream()).await.map_err(|e| anyhow!("SFTP не запустился: {}", e))?;
        let x = Arc::new(Sess { h, sftp, server_id: s["id"].as_str().unwrap_or("").into() });
        self.map.lock().await.insert(sid.to_string(), x.clone());
        Ok(x)
    }
    pub async fn close(&self, sid: &str) {
        if let Some(x) = self.map.lock().await.remove(sid) { let _ = x.h.disconnect(russh::Disconnect::ByApplication, "", "en").await; }
    }
    // живая сессия или None (отвалившуюся забываем — следующий вызов переподключится)
    pub async fn alive(&self, sid: &str) -> Option<Arc<Sess>> {
        let mut m = self.map.lock().await;
        match m.get(sid) { Some(x) if !x.h.is_closed() => Some(x.clone()), Some(_) => { m.remove(sid); None } None => None }
    }
    pub async fn get(&self, sid: &str) -> Result<Arc<Sess>> { self.alive(sid).await.ok_or_else(|| anyhow!("сессия файлов закрыта — открой проводник заново")) }
}

// ── операции SFTP ──
fn perm(m: u32) -> String {
    let t = m & 0o170000;
    let d = if t == 0o040000 { 'd' } else if t == 0o120000 { 'l' } else { '-' };
    let mut s = String::from(d);
    for (bit, ch) in [(256, 'r'), (128, 'w'), (64, 'x'), (32, 'r'), (16, 'w'), (8, 'x'), (4, 'r'), (2, 'w'), (1, 'x')] { s.push(if m & bit != 0 { ch } else { '-' }); }
    s
}
fn join(dir: &str, name: &str) -> String { format!("{}/{}", dir.trim_end_matches('/'), name) }

pub async fn list(x: &Sess, dir: &str) -> Result<Value> {
    let real = x.sftp.canonicalize(if dir.is_empty() { "." } else { dir }).await?;
    let rd = x.sftp.read_dir(&real).await?;
    let mut out = vec![];
    for e in rd {
        let name = e.file_name();
        if name == "." || name == ".." { continue; }
        let a = e.metadata();
        let mode = a.permissions.unwrap_or(0);
        let is_link = mode & 0o170000 == 0o120000;
        let (mut dir_link, mut target) = (false, Value::Null);
        if is_link {
            let full = join(&real, &name);
            if let Ok(st) = x.sftp.metadata(&full).await { dir_link = st.is_dir(); }
            if let Ok(t) = x.sftp.read_link(&full).await { target = json!(t); }
        }
        out.push(json!({ "name": name, "dir": a.is_dir() || dir_link, "link": is_link, "target": target,
            "size": a.size.unwrap_or(0), "mtime": a.mtime.unwrap_or(0), "mode": mode & 0o7777, "perm": perm(mode) }));
    }
    out.sort_by(|a, b| {
        let (ad, bd) = (a["dir"].as_bool().unwrap_or(false), b["dir"].as_bool().unwrap_or(false));
        if ad != bd { return bd.cmp(&ad); }
        natural(a["name"].as_str().unwrap_or(""), b["name"].as_str().unwrap_or(""))
    });
    Ok(json!({ "path": real, "items": out }))
}
// сортировка «как у людей»: file2 < file10
fn natural(a: &str, b: &str) -> std::cmp::Ordering {
    let re = regex::Regex::new(r"\d+|\D+").unwrap();
    let (xa, xb): (Vec<&str>, Vec<&str>) = (re.find_iter(a).map(|m| m.as_str()).collect(), re.find_iter(b).map(|m| m.as_str()).collect());
    for (p, q) in xa.iter().zip(xb.iter()) {
        let o = match (p.parse::<u128>(), q.parse::<u128>()) { (Ok(m), Ok(n)) => m.cmp(&n), _ => p.to_lowercase().cmp(&q.to_lowercase()) };
        if o != std::cmp::Ordering::Equal { return o; }
    }
    xa.len().cmp(&xb.len())
}

pub async fn read_buf(x: &Sess, p: &str, max: u64) -> Result<Vec<u8>> {
    let st = x.sftp.metadata(p).await?;
    if st.is_dir() { anyhow::bail!("это папка") }
    if max > 0 && st.size.unwrap_or(0) > max { anyhow::bail!("файл больше {} МБ — скачай его", max / 1_048_576) }
    let mut f = x.sftp.open(p).await?;
    let mut v = Vec::new();
    f.read_to_end(&mut v).await?;
    Ok(v)
}
pub async fn read_text(x: &Sess, p: &str) -> Result<Value> {
    let buf = read_buf(x, p, 2 << 20).await.map_err(|e| if e.to_string().contains("МБ") { anyhow!("файл больше 2 МБ — скачай его") } else { e })?;
    let bin = buf[..buf.len().min(4096)].contains(&0);
    Ok(json!({ "text": String::from_utf8_lossy(&buf), "size": buf.len(), "binary": bin }))
}
pub async fn mkdirp(x: &Sess, dir: &str) -> Result<()> {
    let mut cur = if dir.starts_with('/') { String::new() } else { ".".into() };
    for part in dir.split('/').filter(|p| !p.is_empty()) {
        cur = format!("{}/{}", cur, part);
        match x.sftp.metadata(&cur).await {
            Ok(st) if !st.is_dir() => anyhow::bail!("«{}» — это файл, а не папка", cur),
            Ok(_) => {}
            Err(_) => { let _ = x.sftp.create_dir(&cur).await; }
        }
    }
    Ok(())
}
pub async fn rm_tree(x: &Sess, root: &str) -> Result<u64> {
    let mut count = 0u64;
    let mut stack = vec![(root.to_string(), false)];
    while let Some((dir, visited)) = stack.pop() {
        if visited { x.sftp.remove_dir(&dir).await?; continue; }
        stack.push((dir.clone(), true));
        for e in x.sftp.read_dir(&dir).await? {
            let n = e.file_name(); if n == "." || n == ".." { continue; }
            let full = join(&dir, &n);
            let mode = e.metadata().permissions.unwrap_or(0);
            if mode & 0o170000 == 0o040000 { stack.push((full, false)); }
            else { x.sftp.remove_file(&full).await?; count += 1; if count > 20000 { anyhow::bail!("слишком много файлов — удали вручную") } }
        }
    }
    Ok(count)
}
pub async fn upload_file(x: &Sess, local: &std::path::Path, remote: &str, mut tick: impl FnMut(u64)) -> Result<()> {
    let mut src = tokio::fs::File::open(local).await?;
    let mut dst = x.sftp.create(remote).await?;
    let mut buf = vec![0u8; 256 * 1024];
    loop {
        let n = src.read(&mut buf).await?;
        if n == 0 { break; }
        dst.write_all(&buf[..n]).await?;
        tick(n as u64);
    }
    dst.flush().await?;
    dst.shutdown().await?;
    Ok(())
}
pub async fn download_file(x: &Sess, remote: &str, local: &std::path::Path) -> Result<u64> {
    let mut src = x.sftp.open(remote).await?;
    let mut dst = tokio::fs::File::create(local).await?;
    let n = tokio::io::copy(&mut src, &mut dst).await?;
    dst.flush().await?;
    Ok(n)
}
pub async fn download_tree(x: &Sess, root: &str, local_root: &std::path::Path) -> Result<(u64, u64)> {
    let (mut files, mut bytes) = (0u64, 0u64);
    let mut stack = vec![(root.to_string(), local_root.to_path_buf())];
    while let Some((rdir, ldir)) = stack.pop() {
        tokio::fs::create_dir_all(&ldir).await?;
        for e in x.sftp.read_dir(&rdir).await? {
            let n = e.file_name(); if n == "." || n == ".." { continue; }
            let mode = e.metadata().permissions.unwrap_or(0) & 0o170000;
            let (rf, lf) = (join(&rdir, &n), ldir.join(crate::util::safe_name(&n)));
            if mode == 0o120000 { continue; }                     // симлинк — мимо, чтобы не вылезти за папку
            if mode == 0o040000 { stack.push((rf, lf)); continue; }
            bytes += download_file(x, &rf, &lf).await?;
            files += 1;
            if files > 20000 { anyhow::bail!("слишком много файлов — скачай по частям") }
        }
    }
    Ok((files, bytes))
}

// команда на сервере по той же SSH-сессии
pub async fn exec(x: &Sess, cmd: &str, max: usize) -> Result<(i64, String, String)> {
    let mut ch = x.h.channel_open_session().await?;
    ch.exec(true, cmd).await?;
    let (mut out, mut err, mut code) = (Vec::new(), Vec::new(), 0i64);
    while let Some(m) = ch.wait().await {
        match m {
            ChannelMsg::Data { ref data } => { if out.len() < max { out.extend_from_slice(data); } }
            ChannelMsg::ExtendedData { ref data, ext } if ext == 1 => { if err.len() < 4000 { err.extend_from_slice(data); } }
            ChannelMsg::ExitStatus { exit_status } => code = exit_status as i64,
            _ => {}
        }
    }
    out.truncate(max);
    Ok((code, String::from_utf8_lossy(&out).into_owned(), String::from_utf8_lossy(&err).trim().to_string()))
}

pub async fn forward(x: &Sess, mut sock: tokio::net::TcpStream, rport: u16) -> Result<()> {
    let orig = sock.peer_addr().map(|a| a.port() as u32).unwrap_or(0);
    let ch = x.h.channel_open_direct_tcpip("127.0.0.1", rport as u32, "127.0.0.1", orig).await?;
    let mut st = ch.into_stream();
    let _ = tokio::io::copy_bidirectional(&mut sock, &mut st).await;
    Ok(())
}
