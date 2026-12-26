// Агенты: каждый — отдельная сессия Claude Code со своей ролью, папкой и памятью.
// Панель сама запускает установленный у пользователя `claude` (вход тоже его): ни серверов, ни портов, ни токенов.
// Ответ читаем построчно из --output-format stream-json и отдаём странице событием "agents:event".
use crate::state::St;
use crate::util::{cmd, expand, home, is_win, now_ms, rand_hex, tcmd};
use once_cell::sync::Lazy;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, Manager};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};

type S<'a> = tauri::State<'a, Arc<St>>;
type R<T> = Result<T, String>;

const MODES: [&str; 3] = ["plan", "acceptEdits", "bypassPermissions"];
const HISTORY_MAX: usize = 400;

static STORE: Lazy<Mutex<()>> = Lazy::new(|| Mutex::new(())); // запись agents.json и истории — по одному
static RUN: Lazy<Mutex<HashMap<String, Run>>> = Lazy::new(|| Mutex::new(HashMap::new()));
#[derive(Default)]
struct Run { pid: Option<u32>, stopped: bool }

/// Где лежит claude: путь из config.json, обычные места установки, потом PATH.
pub fn claude_bin(st: &St) -> Option<PathBuf> {
    let own = st.cfg.lock()["agents"]["claudePath"].as_str().unwrap_or("").trim().to_string();
    if !own.is_empty() { let p = expand(&own); return p.is_file().then_some(p); }
    let names: &[&str] = if is_win() { &["claude.exe", "claude.cmd"] } else { &["claude"] };
    let mut dirs = vec![home().join(".local").join("bin"), home().join(".claude").join("local")];
    if is_win() { if let Some(d) = dirs::config_dir() { dirs.push(d.join("npm")); } } else {
        for d in ["/opt/homebrew/bin", "/usr/local/bin"] { dirs.push(d.into()); }
        dirs.push(home().join(".npm-global").join("bin"));
    }
    if let Some(p) = std::env::var_os("PATH") { dirs.extend(std::env::split_paths(&p)); }
    dirs.iter().flat_map(|d| names.iter().map(move |n| d.join(n))).find(|p| p.is_file())
}

// ─── хранилище: agents.json (список) и agents/<id>.json (история) в папке данных панели ───
fn list_file(st: &St) -> PathBuf { st.data.join("agents.json") }
fn hist_file(st: &St, id: &str) -> PathBuf { st.data.join("agents").join(format!("{}.json", id)) }
fn read_arr(f: &Path) -> Vec<Value> {
    std::fs::read_to_string(f).ok().and_then(|t| serde_json::from_str::<Value>(&t).ok()).and_then(|v| v.as_array().cloned()).unwrap_or_default()
}
fn write_arr(f: &Path, v: &[Value]) -> R<()> {
    if let Some(d) = f.parent() { std::fs::create_dir_all(d).map_err(|e| e.to_string())?; }
    let tmp = f.with_extension("json.tmp");
    std::fs::write(&tmp, serde_json::to_string_pretty(v).map_err(|e| e.to_string())?).map_err(|e| e.to_string())?;
    std::fs::rename(&tmp, f).map_err(|e| e.to_string())
}
fn valid_id(id: &str) -> R<()> { if !id.is_empty() && id.len() <= 32 && id.chars().all(|c| c.is_ascii_hexdigit()) { Ok(()) } else { Err("bad id".into()) } }
fn find(st: &St, id: &str) -> R<Value> { valid_id(id)?; let _g = STORE.lock(); read_arr(&list_file(st)).into_iter().find(|b| b["id"] == id).ok_or_else(|| "нет такого агента".into()) }
fn push_msg(st: &St, id: &str, role: &str, text: &str) {
    let _g = STORE.lock();
    let f = hist_file(st, id);
    let mut h = read_arr(&f);
    h.push(json!({ "role": role, "text": text, "ts": now_ms() as u64 }));
    let cut = h.len().saturating_sub(HISTORY_MAX);
    let _ = write_arr(&f, &h[cut..]);
}
fn finish(st: &St, id: &str, session: Option<&str>, cost: f64) {
    let _g = STORE.lock();
    let mut l = read_arr(&list_file(st));
    if let Some(b) = l.iter_mut().find(|b| b["id"] == id) {
        if let Some(s) = session { b["session"] = json!(s); }
        b["cost"] = json!(b["cost"].as_f64().unwrap_or(0.0) + cost);
        let _ = write_arr(&list_file(st), &l);
    }
}
fn clip(s: &str, n: usize) -> String { s.chars().take(n).collect() }
fn one_line(s: &str) -> String { s.split_whitespace().collect::<Vec<_>>().join(" ") }

#[tauri::command]
pub fn agents_cfg(st: S) -> Value {
    let found = claude_bin(&st).is_some();
    let c = st.cfg.lock();
    json!({ "claude": found, "mode": mode_of(&c) })
}
fn mode_of(c: &Value) -> String { c["agents"]["permissionMode"].as_str().filter(|m| MODES.contains(m)).unwrap_or("acceptEdits").to_string() }

#[tauri::command]
pub fn agents_mode(st: S, mode: String) -> R<bool> {
    if !MODES.contains(&mode.as_str()) { return Err("bad mode".into()); }
    st.cfg.lock()["agents"]["permissionMode"] = json!(mode);
    st.save_cfg();
    Ok(true)
}

#[tauri::command]
pub fn agents_list(st: S) -> Value {
    let l = { let _g = STORE.lock(); read_arr(&list_file(&st)) };
    let run = RUN.lock();
    Value::Array(l.into_iter().map(|b| {
        let id = b["id"].as_str().unwrap_or("").to_string();
        json!({ "id": id, "name": b["name"], "role": b["role"], "model": b["model"], "cwd": b["cwd"], "cost": b["cost"], "status": if run.contains_key(&id) { "working" } else { "idle" } })
    }).collect())
}

#[tauri::command]
pub fn agents_create(app: AppHandle, st: S, name: String, role: Option<String>, model: Option<String>, cwd: Option<String>) -> R<Value> {
    let name = clip(&one_line(&name), 60);
    if name.is_empty() { return Err("нужно имя".into()); }
    let model = model.unwrap_or_default().trim().to_string();
    if model.len() > 80 || !model.chars().all(|c| c.is_ascii_alphanumeric() || "-._[]".contains(c)) || model.starts_with('-') { return Err("странное имя модели".into()); }
    let id = rand_hex(6);
    let cwd = cwd.unwrap_or_default().trim().trim_matches('"').to_string();
    let dir = if cwd.is_empty() {
        let d = expand(st.cfg.lock()["agents"]["workspace"].as_str().filter(|x| !x.is_empty()).unwrap_or("~/netrunner-agents")).join(&id);
        std::fs::create_dir_all(&d).map_err(|e| e.to_string())?;
        d
    } else { let d = expand(&cwd); if !d.is_dir() { return Err(format!("нет такой папки: {}", d.display())); } d };
    let bot = json!({ "id": id, "name": name, "role": clip(&role.unwrap_or_default(), 2000), "model": model, "cwd": dir.to_string_lossy(), "session": "", "cost": 0.0 });
    { let _g = STORE.lock(); let mut l = read_arr(&list_file(&st)); l.push(bot.clone()); write_arr(&list_file(&st), &l)?; }
    let _ = app.emit("agents:event", json!({ "type": "bots" }));
    Ok(bot)
}

/// Удаляет агента и его переписку. Рабочую папку не трогаем: там файлы пользователя.
#[tauri::command]
pub fn agents_delete(app: AppHandle, st: S, id: String) -> R<bool> {
    valid_id(&id)?;
    kill(&id);
    { let _g = STORE.lock(); let mut l = read_arr(&list_file(&st)); l.retain(|b| b["id"] != id.as_str()); write_arr(&list_file(&st), &l)?; let _ = std::fs::remove_file(hist_file(&st, &id)); }
    let _ = app.emit("agents:event", json!({ "type": "bots" }));
    Ok(true)
}

#[tauri::command]
pub fn agents_history(st: S, id: String) -> R<Value> { valid_id(&id)?; let _g = STORE.lock(); Ok(Value::Array(read_arr(&hist_file(&st, &id)))) }

#[tauri::command]
pub fn agents_stop(id: String) -> bool { kill(&id) }

// гасим всё дерево: под Windows claude может быть обёрткой .cmd, и сам процесс — её потомок
fn kill(id: &str) -> bool {
    let pid = { let mut g = RUN.lock(); let Some(r) = g.get_mut(id) else { return false }; r.stopped = true; r.pid };
    if let Some(p) = pid { kill_tree(p); }
    true
}
fn kill_tree(pid: u32) {
    if is_win() { let _ = cmd("taskkill").args(["/PID", &pid.to_string(), "/T", "/F"]).stdout(Stdio::null()).stderr(Stdio::null()).status(); }
    else { let _ = cmd("kill").args(["-TERM", &format!("-{}", pid)]).stdout(Stdio::null()).stderr(Stdio::null()).status(); }
}
pub fn kill_all() { let ids: Vec<String> = RUN.lock().keys().cloned().collect(); for i in ids { kill(&i); } }

#[tauri::command]
pub async fn agents_chat(app: AppHandle, id: String, text: String) -> R<Value> { run(app, id, text).await.map(|r| json!({ "reply": r })) }

/// Одна задача всем сразу. Не ждём: ответы придут событиями.
#[tauri::command]
pub fn agents_broadcast(app: AppHandle, st: S, text: String) -> R<usize> {
    if text.trim().is_empty() { return Err("пусто".into()); }
    let ids: Vec<String> = { let _g = STORE.lock(); read_arr(&list_file(&st)) }.iter().filter_map(|b| b["id"].as_str().map(String::from)).collect();
    let n = ids.len();
    for id in ids { let (a, t) = (app.clone(), text.clone()); tauri::async_runtime::spawn(async move { let _ = run(a, id, t).await; }); }
    Ok(n)
}

/// Аргументы claude. Сам текст идёт через stdin: так его не видно в списке процессов и не нужно экранировать.
fn args(bot: &Value, mode: &str) -> Vec<String> {
    let mut a: Vec<String> = ["-p", "--output-format", "stream-json", "--verbose", "--permission-mode", mode].iter().map(|x| x.to_string()).collect();
    if let Some(m) = bot["model"].as_str().filter(|x| !x.is_empty()) { a.push("--model".into()); a.push(m.into()); }
    if let Some(s) = bot["session"].as_str().filter(|x| !x.is_empty()) { a.push("--resume".into()); a.push(s.into()); }
    a
}
fn first_prompt(bot: &Value, text: &str) -> String {
    let role = bot["role"].as_str().unwrap_or("").trim();
    if role.is_empty() || !bot["session"].as_str().unwrap_or("").is_empty() { return text.to_string(); }
    format!("Тебя зовут «{}». Твоя роль: {}\nДержись этой роли весь разговор.\n\n{}", bot["name"].as_str().unwrap_or("агент"), role, text)
}

#[derive(Default)]
struct Out { text: Vec<String>, session: Option<String>, cost: f64, err: Option<String> }
/// Разбор одной строки stream-json; возвращает новый кусок текста, если он есть.
fn feed(o: &mut Out, line: &str) -> Option<String> {
    let v: Value = serde_json::from_str(line.trim()).ok()?;
    if let Some(s) = v["session_id"].as_str() { o.session = Some(s.to_string()); }
    match v["type"].as_str()? {
        "assistant" if v["parent_tool_use_id"].is_null() => {
            let t: Vec<&str> = v["message"]["content"].as_array()?.iter().filter(|b| b["type"] == "text").filter_map(|b| b["text"].as_str()).filter(|t| !t.is_empty()).collect();
            if t.is_empty() { return None; }
            let s = t.join("\n");
            let chunk = if o.text.is_empty() { s.clone() } else { format!("\n\n{}", s) };
            o.text.push(s);
            Some(chunk)
        }
        "result" => {
            o.cost = v["total_cost_usd"].as_f64().unwrap_or(0.0);
            if v["is_error"].as_bool() == Some(true) { o.err = Some(v["result"].as_str().filter(|x| !x.is_empty()).or(v["subtype"].as_str()).unwrap_or("ошибка агента").to_string()); }
            else if o.text.is_empty() { if let Some(r) = v["result"].as_str().filter(|x| !x.is_empty()) { o.text.push(r.to_string()); } }
            None
        }
        _ => None,
    }
}

async fn run(app: AppHandle, id: String, text: String) -> R<String> {
    let st = app.state::<Arc<St>>().inner().clone();
    let text = text.trim().to_string();
    if text.is_empty() { return Err("пусто".into()); }
    let bot = find(&st, &id)?;
    let bin = claude_bin(&st).ok_or("Claude Code не найден. Установи его и войди: команда claude в терминале")?;
    { let mut g = RUN.lock(); if g.contains_key(&id) { return Err("агент сейчас занят".into()); } g.insert(id.clone(), Run::default()); }
    push_msg(&st, &id, "user", &text);
    let _ = app.emit("agents:event", json!({ "type": "status", "bot": id, "status": "working" }));
    let mode = mode_of(&st.cfg.lock());
    let (o, res) = exec(&app, &bin, &bot, &mode, &id, &text).await;
    let stopped = RUN.lock().remove(&id).map(|r| r.stopped).unwrap_or(false);
    finish(&st, &id, o.session.as_deref(), o.cost);
    let reply = o.text.join("\n\n").trim().to_string();
    let err = if stopped { Some("остановлен".to_string()) } else { o.err.or(res.err()) };
    if !reply.is_empty() { push_msg(&st, &id, "assistant", &reply); }
    if let Some(e) = &err { push_msg(&st, &id, "system", &format!("⚠ {}", e)); }
    let _ = app.emit("agents:event", json!({ "type": "status", "bot": id, "status": "idle" }));
    match err {
        Some(e) => { let _ = app.emit("agents:event", json!({ "type": "error", "bot": id, "error": e })); Err(e) }
        None => { let _ = app.emit("agents:event", json!({ "type": "done", "bot": id, "text": reply })); Ok(reply) }
    }
}

async fn exec(app: &AppHandle, bin: &Path, bot: &Value, mode: &str, id: &str, text: &str) -> (Out, R<()>) {
    let mut o = Out::default();
    let dir = PathBuf::from(bot["cwd"].as_str().unwrap_or(""));
    if !dir.is_dir() { return (o, Err(format!("папки агента больше нет: {}", dir.display()))); }
    let mut c = tcmd(bin);
    c.args(args(bot, mode)).current_dir(&dir).env_remove("CLAUDECODE").env_remove("CLAUDE_CODE_ENTRYPOINT").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped());
    #[cfg(unix)] { c.process_group(0); }
    let mut ch = match c.spawn() { Ok(x) => x, Err(e) => return (o, Err(format!("не запустился claude: {}", e))) };
    // «Стоп» могли нажать, пока процесс запускался
    let late = { let mut g = RUN.lock(); match g.get_mut(id) { Some(r) => { r.pid = ch.id(); r.stopped } None => true } };
    if late { if let Some(p) = ch.id() { kill_tree(p); } }
    let (mut si, so, mut se) = (ch.stdin.take().unwrap(), ch.stdout.take().unwrap(), ch.stderr.take().unwrap());
    let prompt = first_prompt(bot, text);
    let w = tokio::spawn(async move { let _ = si.write_all(prompt.as_bytes()).await; let _ = si.shutdown().await; });
    let e = tokio::spawn(async move { let mut b = vec![]; let _ = se.read_to_end(&mut b).await; String::from_utf8_lossy(&b).trim().to_string() });
    let mut rd = BufReader::new(so);
    let mut buf = vec![];
    loop {
        buf.clear();
        match rd.read_until(b'\n', &mut buf).await { Ok(0) | Err(_) => break, Ok(_) => {} }
        if let Some(t) = feed(&mut o, &String::from_utf8_lossy(&buf)) { let _ = app.emit("agents:event", json!({ "type": "chunk", "bot": id, "text": t })); }
    }
    let code = ch.wait().await;
    let _ = w.await;
    let errtxt = e.await.unwrap_or_default();
    let ok = matches!(&code, Ok(s) if s.success());
    let r = if ok { Ok(()) } else { Err(errtxt.lines().last().filter(|x| !x.is_empty()).map(|x| clip(x, 400)).unwrap_or_else(|| "claude завершился с ошибкой".into())) };
    (o, r)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn stream_text_session_cost() {
        let mut o = Out::default();
        assert_eq!(feed(&mut o, r#"{"type":"system","subtype":"init","session_id":"s1"}"#), None);
        assert_eq!(feed(&mut o, r#"{"type":"assistant","message":{"content":[{"type":"text","text":"раз"}]},"parent_tool_use_id":null}"#).unwrap(), "раз");
        assert_eq!(feed(&mut o, r#"{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash"}]}}"#), None);
        assert_eq!(feed(&mut o, r#"{"type":"assistant","message":{"content":[{"type":"text","text":"два"}]}}"#).unwrap(), "\n\nдва");
        assert_eq!(feed(&mut o, r#"{"type":"assistant","parent_tool_use_id":"x","message":{"content":[{"type":"text","text":"чужое"}]}}"#), None);
        feed(&mut o, r#"{"type":"result","is_error":false,"result":"два","session_id":"s2","total_cost_usd":0.5}"#);
        assert_eq!((o.text.join("|"), o.session.as_deref(), o.cost, o.err), ("раз|два".to_string(), Some("s2"), 0.5, None));
    }
    #[test]
    fn stream_error_and_garbage() {
        let mut o = Out::default();
        assert_eq!(feed(&mut o, "не json"), None);
        feed(&mut o, r#"{"type":"result","is_error":true,"result":"Invalid API key"}"#);
        assert_eq!(o.err.as_deref(), Some("Invalid API key"));
    }
    #[test]
    fn args_and_role_only_first_time() {
        let new = json!({ "name": "A", "role": "тестер", "model": "sonnet", "session": "" });
        let old = json!({ "name": "A", "role": "тестер", "model": "", "session": "abc" });
        assert!(args(&new, "plan").join(" ").ends_with("--permission-mode plan --model sonnet"));
        assert!(args(&old, "plan").join(" ").ends_with("--resume abc"));
        assert!(first_prompt(&new, "привет").contains("тестер"));
        assert_eq!(first_prompt(&old, "привет"), "привет");
    }
    #[test]
    fn ids_cannot_escape_folder() { assert!(valid_id("../x").is_err() && valid_id("").is_err() && valid_id("a1b2").is_ok()); }
}
