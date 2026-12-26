// IPC-команды: всё, что страница может попросить у системы (через web/nr-shim.js).
use crate::ssh::{self, auth_fail, DialOpts};
use crate::state::{Fwd, Job, St};
use crate::util::*;
use crate::{cfg, crypt, proxy};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::atomic::Ordering;
use std::sync::Arc;
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State};

type R<T> = Result<T, String>;
type S<'a> = State<'a, Arc<St>>;
fn es(e: impl std::fmt::Display) -> String { e.to_string() }
fn lim(v: &str, max: usize) -> R<&str> { if v.len() > max { Err("bad arg".into()) } else { Ok(v) } }
fn win(app: &AppHandle) -> Option<tauri::WebviewWindow> { app.get_webview_window("main") }

const GIT_SSH: &str = r"C:\Program Files\Git\usr\bin\ssh.exe";
fn git_ssh() -> bool { is_win() && Path::new(GIT_SSH).exists() }
fn win_ssh() -> String {
    if is_win() { format!(r"{}\System32\OpenSSH\ssh.exe", std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into())) } else { "/usr/bin/ssh".into() }
}
fn ssh_exe() -> String { if git_ssh() { GIT_SSH.into() } else { win_ssh() } }

// ─── конфиг ───
pub fn public(st: &St) -> Value { cfg::public(&st.cfg.lock(), st.streaming.load(Ordering::SeqCst), &st.root) }
#[tauri::command] pub fn cfg_get(st: S) -> Value { public(&st) }
#[tauri::command] pub fn cfg_reload(st: S) -> Value { *st.cfg.lock() = cfg::load(&st.data); public(&st) }
#[tauri::command] pub fn cfg_open(st: S) -> bool {
    let f = cfg::file(&st.data);
    if is_win() { let _ = cmd("notepad.exe").arg(f).spawn(); } else if is_mac() { let _ = cmd("open").arg("-t").arg(f).spawn(); } else { let _ = cmd("xdg-open").arg(f).spawn(); }
    true
}
#[tauri::command] pub fn cfg_font(st: S, size: i64) -> R<bool> {
    if !(7..=40).contains(&size) { return Err("bad arg".into()); }
    st.cfg.lock()["font"]["size"] = json!(size); st.save_cfg(); Ok(true)
}
#[tauri::command] pub fn quick_get(st: S, i: usize) -> R<String> {
    st.cfg.lock()["quick"].get(i).and_then(|q| q["send"].as_str().map(String::from)).ok_or_else(|| "нет".into())
}

// ─── вкладки ───
// общие опции туннеля для ssh: сильная крипта, проверка ключа сервера, прокси — через наш же exe (--nr-proxy)
fn tunnel_opts(s: &Value, use_git: bool) -> R<(Vec<String>, Vec<(String, String)>)> {
    let mut a: Vec<String> = ["-o", "HashKnownHosts=yes", "-o", "StrictHostKeyChecking=ask", "-o", "ForwardAgent=no", "-o", "ForwardX11=no",
        "-o", "ServerAliveInterval=30", "-o", "ServerAliveCountMax=4"].iter().map(|x| x.to_string()).collect();
    if s["strictCrypto"].as_bool() != Some(false) {
        a.push("-o".into()); a.push(format!("KexAlgorithms={}curve25519-sha256,curve25519-sha256@libssh.org",
            if use_git { "mlkem768x25519-sha256,sntrup761x25519-sha512,sntrup761x25519-sha512@openssh.com," } else { "" }));
        for x in ["-o", "Ciphers=chacha20-poly1305@openssh.com,aes256-gcm@openssh.com,aes128-gcm@openssh.com", "-o", "MACs=hmac-sha2-512-etm@openssh.com,hmac-sha2-256-etm@openssh.com"] { a.push(x.into()); }
    }
    if let Some(i) = s["identityFile"].as_str().filter(|x| !x.is_empty()) { a.push("-i".into()); a.push(expand(i).to_string_lossy().into()); a.push("-o".into()); a.push("IdentitiesOnly=yes".into()); }
    let mut env = vec![];
    if cfg::use_proxy(s) {
        let exe = std::env::current_exe().map_err(es)?.to_string_lossy().into_owned();
        let pc = if use_git { format!("'{}' --nr-proxy %h %p", exe.replace('\\', "/")) } else { format!("\"{}\" --nr-proxy %h %p", exe) };
        a.push("-o".into()); a.push(format!("ProxyCommand={}", pc));
        env.push(("NR_PROXY".into(), crypt::unseal(s["proxyEnc"].as_str().unwrap_or("")).map_err(es)?));   // в окружение, не в командную строку
    }
    Ok((a, env))
}
fn target(s: &Value) -> String { let u = s["user"].as_str().unwrap_or(""); format!("{}{}", if u.is_empty() { String::new() } else { format!("{}@", u) }, s["host"].as_str().unwrap_or("")) }

#[tauri::command]
pub fn pty_spawn(app: AppHandle, st: S, kind: String, id: String, cols: u16, rows: u16, opts: Value) -> R<Value> {
    let (cols, rows) = (cols.clamp(2, 1000), rows.clamp(2, 500));
    match kind.as_str() {
        "profile" => {
            let p = st.cfg.lock()["profiles"].as_array().and_then(|a| a.iter().find(|x| x["id"] == id.as_str()).cloned()).ok_or("нет такого профиля")?;
            let mut cwd = cfg::expand_cwd(&p["cwd"]);
            if !cwd.exists() { cwd = home(); }
            let args: Vec<String> = p["args"].as_array().map(|a| a.iter().map(|x| x.as_str().map(String::from).unwrap_or_else(|| x.to_string())).collect()).unwrap_or_default();
            let shell = p["shell"].as_str().filter(|x| !x.is_empty()).map(String::from).unwrap_or_else(cfg::sh);
            let pid = st.ptys.start(&app, &shell, &args, &cwd, &[], cols, rows, None, None).map_err(es)?;
            Ok(json!({ "id": pid, "name": p["name"] }))
        }
        "server" => {
            let s = st.server(&id)?;
            let use_git = git_ssh();
            let (mut args, env) = tunnel_opts(&s, use_git)?;
            args.splice(0..0, ["-p".to_string(), s["port"].as_u64().unwrap_or(22).to_string()]);
            let tmux = opts["tmux"].as_str().filter(|t| s["tmux"].as_bool() == Some(true) && regex::Regex::new(r"^[\w-]{1,32}$").unwrap().is_match(t)).unwrap_or("").to_string();
            let private = s["private"].as_bool().unwrap_or(false);
            if private || !tmux.is_empty() { args.push("-t".into()); }
            args.push(target(&s));
            let env_part = if private { "env HISTFILE=/dev/null " } else { "" };
            if !tmux.is_empty() { args.push(format!("if command -v tmux >/dev/null 2>&1; then exec {e}tmux new-session -A -s {t}; else exec {e}\"${{SHELL:-/bin/sh}}\" -l; fi", e = env_part, t = tmux)); }
            else if private { args.push("exec env HISTFILE=/dev/null \"${SHELL:-/bin/sh}\" -l".into()); }
            let pid = st.ptys.start(&app, &ssh_exe(), &args, &home(), &env, cols, rows, None, None).map_err(es)?;
            Ok(json!({ "id": pid, "name": s["name"], "server": s["id"] }))
        }
        _ => Err("bad kind".into()),
    }
}
#[tauri::command] pub fn pty_write(st: S, id: u32, data: String) { st.ptys.write(id, &data) }
#[tauri::command] pub fn pty_resize(st: S, id: u32, cols: u16, rows: u16) { st.ptys.resize(id, cols.clamp(2, 1000), rows.clamp(2, 500)) }
#[tauri::command] pub fn pty_kill(st: S, id: u32) { st.ptys.kill(id) }
// текущая папка процесса вкладки (на Windows не узнать)
pub async fn pty_cwd_of(st: &St, id: u32) -> String {
    let Some(pid) = st.ptys.pid(id) else { return String::new() };
    if cfg!(target_os = "linux") { return std::fs::read_link(format!("/proc/{}/cwd", pid)).map(|p| p.to_string_lossy().into()).unwrap_or_default(); }
    if is_mac() {
        if let Ok(Ok(o)) = tokio::time::timeout(Duration::from_secs(2), tcmd("/usr/sbin/lsof").args(["-a", "-p", &pid.to_string(), "-d", "cwd", "-Fn"]).output()).await {
            let t = String::from_utf8_lossy(&o.stdout).to_string();
            return t.lines().find_map(|l| l.strip_prefix('n').filter(|x| x.starts_with('/')).map(String::from)).unwrap_or_default();
        }
    }
    String::new()
}
#[tauri::command] pub async fn pty_cwd(st: S<'_>, id: u32) -> R<String> { Ok(pty_cwd_of(&st, id).await) }

// ─── буфер обмена ───
#[tauri::command]
pub fn clip_paste(st: S) -> R<Value> {
    #[cfg(windows)]
    {
        if let Ok(list) = clipboard_win::get_clipboard::<Vec<String>, _>(clipboard_win::formats::FileList) {
            let paths: Vec<String> = list.into_iter().filter(|p| Path::new(p).exists()).collect();
            if !paths.is_empty() { return Ok(json!({ "type": "path", "text": paths.iter().map(|p| quote(p)).collect::<Vec<_>>().join(" "), "paths": paths })); }
        }
    }
    let mut cb = arboard::Clipboard::new().map_err(es)?;
    let text = cb.get_text().ok();
    if text.is_none() {
        if let Ok(img) = cb.get_image() {           // картинка → временный PNG, в терминал — путь
            let f = st.tmp.join(format!("paste-{}.png", rand_hex(6)));
            write_png(&f, img.width as u32, img.height as u32, &img.bytes).map_err(es)?;
            let p = f.to_string_lossy().into_owned();
            return Ok(json!({ "type": "image", "text": quote(&p), "paths": [p] }));
        }
    }
    Ok(json!({ "type": "text", "text": text.unwrap_or_default() }))
}
fn write_png(f: &Path, w: u32, h: u32, rgba: &[u8]) -> anyhow::Result<()> {
    let file = std::io::BufWriter::new(std::fs::File::create(f)?);
    let mut enc = png::Encoder::new(file, w, h);
    enc.set_color(png::ColorType::Rgba); enc.set_depth(png::BitDepth::Eight);
    enc.write_header()?.write_image_data(rgba)?;
    Ok(())
}
#[tauri::command] pub fn clip_paste_text() -> Value { json!({ "type": "text", "text": arboard::Clipboard::new().ok().and_then(|mut c| c.get_text().ok()).unwrap_or_default() }) }
#[tauri::command] pub fn clip_copy(text: String) { if text.len() <= 50 << 20 { if let Ok(mut c) = arboard::Clipboard::new() { let _ = c.set_text(text); } } }

// ─── ссылки: только http(s) ───
#[tauri::command] pub fn link_open(app: AppHandle, url: String) {
    if let Ok(u) = url::Url::parse(lim(&url, 4096).unwrap_or("")) {
        if u.scheme() == "http" || u.scheme() == "https" { use tauri_plugin_opener::OpenerExt; let _ = app.opener().open_url(u.as_str(), None::<&str>); }
    }
}

// ─── уведомления ───
#[tauri::command]
pub fn notify(app: AppHandle, st: S, title: String, body: String, tab_id: Option<Value>) {
    let private = st.cfg.lock()["notify"]["private"].as_bool().unwrap_or(false);
    let body = if private { "Вкладка ждёт тебя".to_string() } else { body.chars().take(300).collect() };
    let title: String = title.chars().take(200).collect();
    if let Some(w) = win(&app) { if !w.is_focused().unwrap_or(true) { let _ = w.request_user_attention(Some(tauri::UserAttentionType::Informational)); } }
    #[cfg(windows)]
    {
        use tauri_winrt_notification::Toast;
        let dev = std::env::current_exe().map(|p| p.to_string_lossy().contains("\\target\\")).unwrap_or(true);
        let aumid = if dev { Toast::POWERSHELL_APP_ID.to_string() } else { app.config().identifier.clone() };
        let a = app.clone();
        let _ = Toast::new(&aumid).title(&title).text1(&body)
            .on_activated(move |_| {
                if let Some(w) = win(&a) { let _ = w.unminimize(); let _ = w.show(); let _ = w.set_focus(); }
                let _ = a.emit("tab:focus", tab_id.clone());
                Ok(())
            })
            .show();
    }
}

// ─── авто-маска: процессы записи/трансляции ───
async fn check_streaming(app: &AppHandle) {
    let st = app.state::<Arc<St>>();
    let Ok(o) = tcmd("tasklist").args(["/fo", "csv", "/nh"]).output().await else { return };
    let running = String::from_utf8_lossy(&o.stdout).to_lowercase();
    let apps: Vec<String> = st.cfg.lock()["streamApps"].as_array().map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_lowercase())).collect()).unwrap_or_default();
    let hit = apps.into_iter().find(|a| running.contains(&format!("\"{}\"", a)));
    let on = hit.is_some();
    if on != st.streaming.load(Ordering::SeqCst) {
        st.streaming.store(on, Ordering::SeqCst);
        let _ = app.emit("privacy:streaming", json!({ "on": on, "app": hit.unwrap_or_default() }));
        apply_capture(app);
    }
}
pub fn apply_auto_mask(app: &AppHandle) {
    let st = app.state::<Arc<St>>();
    let gen = st.stream_gen.fetch_add(1, Ordering::SeqCst) + 1;
    if st.cfg.lock()["privacy"]["autoMask"].as_bool().unwrap_or(false) && is_win() {
        let a = app.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                if a.state::<Arc<St>>().stream_gen.load(Ordering::SeqCst) != gen { break; }
                check_streaming(&a).await;
                tokio::time::sleep(Duration::from_secs(4)).await;
            }
        });
    } else if st.streaming.swap(false, Ordering::SeqCst) {
        let _ = app.emit("privacy:streaming", json!({ "on": false, "app": "" }));
    }
    apply_capture(app);
}
// окно исключается из захвата экрана: само видно, а в записи/скринах — чёрное
pub fn apply_capture(app: &AppHandle) {
    let st = app.state::<Arc<St>>();
    let on = {
        let c = st.cfg.lock();
        c["privacy"]["hideFromCapture"].as_bool().unwrap_or(false) || (st.streaming.load(Ordering::SeqCst) && c["privacy"]["hideCaptureOnStream"].as_bool() != Some(false))
    };
    if let Some(w) = win(app) { let _ = w.set_content_protected(on); }
}

// ─── голос: локальный Whisper (voice_worker.py), в интернет ничего не уходит ───
async fn voice_worker(app: &AppHandle) -> R<()> {
    let st = app.state::<Arc<St>>();
    let mut g = st.voice.lock().await;
    if let Some(v) = g.as_mut() { if v.child.try_wait().ok().flatten().is_none() { return Ok(()); } }
    let (py, model, lang) = { let c = st.cfg.lock(); (c["voice"]["python"].as_str().unwrap_or("python").to_string(), c["voice"]["model"].as_str().unwrap_or("small").to_string(), c["voice"]["language"].as_str().unwrap_or("auto").to_string()) };
    let mut child = tcmd(&py).arg(st.root.join("voice_worker.py")).args([&model, &lang]).current_dir(&st.root)
        .env("PYTHONIOENCODING", "utf-8").env("HF_HUB_DISABLE_TELEMETRY", "1")
        .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::null())
        .spawn().map_err(|e| format!("python не запустился: {}", e))?;
    let stdin = child.stdin.take().unwrap();
    let stdout = child.stdout.take().unwrap();
    let a = app.clone();
    tauri::async_runtime::spawn(async move {
        use tokio::io::AsyncBufReadExt;
        let mut lines = tokio::io::BufReader::new(stdout).lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let Ok(m) = serde_json::from_str::<Value>(&line) else { continue };
            if m["ready"].as_bool() == Some(true) { let _ = a.emit("voice:state", "ready"); continue; }
            let id = m["id"].as_u64().unwrap_or(0);
            if let Some(tx) = a.state::<Arc<St>>().voice_wait.lock().remove(&id) {
                let _ = tx.send(match m["error"].as_str() { Some(e) => Err(e.to_string()), None => Ok(m["text"].as_str().unwrap_or("").to_string()) });
            }
        }
        let st = a.state::<Arc<St>>();
        for (_, tx) in st.voice_wait.lock().drain() { let _ = tx.send(Err("голосовой модуль упал".into())); }
        *st.voice.lock().await = None;
        let _ = a.emit("voice:state", "off");
    });
    *g = Some(crate::state::Voice { stdin, child });
    Ok(())
}
#[tauri::command] pub async fn voice_warm(app: AppHandle) -> R<bool> { voice_worker(&app).await?; Ok(true) }
#[tauri::command]
pub async fn voice_transcribe(app: AppHandle, request: tauri::ipc::Request<'_>) -> R<String> {
    let tauri::ipc::InvokeBody::Raw(bytes) = request.body() else { return Err("bad audio".into()) };
    if bytes.len() < 100 || bytes.len() > 25 << 20 { return Err("bad audio".into()); }
    let st = app.state::<Arc<St>>().inner().clone();
    let f = st.tmp.join(format!("voice-{}.webm", rand_hex(6)));
    std::fs::write(&f, bytes).map_err(es)?;
    let res = async {
        voice_worker(&app).await?;
        let id = st.voice_seq.fetch_add(1, Ordering::SeqCst) + 1;
        let (tx, rx) = tokio::sync::oneshot::channel();
        st.voice_wait.lock().insert(id, tx);
        {
            use tokio::io::AsyncWriteExt;
            let mut g = st.voice.lock().await;
            let v = g.as_mut().ok_or("голосовой модуль не запущен")?;
            let line = json!({ "id": id, "file": f.to_string_lossy() }).to_string() + "\n";
            v.stdin.write_all(line.as_bytes()).await.map_err(es)?;
        }
        match tokio::time::timeout(Duration::from_secs(120), rx).await {
            Err(_) => { st.voice_wait.lock().remove(&id); Err("распознавание зависло".to_string()) }
            Ok(Err(_)) => Err("голосовой модуль упал".into()),
            Ok(Ok(r)) => r,
        }
    }.await;
    shred(&f);
    res
}

// ─── сервера ───
#[tauri::command]
pub fn server_save(st: S, s: Value) -> R<Value> {
    let g = |k: &str| s[k].as_str().unwrap_or("").trim().to_string();
    let (name, host, user) = (g("name"), g("host"), g("user"));
    if name.len() > 80 || host.len() > 255 || user.len() > 64 { return Err("bad arg".into()); }
    let port = s["port"].as_u64().or_else(|| s["port"].as_str().and_then(|x| x.parse().ok())).unwrap_or(22);
    if host.is_empty() || !regex::Regex::new(r"^[A-Za-z0-9._:\-]+$").unwrap().is_match(&host) { return Err("неверный адрес сервера".into()); }
    if !user.is_empty() && !regex::Regex::new(r"^[A-Za-z0-9._\-]+$").unwrap().is_match(&user) { return Err("неверный пользователь".into()); }
    if !(1..=65535).contains(&port) { return Err("неверный порт".into()); }
    let ident = g("identityFile");
    if !ident.is_empty() && !expand(&ident).exists() { return Err("файл ключа не найден".into()); }
    let raw = s["proxy"].as_str().map(|x| x.trim().to_string());
    if let Some(r) = &raw { if r.len() > 2048 { return Err("bad arg".into()); } if !r.is_empty() { proxy::parse(r).map_err(es)?; } }
    let sealed = match &raw { Some(r) if !r.is_empty() => Some(crypt::seal(r).map_err(es)?), _ => None };
    {
        let mut c = st.cfg.lock();
        let servers = c["servers"].as_array_mut().ok_or("bad cfg")?;
        let id = s["id"].as_str().unwrap_or("");
        let idx = match servers.iter().position(|x| !id.is_empty() && x["id"] == id) {
            Some(i) => i,
            None => { servers.push(json!({ "id": format!("s{}", rand_hex(4)) })); servers.len() - 1 }
        };
        let cur = &mut servers[idx];
        for (k, v) in [("name", json!(if name.is_empty() { host.clone() } else { name })), ("host", json!(host)), ("port", json!(port)), ("user", json!(user)), ("identityFile", json!(ident)),
            ("private", json!(s["private"].as_bool().unwrap_or(false))), ("strictCrypto", json!(s["strictCrypto"].as_bool() != Some(false))),
            ("proxyOff", json!(s["proxyOff"].as_bool().unwrap_or(false))), ("tmux", json!(s["tmux"].as_bool().unwrap_or(false)))] { cur[k] = v; }
        match (&raw, sealed) {                       // None = не трогать, '' = убрать
            (Some(_), Some(enc)) => cur["proxyEnc"] = json!(enc),
            (Some(_), None) => { if let Some(o) = cur.as_object_mut() { o.remove("proxyEnc"); } }
            _ => {}
        }
    }
    st.save_cfg();
    Ok(public(&st))
}
#[tauri::command] pub fn server_delete(st: S, id: String) -> Value {
    { let mut c = st.cfg.lock(); if let Some(a) = c["servers"].as_array_mut() { a.retain(|x| x["id"] != id.as_str()); } }
    st.save_cfg(); public(&st)
}
#[tauri::command]
pub async fn server_test(st: S<'_>, s: Value) -> R<Value> {
    let host = s["host"].as_str().unwrap_or("").trim().to_string();
    let port = s["port"].as_u64().or_else(|| s["port"].as_str().and_then(|x| x.parse().ok())).unwrap_or(22) as u16;
    let mut raw = s["proxy"].as_str().map(|x| x.trim().to_string()).unwrap_or_default();
    if s["proxyOff"].as_bool() == Some(true) { raw.clear(); }
    else if raw.is_empty() && s["proxy"].is_null() {
        if let Some(id) = s["id"].as_str() { if let Ok(cur) = st.server(id) { if cfg::use_proxy(&cur) { raw = crypt::unseal(cur["proxyEnc"].as_str().unwrap_or("")).map_err(es)?; } } }
    }
    let t0 = Instant::now();
    let (io, rest, via): (proxy::BoxIo, Vec<u8>, String) = if !raw.is_empty() {
        let p = proxy::parse(&raw).map_err(es)?.ok_or("прокси не задан")?;
        let c = proxy::connect_via(&p, &host, port, Duration::from_secs(12)).await.map_err(es)?;
        let via = format!("через {} {}:{}", c.detected.map(String::from).unwrap_or(p.kind.clone()), p.host, p.port);
        (c.io, c.rest, via)
    } else {
        (Box::new(proxy::tcp(&host, port, Duration::from_secs(12)).await.map_err(es)?), vec![], "напрямую".into())
    };
    let mut io = io;
    let mut b = String::from_utf8_lossy(&rest).into_owned();
    if !b.contains('\n') {
        use tokio::io::AsyncReadExt;
        let _ = tokio::time::timeout(Duration::from_secs(6), async {
            let mut buf = [0u8; 1024];
            loop { match io.read(&mut buf).await { Ok(0) | Err(_) => break, Ok(n) => { b.push_str(&String::from_utf8_lossy(&buf[..n])); if b.contains('\n') { break; } } } }
        }).await;
    }
    let line: String = b.lines().next().unwrap_or("").chars().take(80).collect();
    Ok(json!({ "ok": line.starts_with("SSH-"), "text": format!("{} · {} · {} мс", if line.is_empty() { "сервер ничего не ответил".into() } else { line }, via, t0.elapsed().as_millis()) }))
}

// ─── SFTP: проводник и «чат» (одна сессия на сервер для загрузок, картинок, git, портов) ───
fn dial_opts(st: &St, s: &Value, o: &Value) -> (DialOpts, bool) {
    let mut d = DialOpts { accept_new: o["acceptNewKey"].as_bool().unwrap_or(false), password: o["password"].as_str().map(String::from), passphrase: o["passphrase"].as_str().map(String::from), proxy_raw: None };
    let mut remembered = false;
    if d.password.is_none() && d.passphrase.is_none() {
        if let Some(enc) = s["keyPassEnc"].as_str() { if let Ok(p) = crypt::unseal(enc) { d.passphrase = Some(p); remembered = true; } }
    }
    if cfg::use_proxy(s) { d.proxy_raw = crypt::unseal(s["proxyEnc"].as_str().unwrap_or("")).ok(); }
    let _ = st;
    (d, remembered)
}
// после удачного входа: введённый руками passphrase запоминаем (DPAPI); неподошедший запомненный — забываем
fn after_dial(st: &St, s: &Value, o: &Value, remembered: bool, res: &anyhow::Result<()>) {
    let id = s["id"].as_str().unwrap_or("");
    match res {
        Ok(()) => if let Some(p) = o["passphrase"].as_str() { if let Ok(enc) = crypt::seal(p) { st.set_server_field(id, "keyPassEnc", Some(json!(enc))); st.save_cfg(); } },
        Err(e) => if remembered && e.downcast_ref::<ssh::DialErr>().map(|d| d.need_pass).unwrap_or(false) { st.set_server_field(id, "keyPassEnc", None); st.save_cfg(); },
    }
}

#[tauri::command]
pub async fn fs_open(st: S<'_>, id: String, opts: Value) -> R<Value> {
    let s = st.server(&id)?;
    let (d, rem) = dial_opts(&st, &s, &opts);
    let sid = format!("fs:{}", id);
    let r = async { let x = st.ssh.open(&sid, &s, &d).await?; ssh::list(&x, ".").await }.await;
    after_dial(&st, &s, &opts, rem, &r.as_ref().map(|_| ()).map_err(clone_err));
    match r { Ok(v) => Ok(json!({ "ok": true, "path": v["path"], "items": v["items"] })), Err(e) => Ok(auth_fail(&e)) }
}
fn clone_err(e: &anyhow::Error) -> anyhow::Error { match e.downcast_ref::<ssh::DialErr>() { Some(d) => d.clone().into(), None => anyhow::anyhow!(e.to_string()) } }
fn okr(p: &str) -> R<&str> { if p.len() > 4096 || p.contains('\0') { Err("bad path".into()) } else { Ok(p) } }
#[tauri::command] pub async fn fs_list(st: S<'_>, id: String, dir: String) -> R<Value> { let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?; ssh::list(&x, okr(&dir)?).await.map_err(es) }
#[tauri::command] pub async fn fs_read(st: S<'_>, id: String, p: String) -> R<Value> { let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?; ssh::read_text(&x, okr(&p)?).await.map_err(es) }
#[tauri::command] pub async fn fs_mkdir(st: S<'_>, id: String, p: String) -> R<bool> { let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?; x.sftp.create_dir(okr(&p)?).await.map_err(es)?; Ok(true) }
#[tauri::command] pub async fn fs_rename(st: S<'_>, id: String, a: String, b: String) -> R<bool> { let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?; x.sftp.rename(okr(&a)?, okr(&b)?).await.map_err(es)?; Ok(true) }
#[tauri::command]
pub async fn fs_delete(st: S<'_>, id: String, p: String, is_dir: bool, recursive: bool) -> R<u64> {
    let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?; okr(&p)?;
    if is_dir { if recursive { return ssh::rm_tree(&x, &p).await.map_err(es); } x.sftp.remove_dir(&p).await.map_err(es)?; return Ok(1); }
    x.sftp.remove_file(&p).await.map_err(es)?; Ok(1)
}
#[tauri::command] pub async fn fs_close(st: S<'_>, id: String) -> R<bool> { st.ssh.close(&format!("fs:{}", id)).await; Ok(true) }
#[tauri::command] pub async fn fs_image(st: S<'_>, id: String, p: String) -> R<Value> {
    let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?;
    let b = ssh::read_buf(&x, okr(&p)?, 25 << 20).await.map_err(es)?;
    Ok(json!({ "size": b.len(), "url": data_url(&b).map_err(es)? }))
}

fn chat_sid(id: &str) -> String { format!("chat:{}", id) }
async fn ensure_chat(st: &St, s: &Value, auth: &Value) -> anyhow::Result<(Arc<ssh::Sess>, String)> {
    let sid = chat_sid(s["id"].as_str().unwrap_or(""));
    if let Some(x) = st.ssh.alive(&sid).await { if let Some(h) = st.chat_home.lock().await.get(&sid) { return Ok((x, h.clone())); } }
    let (d, rem) = dial_opts(st, s, auth);
    let r = st.ssh.open(&sid, s, &d).await;
    after_dial(st, s, auth, rem, &r.as_ref().map(|_| ()).map_err(clone_err));
    let x = r?;
    let home = x.sftp.canonicalize(".").await?;
    st.chat_home.lock().await.insert(sid, home.clone());
    Ok((x, home))
}
// путь на сервере: '' / '~' → домашняя, '~/x' → дом/x, относительный → от base (по умолчанию дом)
fn resolve_remote(home: &str, p: &str, base: Option<&str>) -> String {
    let p = p.trim();
    if p.is_empty() || p == "~" { return home.into(); }
    if let Some(r) = p.strip_prefix("~/") { return format!("{}/{}", home.trim_end_matches('/'), r); }
    if p.starts_with('/') { return p.into(); }
    format!("{}/{}", base.unwrap_or(home).trim_end_matches('/'), p.trim_start_matches("./"))
}
fn ok_local(f: &str) -> R<PathBuf> { let p = PathBuf::from(lim(f, 4096)?); if !p.is_absolute() { return Err("путь не абсолютный".into()); } Ok(p) }

fn tree_size(p: &Path, total: &mut u64, count: &mut u64) {
    if let Ok(m) = std::fs::metadata(p) {
        if m.is_file() { *total += m.len(); *count += 1; }
        else if m.is_dir() { if let Ok(rd) = std::fs::read_dir(p) { for e in rd.flatten() { tree_size(&e.path(), total, count); } } }
    }
}
async fn put_tree(x: &ssh::Sess, local: &Path, remote: &str, tick: &mut (dyn FnMut(u64, Option<&str>) + Send)) -> anyhow::Result<()> {
    let m = std::fs::metadata(local)?;
    if m.is_file() {
        let name = basename(&local.to_string_lossy());
        ssh::upload_file(x, local, remote, |n| tick(n, None)).await?;
        tick(0, Some(&name));
        return Ok(());
    }
    if !m.is_dir() { return Ok(()); }
    let _ = x.sftp.create_dir(remote).await;
    for e in std::fs::read_dir(local)?.flatten() {
        let n = e.file_name().to_string_lossy().into_owned();
        Box::pin(put_tree(x, &e.path(), &format!("{}/{}", remote, n), tick)).await?;
    }
    Ok(())
}
fn take_job(st: &St, job_id: &Option<String>) -> R<Option<Vec<PathBuf>>> {
    let Some(j) = job_id else { return Ok(None) };
    let mut jobs = st.jobs.lock();
    let job = jobs.get_mut(j).ok_or("подготовка устарела — нажми «Загрузить» ещё раз")?;
    if job.uploads.is_empty() { return Err("после очистки отправлять нечего".into()); }
    job.busy = true;
    Ok(Some(job.uploads.clone()))
}
fn drop_job(st: &St, job_id: &Option<String>) { if let Some(j) = job_id { if let Some(job) = st.jobs.lock().remove(j) { rm_shred(&job.dir); } } }

#[tauri::command]
pub async fn chat_put(app: AppHandle, st: S<'_>, id: String, files: Vec<String>, dir: String, job_id: Option<String>, auth: Option<Value>, up_id: Option<Value>) -> R<Value> {
    if dir.len() > 1024 || dir.contains('\0') { return Err("недопустимая папка".into()); }
    let locals: Vec<PathBuf> = match take_job(&st, &job_id)? { Some(u) => u, None => {
        if files.is_empty() || files.len() > 200 { return Err("нет файлов".into()); }
        files.iter().map(|f| ok_local(f)).collect::<R<Vec<_>>>()?
    } };
    let (mut total, mut count) = (0u64, 0u64);
    for l in &locals { tree_size(l, &mut total, &mut count); }
    let s = st.server(&id)?;
    let auth = auth.unwrap_or(json!({}));
    let r: Value = match ensure_chat(&st, &s, &auth).await {
        Err(e) => auth_fail(&e),
        Ok((x, home)) => {
            let res = async {
                let target = resolve_remote(&home, &dir, None);
                ssh::mkdirp(&x, &target).await?;
                let (mut bytes, mut done, mut last) = (0u64, 0u64, Instant::now() - Duration::from_secs(1));
                let a = app.clone(); let upid = up_id.clone();
                let mut cur = String::new();
                let mut tick = |n: u64, fin: Option<&str>| {
                    bytes += n;
                    if let Some(name) = fin { done += 1; cur = name.to_string(); }
                    if fin.is_some() || last.elapsed() > Duration::from_millis(120) {
                        last = Instant::now();
                        let _ = a.emit("chat:progress", json!({ "upId": upid, "bytes": bytes, "total": total, "done": done, "count": count, "name": cur }));
                    }
                };
                let mut paths = vec![];
                for f in &locals {
                    let rp = format!("{}/{}", target.trim_end_matches('/'), basename(&f.to_string_lossy()));
                    put_tree(&x, f, &rp, &mut tick).await?;
                    paths.push(rp);
                }
                anyhow::Ok(json!({ "ok": true, "paths": paths, "dir": target }))
            }.await;
            match res { Ok(v) => v, Err(e) => { if st.ssh.alive(&chat_sid(&id)).await.is_none() { st.chat_home.lock().await.remove(&chat_sid(&id)); } json!({ "ok": false, "error": e.to_string() }) } }
        }
    };
    drop_job(&st, &job_id);
    Ok(r)
}

#[tauri::command]
pub async fn server_img_paste(st: S<'_>, id: String, local_path: String, auth: Option<Value>) -> R<Value> {
    let lp = ok_local(&local_path)?;
    if !lp.exists() { return Err("файла нет".into()); }
    let s = st.server(&id)?;
    let (x, home) = match ensure_chat(&st, &s, &auth.unwrap_or(json!({}))).await { Ok(v) => v, Err(e) => return Ok(auth_fail(&e)) };
    let dir = format!("{}/.netrunner-paste", home.trim_end_matches('/'));
    let _ = x.sftp.create_dir(&dir).await;
    // без пробелов (иначе путь уходит в кавычках и агент не узнаёт картинку)
    let name: String = basename(&lp.to_string_lossy()).chars().map(|c| if c == '\0' || c == '/' { '_' } else if c.is_whitespace() || c == '\u{a0}' || c == '\u{202f}' { '_' } else { c }).collect();
    let remote = format!("{}/{}", dir, name);
    match ssh::upload_file(&x, &lp, &remote, |_| {}).await { Ok(()) => Ok(json!({ "ok": true, "path": remote })), Err(e) => Ok(json!({ "ok": false, "error": e.to_string() })) }
}

#[tauri::command]
pub async fn chat_image(st: S<'_>, id: String, p: String, cwd: String, auth: Option<Value>) -> R<Value> {
    let want = lim(&p, 4096)?.to_string();
    if !is_img_ext(&want) { return Err("не похоже на картинку".into()); }
    let s = st.server(&id)?;
    let (x, home) = match ensure_chat(&st, &s, &auth.unwrap_or(json!({}))).await { Ok(v) => v, Err(e) => return Ok(auth_fail(&e)) };
    let base = if cwd.is_empty() || cwd.len() > 4096 { home.clone() } else { resolve_remote(&home, &cwd, None) };
    let mut tries = vec![resolve_remote(&home, &want, Some(&base)), resolve_remote(&home, &want, None)];
    tries.dedup();
    let mut last = String::from("нет файла");
    for rp in tries {
        match ssh::read_buf(&x, &rp, 25 << 20).await {
            Ok(b) => return match data_url(&b) { Ok(u) => Ok(json!({ "ok": true, "path": rp, "size": b.len(), "url": u })), Err(e) => Ok(json!({ "ok": false, "error": e.to_string() })) },
            Err(e) => last = e.to_string(),
        }
    }
    Ok(json!({ "ok": false, "error": last }))
}

#[tauri::command]
pub async fn local_image(st: S<'_>, p: String, profile_id: String, cwd: String, pty_cwd: String) -> R<Value> {
    let mut want = lim(&p, 4096)?.to_string();
    if want.to_lowercase().starts_with("file://") { want = want[7..].to_string(); }
    if !is_img_ext(&want) { return Err("не похоже на картинку".into()); }
    want = percent_encoding::percent_decode_str(&want).decode_utf8().map(|c| c.into_owned()).unwrap_or(want);
    if is_win() { if let Some(c) = regex::Regex::new(r"^/([A-Za-z]:)").unwrap().captures(&want.clone()) { want = format!("{}{}", &c[1], &want[c[0].len()..]); } }
    let prof_cwd = st.cfg.lock()["profiles"].as_array().and_then(|a| a.iter().find(|x| x["id"] == profile_id.as_str()).map(|x| cfg::expand_cwd(&x["cwd"])));
    let mut bases: Vec<PathBuf> = vec![];
    if !pty_cwd.is_empty() { bases.push(PathBuf::from(&pty_cwd)); }
    if !cwd.is_empty() { bases.push(expand(&cwd)); }
    if let Some(pc) = prof_cwd { bases.push(pc); }
    bases.push(home());
    let w = expand(&want);
    let tries: Vec<PathBuf> = if w.is_absolute() { vec![w] } else { bases.iter().map(|b| b.join(&want)).collect() };
    for f in tries {
        let Ok(m) = std::fs::metadata(&f) else { continue };
        if !m.is_file() { continue; }
        if m.len() > 25 << 20 { return Ok(json!({ "ok": false, "error": "картинка больше 25 МБ" })); }
        let b = std::fs::read(&f).map_err(es)?;
        return Ok(match data_url(&b) { Ok(u) => json!({ "ok": true, "path": f.to_string_lossy(), "size": m.len(), "url": u }), Err(e) => json!({ "ok": false, "error": e.to_string() }) });
    }
    Ok(json!({ "ok": false, "error": "нет файла" }))
}

// ─── диалоги ───
async fn blocking<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> T { tokio::task::spawn_blocking(f).await.expect("dialog") }
#[tauri::command]
pub async fn files_pick(app: AppHandle, title: String) -> R<Vec<String>> {
    use tauri_plugin_dialog::DialogExt;
    let t: String = if title.is_empty() { "Файлы".into() } else { title.chars().take(80).collect() };
    let r = blocking(move || { let mut d = app.dialog().file().set_title(t); if let Some(w) = win(&app) { d = d.set_parent(&w); } d.blocking_pick_files() }).await;
    Ok(r.unwrap_or_default().into_iter().filter_map(|p| p.into_path().ok()).map(|p| p.to_string_lossy().into_owned()).collect())
}
async fn save_dialog(app: &AppHandle, title: &str, name: &str) -> Option<PathBuf> {
    use tauri_plugin_dialog::DialogExt;
    let (a, t, n) = (app.clone(), title.to_string(), name.to_string());
    blocking(move || { let mut d = a.dialog().file().set_title(t).set_file_name(n); if let Some(w) = win(&a) { d = d.set_parent(&w); } d.blocking_save_file() }).await.and_then(|p| p.into_path().ok())
}
#[tauri::command]
pub async fn file_save_data(app: AppHandle, name: String, url: String) -> R<Value> {
    let c = regex::Regex::new(r"^data:[\w+./-]+;base64,([A-Za-z0-9+/=]+)$").unwrap().captures(lim(&url, 40 << 20)?).ok_or("нечего сохранять")?;
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD.decode(&c[1]).map_err(es)?;
    let nm = safe_name(&basename(if name.is_empty() { "image" } else { &name }));
    let Some(f) = save_dialog(&app, "Сохранить", &nm).await else { return Ok(json!({ "canceled": true })) };
    std::fs::write(&f, bytes).map_err(es)?;
    Ok(json!({ "saved": f.to_string_lossy() }))
}
#[tauri::command]
pub async fn fs_download(app: AppHandle, st: S<'_>, id: String, remote: String, name: String) -> R<Value> {
    let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?; okr(&remote)?;
    let Some(f) = save_dialog(&app, "Скачать с сервера", &basename(if name.is_empty() { &remote } else { &name })).await else { return Ok(json!({ "canceled": true })) };
    ssh::download_file(&x, &remote, &f).await.map_err(es)?;
    Ok(json!({ "saved": f.to_string_lossy() }))
}
#[tauri::command]
pub async fn fs_download_dir(app: AppHandle, st: S<'_>, id: String, remote: String, name: String) -> R<Value> {
    use tauri_plugin_dialog::DialogExt;
    let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?; okr(&remote)?;
    let a = app.clone();
    let Some(dir) = blocking(move || { let mut d = a.dialog().file().set_title("Куда сохранить папку"); if let Some(w) = win(&a) { d = d.set_parent(&w); } d.blocking_pick_folder() }).await.and_then(|p| p.into_path().ok()) else { return Ok(json!({ "canceled": true })) };
    let base = safe_name(&basename(if name.is_empty() { &remote } else { &name }));
    let local_root = dir.join(if base.is_empty() { "download".into() } else { base });
    let (files, bytes) = ssh::download_tree(&x, &remote, &local_root).await.map_err(es)?;
    Ok(json!({ "saved": local_root.to_string_lossy(), "files": files, "bytes": bytes }))
}
#[tauri::command]
pub async fn fs_upload(st: S<'_>, id: String, dir: String, files: Vec<String>, job_id: Option<String>) -> R<Value> {
    let x = st.ssh.get(&format!("fs:{}", id)).await.map_err(es)?; okr(&dir)?;
    let list: Vec<PathBuf> = match take_job(&st, &job_id)? { Some(u) => u, None => files.iter().map(|f| ok_local(f)).collect::<R<Vec<_>>>()? };
    if list.is_empty() { drop_job(&st, &job_id); return Err("нет файлов".into()); }
    let mut paths = vec![];
    let res = async {
        for f in &list { let rp = format!("{}/{}", dir.trim_end_matches('/'), basename(&f.to_string_lossy())); put_tree(&x, f, &rp, &mut |_, _| {}).await?; paths.push(rp); }
        anyhow::Ok(())
    }.await;
    drop_job(&st, &job_id);
    res.map_err(es)?;
    Ok(json!({ "count": paths.len(), "paths": paths }))
}

// ─── подготовка загрузки: копии без метаданных (meta_strip.py) + проверка кода на следы ───
const SKIP_DIRS: [&str; 8] = ["__pycache__", ".git", ".svn", ".hg", ".idea", ".vscode", ".pytest_cache", ".mypy_cache"];
fn py_exe(st: &St) -> String { let c = st.cfg.lock(); c["python"].as_str().or(c["voice"]["python"].as_str()).unwrap_or("python").to_string() }
#[tauri::command]
pub async fn upload_prepare(st: S<'_>, files: Vec<String>) -> R<Value> {
    if files.is_empty() || files.len() > 200 { return Err("нет файлов".into()); }
    let dir = st.tmp.join(format!("up-{}", rand_hex(6)));
    let (mut list, mut uploads, mut notes) = (vec![], vec![], vec![]);
    let mut count = 0usize;
    for (i, f) in files.iter().enumerate() {
        let src = ok_local(f)?;
        let m = std::fs::metadata(&src).map_err(es)?;
        let top = dir.join(i.to_string()).join(src.file_name().ok_or("bad path")?);
        if m.is_file() { list.push(json!({ "src": src, "dst": top })); uploads.push(top); continue; }
        std::fs::create_dir_all(&top).map_err(es)?;
        let mut stack = vec![(src.clone(), PathBuf::new())];
        while let Some((d, rel)) = stack.pop() {
            for e in std::fs::read_dir(&d).map_err(es)?.flatten() {
                let (p, name) = (e.path(), e.file_name().to_string_lossy().into_owned());
                let ft = e.file_type().map_err(es)?;
                if ft.is_dir() {
                    if SKIP_DIRS.contains(&name.as_str()) { notes.push(json!({ "src": p, "kind": "dir", "skip": if name == ".git" { "папка .git: вся история с твоим именем и email — не отправляю" } else { "служебная папка — не отправляю" } })); continue; }
                    stack.push((p, rel.join(&name)));
                } else if ft.is_file() {
                    count += 1; if count > 5000 { return Err("больше 5000 файлов — отправь архивом".into()); }
                    list.push(json!({ "src": p, "dst": top.join(&rel).join(&name) }));
                }
            }
        }
        uploads.push(top);
    }
    let res: Vec<Value> = if list.is_empty() { vec![] } else {
        use tokio::io::AsyncWriteExt;
        let mut ch = tcmd(py_exe(&st)).arg(st.root.join("meta_strip.py")).env("PYTHONIOENCODING", "utf-8")
            .stdin(std::process::Stdio::piped()).stdout(std::process::Stdio::piped()).stderr(std::process::Stdio::piped())
            .spawn().map_err(|e| format!("python не запустился: {}", e))?;
        let mut si = ch.stdin.take().unwrap();
        si.write_all(serde_json::to_string(&list).unwrap().as_bytes()).await.map_err(es)?; drop(si);
        let o = ch.wait_with_output().await.map_err(es)?;
        serde_json::from_slice(&o.stdout).map_err(|_| format!("очистка не удалась: {}", String::from_utf8_lossy(&o.stderr).trim().lines().last().unwrap_or("ошибка")))?
    };
    let has = |r: &Value, k: &str| match &r[k] { Value::Array(a) => !a.is_empty(), Value::String(s) => !s.is_empty(), _ => false };
    let report: Vec<Value> = notes.iter().chain(res.iter()).filter(|r| has(r, "removed") || has(r, "warn") || has(r, "error") || has(r, "skip") || has(r, "leaks"))
        .map(|r| json!({ "name": r["src"], "kind": r["kind"], "removed": r["removed"].as_array().cloned().unwrap_or_default(), "warn": r["warn"].as_str().unwrap_or(""),
            "error": r["error"].as_str().unwrap_or(""), "skip": r["skip"].as_str().unwrap_or(""),
            "leaks": r["leaks"].as_array().cloned().unwrap_or_default().iter().map(|l| json!({ "line": l["line"], "what": l["what"], "frag": l["frag"] })).collect::<Vec<_>>() })).collect();
    let final_up: Vec<PathBuf> = uploads.into_iter().filter(|u| u.exists()).collect();
    let job_id = rand_hex(8);
    let ready = final_up.len();
    st.jobs.lock().insert(job_id.clone(), Job { dir: dir.clone(), uploads: final_up, busy: false });
    let (stc, jid) = (st.inner().clone(), job_id.clone());
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(30 * 60)).await;
        let j = { let mut m = stc.jobs.lock(); if m.get(&jid).map(|j| !j.busy).unwrap_or(false) { m.remove(&jid) } else { None } };
        if let Some(j) = j { rm_shred(&j.dir); }
    });
    let problems = report.iter().filter(|r| has(r, "error") || has(r, "warn") || has(r, "leaks")).count();
    Ok(json!({ "jobId": job_id, "files": list.len(), "cleaned": res.iter().filter(|r| has(r, "removed")).count(), "problems": problems, "ready": ready, "report": report }))
}
#[tauri::command] pub fn upload_discard(st: S, job_id: String) -> bool {
    let j = { let mut m = st.jobs.lock(); if m.get(&job_id).map(|j| !j.busy).unwrap_or(false) { m.remove(&job_id) } else { None } };
    if let Some(j) = j { rm_shred(&j.dir); }
    true
}

// ─── git там, где работает агент ───
fn shq(v: &str) -> String { format!("'{}'", v.replace('\'', "'\\''")) }
async fn git_run(st: &St, t: &Value, args: &[String], max: usize) -> Value {
    if let Some(sv) = t["server"].as_str() {
        let Ok(s) = st.server(sv) else { return json!({ "ok": false, "error": "нет такого сервера" }) };
        let (x, home) = match ensure_chat(st, &s, &t["auth"]).await { Ok(v) => v, Err(e) => return auth_fail(&e) };
        let dir = resolve_remote(&home, t["dir"].as_str().unwrap_or(""), None);
        let c = format!("git -C {} {}", shq(&dir), args.iter().map(|a| shq(a)).collect::<Vec<_>>().join(" "));
        return match ssh::exec(&x, &c, max).await { Ok((code, out, err)) => json!({ "ok": true, "dir": dir, "code": code, "out": out, "err": err }), Err(e) => json!({ "ok": false, "error": e.to_string() }) };
    }
    let mut dir = t["dir"].as_str().filter(|x| !x.is_empty()).map(|x| expand(x).to_string_lossy().into_owned()).unwrap_or_default();
    if dir.is_empty() { if let Some(p) = t["pty"].as_u64() { dir = pty_cwd_of(st, p as u32).await; } }
    if dir.is_empty() { if let Some(h) = t["hint"].as_str().filter(|x| !x.is_empty()) { dir = expand(h).to_string_lossy().into(); } }
    if dir.is_empty() { dir = home().to_string_lossy().into(); }
    let r = tokio::time::timeout(Duration::from_secs(15), tcmd("git").arg("-C").arg(&dir).args(args).current_dir(&dir).output()).await;
    match r {
        Ok(Ok(o)) => { let mut out = String::from_utf8_lossy(&o.stdout).into_owned(); cut_utf8(&mut out, max); json!({ "ok": true, "dir": dir, "code": o.status.code().unwrap_or(1), "out": out, "err": String::from_utf8_lossy(&o.stderr).trim() }) }
        Ok(Err(e)) => json!({ "ok": true, "dir": dir, "code": 1, "out": "", "err": e.to_string() }),
        Err(_) => json!({ "ok": true, "dir": dir, "code": 1, "out": "", "err": "git: таймаут" }),
    }
}
fn sv(a: &[&str]) -> Vec<String> { a.iter().map(|x| x.to_string()).collect() }
#[tauri::command]
pub async fn git_status(st: S<'_>, target: Value) -> R<Value> {
    let r = git_run(&st, &target, &sv(&["status", "--porcelain=v1", "-uall", "--no-renames"]), 1 << 20).await;
    if r["ok"] != true { return Ok(r); }
    let err = r["err"].as_str().unwrap_or("");
    if r["code"] != 0 { return Ok(json!({ "ok": false, "error": if err.to_lowercase().contains("not a git repository") { format!("не git-репозиторий: {}", r["dir"].as_str().unwrap_or("")) } else if err.is_empty() { "git не сработал (установлен?)".into() } else { err.to_string() } })); }
    let top = git_run(&st, &target, &sv(&["rev-parse", "--show-toplevel", "--abbrev-ref", "HEAD"]), 4096).await;
    let t = top["out"].as_str().unwrap_or("").trim().to_string();
    let mut it = t.lines();
    let (root, branch) = (it.next().unwrap_or("").to_string(), it.next().unwrap_or("").to_string());
    let files: Vec<Value> = r["out"].as_str().unwrap_or("").lines().filter(|l| l.len() > 3).take(2000).map(|l| {
        let (stt, rest) = (&l[..2], &l[3..]);
        let p = rest.rsplit(" -> ").next().unwrap_or(rest);
        let p = p.strip_prefix('"').and_then(|x| x.strip_suffix('"')).unwrap_or(p);
        json!({ "st": stt, "path": p })
    }).collect();
    Ok(json!({ "ok": true, "dir": r["dir"], "root": if root.is_empty() { r["dir"].clone() } else { json!(root) }, "branch": branch, "files": files }))
}
#[tauri::command]
pub async fn git_diff(st: S<'_>, target: Value, file: String, untracked: bool) -> R<Value> {
    let f = lim(&file, 4096)?.to_string();
    let args = if untracked { sv(&["diff", "--no-color", "--no-index", "--", "/dev/null", &f]) } else { sv(&["diff", "--no-color", "HEAD", "--", &f]) };
    let mut r = git_run(&st, &target, &args, 1 << 20).await;
    let err = r["err"].as_str().unwrap_or("").to_lowercase();
    if r["ok"] == true && !untracked && r["code"] != 0 && (err.contains("bad revision") || err.contains("unknown revision")) {
        r = git_run(&st, &target, &sv(&["diff", "--no-color", "--cached", "--", &f]), 1 << 20).await;
    }
    if r["ok"] != true { return Ok(r); }
    let out = r["out"].as_str().unwrap_or("").to_string();
    Ok(json!({ "ok": true, "truncated": out.len() >= (1 << 20) - 1, "diff": out }))
}

// ─── проброс портов: порт на сервере → 127.0.0.1 у себя через тот же туннель ───
#[tauri::command]
pub async fn port_open(st: S<'_>, id: String, remote: u16, local: Option<u16>, auth: Option<Value>) -> R<Value> {
    let lp = local.unwrap_or(remote);
    if remote == 0 || lp < 1024 { return Err("bad arg".into()); }
    if let Some(f) = st.fwds.lock().get(&lp) {
        if f.id == id && f.remote == remote { return Ok(json!({ "ok": true, "local": lp, "remote": remote, "already": true })); }
        return Ok(json!({ "ok": false, "error": format!("локальный порт {} уже занят другим пробросом", lp) }));
    }
    let s = st.server(&id)?;
    if let Err(e) = ensure_chat(&st, &s, &auth.unwrap_or(json!({}))).await { return Ok(auth_fail(&e)); }
    let l = match tokio::net::TcpListener::bind(("127.0.0.1", lp)).await {
        Ok(l) => l,
        Err(e) => return Ok(json!({ "ok": false, "error": if e.kind() == std::io::ErrorKind::AddrInUse { format!("порт {} у тебя уже занят — выбери другой", lp) } else { e.to_string() } })),
    };
    let stc = st.inner().clone();
    let task = tauri::async_runtime::spawn(async move {
        while let Ok((sock, _)) = l.accept().await {
            let (stc, s) = (stc.clone(), s.clone());
            tokio::spawn(async move {
                // сессия отвалилась — переподключаемся без вопросов (ключ)
                let x = match ensure_chat(&stc, &s, &json!({})).await { Ok((x, _)) => x, Err(_) => return };
                let _ = ssh::forward(&x, sock, remote).await;
            });
        }
    });
    let abort = task.inner().abort_handle();
    st.fwds.lock().insert(lp, Fwd { abort, id, remote });
    Ok(json!({ "ok": true, "local": lp, "remote": remote }))
}
#[tauri::command] pub fn port_close(st: S, local: u16) -> bool { if let Some(f) = st.fwds.lock().remove(&local) { f.abort.abort(); } true }
#[tauri::command] pub fn port_list(st: S) -> Value { json!(st.fwds.lock().iter().map(|(l, f)| json!({ "local": l, "remote": f.remote, "id": f.id })).collect::<Vec<_>>()) }

// обрезка по байтам, но не посреди буквы: String::truncate там паникует, а паника закрывает всю панель
fn cut_utf8(s: &mut String, max: usize) { let mut n = max.min(s.len()); while !s.is_char_boundary(n) { n -= 1; } s.truncate(n); }
fn take(s: &str, n: usize) -> String { s.chars().take(n).collect() }

// ─── визуальный конфиг ───
const SHELLS: [&str; 11] = ["cmd.exe", "powershell.exe", "pwsh.exe", "wsl.exe", "bash.exe", "git-bash.exe", "zsh", "bash", "sh", "fish", "pwsh"];
#[tauri::command]
pub fn cfg_save_profiles(st: S, list: Vec<Value>, def: Option<String>) -> R<Value> {
    if list.is_empty() || list.len() > 40 { return Err("профили: от 1 до 40".into()); }
    let mut ids = std::collections::HashSet::new();
    let mut out = vec![];
    for (i, p) in list.iter().enumerate() {
        let id = p["id"].as_str().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).unwrap_or(format!("p{}", i));
        if id.len() > 32 { return Err("bad arg".into()); }
        if !ids.insert(id.clone()) { return Err(format!("повтор id «{}»", id)); }
        let shell = p["shell"].as_str().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).unwrap_or_else(cfg::sh);
        if !SHELLS.contains(&basename(&shell).to_lowercase().as_str()) && !Path::new(&shell).exists() { return Err(format!("не найдена оболочка «{}»", shell)); }
        let cwd = p["cwd"].as_str().map(|x| x.trim().to_string()).filter(|x| !x.is_empty()).unwrap_or("~".into());
        let args: Vec<String> = p["args"].as_array().map(|a| a.iter().take(40).filter_map(|x| x.as_str().map(|s| take(s, 1024))).collect()).unwrap_or_default();
        let color = p["color"].as_str().filter(|c| regex::Regex::new(r"^#[0-9a-fA-F]{6}$").unwrap().is_match(c)).unwrap_or("#5CE1E6");
        let name = p["name"].as_str().map(|x| take(x.trim(), 60)).filter(|x| !x.is_empty()).unwrap_or(id.clone());
        out.push(json!({ "id": id, "name": name, "shell": shell, "args": args, "cwd": cwd, "color": color }));
    }
    {
        let mut c = st.cfg.lock();
        c["profiles"] = json!(out);
        let has = |x: &str| out.iter().any(|p| p["id"] == x);
        if let Some(d) = def.filter(|d| has(d)) { c["defaultProfile"] = json!(d); }
        else if !has(c["defaultProfile"].as_str().unwrap_or("")) { c["defaultProfile"] = out[0]["id"].clone(); }
    }
    st.save_cfg(); Ok(public(&st))
}
#[tauri::command]
pub fn cfg_save_quick(st: S, list: Vec<Value>) -> R<Value> {
    if list.len() > 60 { return Err("слишком много команд".into()); }
    let q: Vec<Value> = list.iter().map(|q| json!({ "label": q["label"].as_str().map(|x| take(x.trim(), 40)).filter(|x| !x.is_empty()).unwrap_or("—".into()), "send": take(q["send"].as_str().unwrap_or(""), 2048) })).collect();
    st.cfg.lock()["quick"] = json!(q); st.save_cfg(); Ok(public(&st))
}
#[tauri::command]
pub fn cfg_save_prompts(st: S, list: Vec<Value>) -> R<Value> {
    if list.len() > 60 { return Err("промпты: до 60".into()); }
    let q: Vec<Value> = list.iter().filter(|q| q["label"].is_string() && q["text"].as_str().map(|t| !t.trim().is_empty()).unwrap_or(false))
        .map(|q| json!({ "label": take(q["label"].as_str().unwrap(), 60).trim(), "text": take(q["text"].as_str().unwrap(), 8000) }))
        .map(|mut q| { if q["label"].as_str().map(|x| x.is_empty()).unwrap_or(true) { q["label"] = json!("промпт"); } q }).collect();
    st.cfg.lock()["prompts"] = json!(q); st.save_cfg(); Ok(public(&st))
}
#[tauri::command]
pub fn session_save(st: S, list: Vec<Value>) -> R<bool> {
    if st.cfg.lock()["session"]["restore"].as_bool() == Some(false) { return Ok(true); }
    if list.len() > 40 { return Err("bad".into()); }
    let tabs: Vec<Value> = list.iter().filter(|t| (t["kind"] == "profile" || t["kind"] == "server") && t["ref"].is_string())
        .map(|t| json!({ "kind": t["kind"], "ref": take(t["ref"].as_str().unwrap(), 64), "active": t["active"].as_bool().unwrap_or(false) })).collect();
    st.cfg.lock()["session"]["tabs"] = json!(tabs); st.save_cfg(); Ok(true)
}
#[tauri::command]
pub fn cfg_save_settings(app: AppHandle, st: S, p: Value) -> R<Value> {
    {
        let mut c = st.cfg.lock();
        if p["font"].is_object() {
            let sz = p["font"]["size"].as_i64().ok_or("bad arg")?; if !(7..=40).contains(&sz) { return Err("bad arg".into()); }
            c["font"]["size"] = json!(sz);
            if let Some(f) = p["font"]["family"].as_str().filter(|x| !x.is_empty()) { c["font"]["family"] = json!(take(f, 80)); }
            if let Some(lh) = p["font"]["lineHeight"].as_f64() { c["font"]["lineHeight"] = json!(lh.clamp(1.0, 2.0)); }
        }
        if let Some(o) = p["background"]["opacity"].as_f64() { c["background"]["opacity"] = json!(o.clamp(0.0, 1.0)); }
        if let Some(sb) = p["scrollback"].as_i64() { c["scrollback"] = json!(sb.clamp(500, 200000)); }
        if p["notify"].is_object() {
            if let Some(n) = p["notify"]["idleSeconds"].as_i64() { c["notify"]["idleSeconds"] = json!(n.clamp(0, 120)); }
            if let Some(b) = p["notify"]["private"].as_bool() { c["notify"]["private"] = json!(b); }
        }
        if let Some(pv) = p["privacy"].as_object() {
            for k in ["wipeOnExit", "clearClipboardOnExit", "maskIp", "autoMask", "hideFromCapture", "hideCaptureOnStream", "maskSecrets"] { if let Some(v) = pv.get(k) { c["privacy"][k] = json!(v.as_bool().unwrap_or(false)); } }
        }
        if let Some(v) = p["metadata"].get("stripOnUpload") { c["metadata"]["stripOnUpload"] = json!(v.as_bool().unwrap_or(false)); }
        if let Some(v) = p["session"].get("restore") { let r = v.as_bool().unwrap_or(false); c["session"]["restore"] = json!(r); if !r { c["session"]["tabs"] = json!([]); } }
        if let Some(k) = p["keys"].as_object() {
            let names: Vec<String> = cfg::defaults()["keys"].as_object().unwrap().keys().cloned().collect();
            for n in names { if let Some(v) = k.get(&n).and_then(|v| v.as_str()) { c["keys"][&n] = json!(take(v, 40)); } }
        }
    }
    st.save_cfg(); apply_auto_mask(&app); Ok(public(&st))
}

// ─── зачистка ───
pub fn wipe_temp(st: &St) { if let Ok(rd) = std::fs::read_dir(&st.tmp) { for e in rd.flatten() { let p = e.path(); if p.is_dir() { rm_shred(&p) } else { shred(&p) } } } }
#[tauri::command]
pub fn wipe(app: AppHandle, st: S, opts: Value) -> bool {
    wipe_temp(&st);
    let _ = std::fs::create_dir_all(&st.tmp);
    if opts["clipboard"].as_bool() == Some(true) { if let Ok(mut c) = arboard::Clipboard::new() { let _ = c.clear(); } }
    if let Some(w) = win(&app) { let _ = w.clear_all_browsing_data(); }
    true
}

// ─── проверка приватности ───
#[tauri::command]
pub async fn privacy_start(app: AppHandle, st: S<'_>, id: String, cols: u16, rows: u16) -> R<Value> {
    crate::privacy::start(app, st.inner().clone(), id, cols.clamp(2, 1000), rows.clamp(2, 500)).await
}
pub fn tunnel_for_privacy(s: &Value) -> R<(String, Vec<String>, Vec<(String, String)>)> {
    let use_git = git_ssh();
    let (a, e) = tunnel_opts(s, use_git)?;
    Ok((ssh_exe(), a, e))
}
pub fn target_of(s: &Value) -> String { target(s) }

#[cfg(test)]
mod tests {
    #[test]
    fn cut_keeps_letters_whole() {
        for (max, want) in [(0, ""), (1, ""), (2, "ж"), (3, "ж"), (99, "жук")] { let mut s = "жук".to_string(); super::cut_utf8(&mut s, max); assert_eq!(s, want); }
    }
}
