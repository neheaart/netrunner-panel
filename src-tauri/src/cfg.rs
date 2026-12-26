// Конфиг: config.json в папке данных панели (Windows: %APPDATA%\NETRUNNER-Panel).
// Храним как serde_json::Value, чтобы не терять поля, которых эта сборка не знает.
use crate::util::{expand, is_mac, is_win};
use crate::{crypt, proxy};
use serde_json::{json, Value};
use std::path::PathBuf;

pub fn sh() -> String {
    if is_win() { "cmd.exe".into() } else { std::env::var("SHELL").unwrap_or_else(|_| if is_mac() { "/bin/zsh".into() } else { "/bin/bash".into() }) }
}
fn run_in(cmd: &str) -> (String, Vec<String>) {
    if is_win() { ("cmd.exe".into(), vec!["/k".into(), cmd.into()]) } else { let s = sh(); (s.clone(), vec!["-l".into(), "-c".into(), format!("{}; exec {} -l", cmd, s)]) }
}
pub fn default_python() -> String { if is_win() { "python".into() } else { "python3".into() } }

pub fn defaults() -> Value {
    let profiles = if is_win() {
        json!([
            { "id": "session", "name": "Claude --continue", "shell": "cmd.exe", "args": ["/k", "claude --continue"], "cwd": "~", "color": "#FF4655" },
            { "id": "claude", "name": "Claude", "shell": "cmd.exe", "args": ["/k", "claude"], "cwd": "~", "color": "#5CE1E6" },
            { "id": "cmd", "name": "CMD", "shell": "cmd.exe", "args": [], "cwd": "~", "color": "#C8303F" },
            { "id": "ps", "name": "PowerShell", "shell": "powershell.exe", "args": ["-NoLogo"], "cwd": "~", "color": "#5A9CFF" }
        ])
    } else {
        let (s1, a1) = run_in("claude"); let (s2, a2) = run_in("claude --continue");
        json!([
            { "id": "claude", "name": "Claude", "shell": s1, "args": a1, "cwd": "~", "color": "#5CE1E6" },
            { "id": "cont", "name": "Claude --continue", "shell": s2, "args": a2, "cwd": "~", "color": "#F3E600" },
            { "id": "shell", "name": if is_mac() { "zsh" } else { "bash" }, "shell": sh(), "args": ["-l"], "cwd": "~", "color": "#C8303F" }
        ])
    };
    let py = default_python();
    json!({
        "font": { "family": "CaskaydiaCove NFM", "size": 12, "lineHeight": 1.25 },
        "background": { "image": "", "opacity": 0.5 },
        "scrollback": 20000,
        "defaultProfile": "claude",
        "python": py,
        "profiles": profiles,
        "servers": [ { "id": "s1", "name": "Example server", "host": "example.com", "port": 22, "user": "root", "identityFile": "", "private": true, "strictCrypto": true } ],
        "quick": [
            { "label": "claude --continue", "send": "claude --continue\r" },
            { "label": "claude", "send": "claude\r" },
            { "label": "/clear", "send": "/clear\r" },
            { "label": "/resume", "send": "/resume\r" },
            { "label": "/compact", "send": "/compact\r" },
            { "label": "режим ⇧Tab", "send": "\u{1b}[Z" },
            { "label": "Esc", "send": "\u{1b}" },
            { "label": "Ctrl+C", "send": "\u{3}" }
        ],
        "voice": { "python": py, "model": "small", "language": "ru" },
        "notify": { "idleSeconds": 6, "private": false },
        "privacy": { "wipeOnExit": true, "clearClipboardOnExit": false, "maskIp": false, "autoMask": false, "hideFromCapture": false, "hideCaptureOnStream": true, "maskSecrets": false },
        "streamApps": ["obs64.exe", "obs32.exe", "obs.exe", "streamlabs obs.exe", "streamlabs.exe", "xsplit.core.exe", "xsplit.broadcaster.exe",
            "camtasia.exe", "camtasiastudio.exe", "camtasiarecorder.exe", "bandicam.exe", "manycam.exe", "nvidia share.exe",
            "action.exe", "screenrec.exe", "sharex.exe", "flashback.exe", "dsp.exe", "wecast.exe", "twitchstudio.exe"],
        "metadata": { "stripOnUpload": true },
        "prompts": [
            { "label": "ревью файла", "text": "Сделай ревью {file}: баги, опасные места, что упростить. Код не меняй, только список." },
            { "label": "объясни выделенное", "text": "Объясни, что тут происходит:\n{sel}" },
            { "label": "почини ошибку", "text": "Почини ошибку, найди причину, а не симптом:\n{clip}" },
            { "label": "тесты", "text": "Запусти тесты, почини упавшие. Не отключай и не пропускай тесты." },
            { "label": "коммит", "text": "Посмотри git diff и сделай коммит с понятным сообщением." },
            { "label": "план", "text": "Составь план для задачи: {ask:Какая задача?}\nСначала план, код — после моего ок." }
        ],
        "session": { "restore": true, "tabs": [] },
        "agents": { "permissionMode": "acceptEdits", "workspace": "~/netrunner-agents", "claudePath": "" },
        "keys": {
            "newTab": "Ctrl+Shift+T", "closeTab": "Ctrl+Shift+W", "nextTab": "Ctrl+Tab", "prevTab": "Ctrl+Shift+Tab",
            "sidebar": "Ctrl+Shift+B", "voice": "Ctrl+Shift+M", "wipe": "Ctrl+Shift+Delete", "privateTab": "Ctrl+Shift+N",
            "upload": "Ctrl+Shift+U", "attach": "Ctrl+Shift+O", "fontUp": "Ctrl+=", "fontDown": "Ctrl+-", "fontReset": "Ctrl+0",
            "palette": "Ctrl+Shift+P", "search": "Ctrl+Shift+F", "split": "Ctrl+Shift+D", "changes": "Ctrl+Shift+G"
        }
    })
}

const MERGE: [&str; 9] = ["keys", "font", "voice", "notify", "privacy", "background", "metadata", "session", "agents"];

pub fn file(data: &PathBuf) -> PathBuf { data.join("config.json") }

pub fn load(data: &PathBuf) -> Value {
    let f = file(data);
    let d = defaults();
    match std::fs::read_to_string(&f).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).filter(|v| v.is_object()) {
        Some(raw) => {
            let mut c = d.clone();
            for (k, v) in raw.as_object().unwrap() { c[k] = v.clone(); }
            for k in MERGE {
                let mut m = d[k].clone();
                if let Some(o) = raw.get(k).and_then(|v| v.as_object()) { for (kk, vv) in o { m[kk] = vv.clone(); } }
                c[k] = m;
            }
            c
        }
        None => {
            if f.exists() { let _ = std::fs::copy(&f, f.with_extension(format!("json.broken-{}", crate::util::now_ms()))); }
            let _ = save(data, &d);
            d
        }
    }
}

pub fn save(data: &PathBuf, c: &Value) -> anyhow::Result<()> {
    let f = file(data);
    let tmp = f.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(c)?)?;
    std::fs::rename(&tmp, &f)?;
    Ok(())
}

pub fn use_proxy(s: &Value) -> bool { s.get("proxyEnc").and_then(|v| v.as_str()).map(|x| !x.is_empty()).unwrap_or(false) && !s.get("proxyOff").and_then(|v| v.as_bool()).unwrap_or(false) }

fn proxy_label(s: &Value) -> String {
    let Some(enc) = s.get("proxyEnc").and_then(|v| v.as_str()).filter(|x| !x.is_empty()) else { return String::new() };
    match crypt::unseal(enc).ok().and_then(|raw| proxy::parse(&raw).ok().flatten()) { Some(p) => proxy::describe(&p), None => "прокси (не читается)".into() }
}

pub fn bg_url(c: &Value, root: &PathBuf) -> String {
    let img = c["background"]["image"].as_str().unwrap_or("");
    if img.is_empty() { return String::new(); }
    let p = PathBuf::from(img);
    // встроенная картинка — относительный путь от страницы (renderer/index.html); своя — data: URL
    if !p.is_absolute() {
        if root.join(&p).exists() || PathBuf::from("../").join(&p).exists() { return format!("../{}", img.replace('\\', "/")); }
        return format!("../{}", img.replace('\\', "/"));
    }
    match std::fs::read(&p) { Ok(b) => crate::util::data_url(&b).unwrap_or_default(), Err(_) => String::new() }
}

pub fn public(c: &Value, streaming: bool, root: &PathBuf) -> Value {
    let s = |v: &Value| v.as_str().unwrap_or("").to_string();
    json!({
        "font": c["font"], "background": { "opacity": c["background"]["opacity"], "url": bg_url(c, root) }, "scrollback": c["scrollback"],
        "defaultProfile": c["defaultProfile"], "keys": c["keys"], "notify": c["notify"], "privacy": c["privacy"], "metadata": c["metadata"], "streaming": streaming,
        "profiles": c["profiles"].as_array().cloned().unwrap_or_default().iter().map(|p| json!({ "id": p["id"], "name": p["name"], "color": p.get("color").cloned().unwrap_or(json!("#5CE1E6")) })).collect::<Vec<_>>(),
        "servers": c["servers"].as_array().cloned().unwrap_or_default().iter().map(|x| json!({
            "id": x["id"], "name": x["name"], "host": x["host"], "port": x["port"], "user": x["user"],
            "identityFile": s(&x["identityFile"]), "private": x["private"].as_bool().unwrap_or(false), "strictCrypto": x["strictCrypto"].as_bool() != Some(false),
            "hasProxy": x.get("proxyEnc").and_then(|v| v.as_str()).map(|v| !v.is_empty()).unwrap_or(false), "proxyOff": x["proxyOff"].as_bool().unwrap_or(false),
            "proxyLabel": proxy_label(x), "tmux": x["tmux"].as_bool().unwrap_or(false)
        })).collect::<Vec<_>>(),
        "prompts": c["prompts"].as_array().cloned().unwrap_or_default().iter().map(|q| json!({ "label": q["label"], "text": q["text"] })).collect::<Vec<_>>(),
        "session": { "restore": c["session"]["restore"].as_bool() != Some(false), "tabs": c["session"]["tabs"].as_array().cloned().unwrap_or_default() },
        "quick": c["quick"].as_array().cloned().unwrap_or_default().iter().enumerate().map(|(i, q)| json!({ "i": i, "label": q["label"], "send": q["send"] })).collect::<Vec<_>>(),
    })
}

pub fn expand_cwd(v: &Value) -> PathBuf { expand(v.as_str().unwrap_or("~")) }
