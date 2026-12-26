// Проверка приватности: реальный IP и IP выхода прокси, что видит сервер, журнал входа, история команд,
// нет ли прямого соединения мимо прокси, какое шифрование договорилось.
use crate::state::St;
use crate::util::{home, tcmd};
use crate::{cfg, cmds, crypt, proxy};
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;
use tauri::{AppHandle, Emitter};
use tokio::io::{AsyncReadExt, AsyncWriteExt};

const IP_SERVICES: [(&str, &str); 3] = [("api.ipify.org", "/"), ("icanhazip.com", "/"), ("ifconfig.me", "/ip")];

async fn https_get(p: Option<&proxy::Proxy>, host: &str, path: &str) -> anyhow::Result<String> {
    let io: proxy::BoxIo = match p {
        Some(p) => Box::new(proxy::connect_via(p, host, 443, Duration::from_secs(10)).await?.stream()),
        None => Box::new(proxy::tcp(host, 443, Duration::from_secs(10)).await?),
    };
    let fut = async {
        let mut s = proxy::tls_wrap(io, host).await?;
        s.write_all(format!("GET {} HTTP/1.1\r\nHost: {}\r\nUser-Agent: curl/8\r\nConnection: close\r\n\r\n", path, host).as_bytes()).await?;
        let mut v = Vec::new();
        let _ = s.read_to_end(&mut v).await;
        let t = String::from_utf8_lossy(&v).to_string();
        anyhow::Ok(t.splitn(2, "\r\n\r\n").nth(1).unwrap_or("").to_string())
    };
    tokio::time::timeout(Duration::from_secs(10), fut).await.map_err(|_| anyhow::anyhow!("таймаут"))?
}
async fn my_ip(p: Option<&proxy::Proxy>) -> Option<String> {
    let re = regex::Regex::new(r"(?i)(\d{1,3}(?:\.\d{1,3}){3}|[0-9a-f:]{6,})").unwrap();
    for (h, u) in IP_SERVICES {
        if let Ok(body) = https_get(p, h, u).await {
            if let Some(ip) = re.captures(&body).map(|c| c[1].to_string()) { if ip.parse::<std::net::IpAddr>().is_ok() { return Some(ip); } }
        }
    }
    None
}
async fn direct_conns(ip: &str) -> Option<usize> {
    let o = tcmd("netstat").args(["-ano", "-p", "TCP"]).output().await.ok()?;
    let t = String::from_utf8_lossy(&o.stdout).to_string();
    Some(t.lines().filter(|l| l.contains("ESTABLISHED") && l.split_whitespace().nth(2).map(|r| r.starts_with(&format!("{}:", ip))).unwrap_or(false)).count())
}
fn strip(s: &str) -> String {
    let a = regex::Regex::new(r"\x1b\[[0-9;?]*[A-Za-z]").unwrap().replace_all(s, "").to_string();
    regex::Regex::new(r"\x1b\][^\x07]*\x07").unwrap().replace_all(&a, "").to_string()
}

#[derive(Default)]
struct Probe { buf: String, sshc: Option<String>, log: Option<String>, hist: Option<String>, kex: Option<String>, cipher: Option<String>, conns: Option<Option<usize>>, name_host: bool, done: bool, tail: Vec<String>, pid: u32 }

pub async fn start(app: AppHandle, st: Arc<St>, id: String, cols: u16, rows: u16) -> Result<Value, String> {
    let s = st.server(&id)?;
    let p = if cfg::use_proxy(&s) { proxy::parse(&crypt::unseal(s["proxyEnc"].as_str().unwrap_or("")).map_err(|e| e.to_string())?).map_err(|e| e.to_string())? } else { None };
    let p2 = p.clone();
    let ips = tauri::async_runtime::spawn(async move { let real = my_ip(None).await; let exit = match &p2 { Some(p) => my_ip(Some(p)).await, None => None }; (real, exit) });
    let ips = Arc::new(tokio::sync::Mutex::new(Some(ips)));

    let (exe, mut args, env) = cmds::tunnel_for_privacy(&s)?;
    args.splice(0..0, ["-v".to_string(), "-p".into(), s["port"].as_u64().unwrap_or(22).to_string()]);
    args.push("-t".into()); args.push(cmds::target_of(&s));
    let hist = if s["private"].as_bool().unwrap_or(false) { "exec env HISTFILE=/dev/null " } else { "exec " };
    args.push(format!("printf '__NR_SSHC=%s\\n' \"$SSH_CONNECTION\"; printf '__NR_LOG=%s\\n' \"$(grep -h Accepted /var/log/auth.log /var/log/secure 2>/dev/null | tail -n 1)\"; {}\"${{SHELL:-/bin/sh}}\" -ilc 'printf \"__NR_HIST=%s\\n\" \"${{HISTFILE:-none}}\"; printf \"__NR_END\\n\"'", hist));

    let probe = Arc::new(parking_lot::Mutex::new(Probe { name_host: s["host"].as_str().unwrap_or("").parse::<std::net::IpAddr>().is_err(), ..Default::default() }));
    let finish = {
        let (app, st, s, p, probe, ips) = (app.clone(), st.clone(), s.clone(), p.clone(), probe.clone(), ips.clone());
        move |code: i64, delay: u64| {
            let (app, st, s, p, probe, ips) = (app.clone(), st.clone(), s.clone(), p.clone(), probe.clone(), ips.clone());
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(Duration::from_millis(delay)).await;
                { let mut pr = probe.lock(); if pr.done { return; } pr.done = true; }
                let h = ips.lock().await.take();
                let (real, exit) = match h { Some(h) => h.await.unwrap_or((None, None)), None => (None, None) };
                let (report, pid) = { let pr = probe.lock(); (report(&s, p.as_ref(), &pr, real, exit, code), pr.pid) };
                let _ = app.emit("privacy:result", json!({ "id": pid, "report": report }));
                st.ptys.kill(pid);
            });
        }
    };
    let host = s["host"].as_str().unwrap_or("").to_string();
    let on_data = {
        let (probe, finish, app) = (probe.clone(), finish.clone(), app.clone());
        let re_pr = regex::Regex::new(r"(?i)password|passphrase|\(yes/no|Permission denied|\[proxy\]|Connection (refused|closed|timed out)|Could not resolve|Host key verification").unwrap();
        let re_prompt = regex::Regex::new(r"(?i)(password:\s*$|passphrase.*:\s*$|\(yes/no[^)]*\)\?\s*$)").unwrap();
        move |d: &str| {
            let mut pr = probe.lock();
            pr.buf.push_str(&strip(d));
            while let Some(i) = pr.buf.find('\n') {
                let line = pr.buf[..i].replace('\r', "");
                pr.buf = pr.buf[i + 1..].to_string();
                if let Some(c) = regex::Regex::new(r"kex: algorithm: (\S+)").unwrap().captures(&line) { pr.kex = Some(c[1].into()); }
                else if let Some(c) = regex::Regex::new(r"kex: server->client cipher: (\S+)").unwrap().captures(&line) { pr.cipher = Some(c[1].into()); }
                else if let Some(c) = regex::Regex::new(r"__NR_SSHC=(.*)$").unwrap().captures(&line) {
                    pr.sshc = Some(c[1].trim().into());
                    if !pr.name_host {
                        let (probe, host) = (probe.clone(), host.clone());
                        tauri::async_runtime::spawn(async move { let n = direct_conns(&host).await; probe.lock().conns = Some(n); });
                    }
                }
                else if let Some(c) = regex::Regex::new(r"__NR_LOG=(.*)$").unwrap().captures(&line) { pr.log = Some(c[1].trim().into()); }
                else if let Some(c) = regex::Regex::new(r"__NR_HIST=(.*)$").unwrap().captures(&line) { pr.hist = Some(c[1].trim().into()); }
                else if line.contains("__NR_END") { finish(0, if pr.conns.is_none() && !pr.name_host { 1500 } else { 0 }); }
                if re_pr.is_match(&line) { pr.tail.push(line.chars().take(160).collect()); let n = pr.tail.len(); if n > 4 { pr.tail.drain(..n - 4); } }
            }
            if re_prompt.is_match(&pr.buf) { let _ = app.emit("privacy:prompt", pr.pid); }
        }
    };
    let on_exit = { let finish = finish.clone(); move |code: i64| finish(code, 0) };
    let pid = st.ptys.start(&app, &exe, &args, &home(), &env, cols, rows, Some(Box::new(on_data)), Some(Box::new(on_exit))).map_err(|e| e.to_string())?;
    probe.lock().pid = pid;
    Ok(json!({ "id": pid }))
}

fn report(s: &Value, p: Option<&proxy::Proxy>, st: &Probe, real: Option<String>, exit: Option<String>, code: i64) -> Value {
    let mut rows = vec![];
    let mut row = |state: &str, label: &str, value: String| rows.push(json!({ "state": state, "label": label, "value": value }));
    let seen = st.sshc.as_ref().and_then(|x| x.split_whitespace().next().map(String::from)).filter(|x| !x.is_empty());
    row("info", "Твой реальный IP", real.clone().unwrap_or("не удалось узнать".into()));
    if p.is_none() { row("fail", "Прокси", "не задан — сервер видит твой настоящий IP".into()); }
    else if exit.is_some() && exit == real { row("fail", "Выход прокси", format!("{} — совпадает с твоим IP: прокси тебя не скрывает", exit.clone().unwrap())); }
    else { row(if exit.is_some() { "info" } else { "warn" }, "Выход прокси", exit.clone().unwrap_or("не удалось узнать IP выхода".into())); }
    match &seen {
        None => row("fail", "Подключение", format!("не дошло до сервера{}", if st.tail.is_empty() { format!(" (код {})", code) } else { format!(": {}", st.tail.join(" · ")) })),
        Some(ip) if real.as_ref() == Some(ip) => row("fail", "Сервер видит", format!("{} — это ТВОЙ IP", ip)),
        Some(ip) => row("ok", "Сервер видит", format!("{}{}", ip, if exit.as_ref() == Some(ip) { " — IP прокси" } else { " — не твой IP" })),
    }
    if seen.is_some() {
        if st.name_host { row("info", "Прямое соединение", "адрес сервера — имя, проверка по IP пропущена".into()); }
        else {
            match st.conns {
                None | Some(None) => row("warn", "Прямое соединение", "не удалось проверить (netstat)".into()),
                Some(Some(_)) if p.is_none() => row("warn", "Прямое соединение", "есть — прокси не задан".into()),
                Some(Some(0)) => row("ok", "Прямое соединение с сервером", "нет, только через прокси".into()),
                Some(Some(n)) => row("fail", "Прямое соединение с сервером", format!("ЕСТЬ: {} шт. — что-то ходит мимо прокси", n)),
            }
        }
        match st.hist.as_deref() {
            Some("/dev/null") => row("ok", "История команд", "не пишется (/dev/null)".into()),
            Some(h) => row("warn", "История команд", format!("пишется в {} — включи «приватно»", h)),
            None => row("warn", "История команд", "не удалось проверить".into()),
        }
        if let Some(l) = st.log.as_ref().filter(|l| !l.is_empty()) { let c: Vec<char> = l.chars().collect(); row("info", "Журнал входа на сервере", c[c.len().saturating_sub(140)..].iter().collect()); }
    }
    if let Some(k) = &st.kex {
        let pq = k.contains("mlkem") || k.contains("sntrup");
        row(if pq || k.contains("curve25519") { "ok" } else { "warn" }, "Шифрование", format!("{} + {}{}", k, st.cipher.clone().unwrap_or("?".into()), if pq { " (пост-квантовое)" } else { "" }));
    }
    if let Some(p) = p {
        if p.kind == "https" { row("ok", "Канал до прокси", "TLS: провайдер не видит адрес сервера и логин прокси".into()); }
        else { row("warn", "Канал до прокси", format!("открытый ({}): провайдер видит адрес сервера и логин прокси; содержимое всё равно зашифровано SSH", p.kind)); }
        if s["host"].as_str().unwrap_or("").parse::<std::net::IpAddr>().is_err() { row("ok", "DNS", "имя сервера резолвит прокси, твой DNS не используется".into()); }
    }
    let worst = if rows.iter().any(|r| r["state"] == "fail") { "fail" } else if rows.iter().any(|r| r["state"] == "warn") { "warn" } else { "ok" };
    json!({ "server": s["name"], "worst": worst, "rows": rows })
}
