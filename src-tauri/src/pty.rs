// Вкладки-терминалы: ConPTY (Windows) / pty (mac, linux) через portable-pty.
use crate::state::St;
use anyhow::{anyhow, Result};
use parking_lot::Mutex;
use portable_pty::{native_pty_system, Child, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde_json::json;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use tauri::{AppHandle, Emitter};

pub struct Pty {
    master: Box<dyn MasterPty + Send>,
    writer: Box<dyn Write + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
    pub pid: Option<u32>,
}

#[derive(Default)]
pub struct Ptys { map: Mutex<HashMap<u32, Pty>>, seq: AtomicU32 }

pub type DataHook = Box<dyn FnMut(&str) + Send>;
pub type ExitHook = Box<dyn FnOnce(i64) + Send>;

impl Ptys {
    pub fn start(&self, app: &AppHandle, exe: &str, args: &[String], cwd: &Path, env: &[(String, String)], cols: u16, rows: u16,
                 mut on_data: Option<DataHook>, on_exit: Option<ExitHook>) -> Result<u32> {
        let sys = native_pty_system();
        let pair = sys.openpty(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }).map_err(|e| anyhow!("pty: {}", e))?;
        let mut cmd = CommandBuilder::new(exe);
        cmd.args(args);
        cmd.cwd(cwd);
        cmd.env("TERM", "xterm-256color");
        cmd.env("COLORTERM", "truecolor");
        cmd.env("TERM_PROGRAM", "NETRUNNER");
        for (k, v) in env { cmd.env(k, v); }
        let mut child: Box<dyn Child + Send + Sync> = pair.slave.spawn_command(cmd).map_err(|e| anyhow!("не запустилось «{}»: {}", exe, e))?;
        drop(pair.slave);
        let killer = child.clone_killer();
        let pid = child.process_id();
        let mut reader = pair.master.try_clone_reader().map_err(|e| anyhow!("pty: {}", e))?;
        let writer = pair.master.take_writer().map_err(|e| anyhow!("pty: {}", e))?;
        let id = self.seq.fetch_add(1, Ordering::SeqCst) + 1;
        self.map.lock().insert(id, Pty { master: pair.master, writer, killer, pid });

        // чтение: байты → UTF-8 без разрыва многобайтных символов на границе кусков
        let a = app.clone();
        std::thread::spawn(move || {
            let mut buf = vec![0u8; 65536];
            let mut carry: Vec<u8> = Vec::new();
            loop {
                let n = match reader.read(&mut buf) { Ok(0) | Err(_) => break, Ok(n) => n };
                carry.extend_from_slice(&buf[..n]);
                let cut = utf8_cut(&carry);
                if cut == 0 { continue; }
                let text = String::from_utf8_lossy(&carry[..cut]).into_owned();
                carry.drain(..cut);
                let _ = a.emit("pty:data", json!({ "id": id, "data": text }));
                if let Some(h) = on_data.as_mut() { h(&text); }
            }
        });
        // ожидание выхода: по выходу закрываем ConPTY (иначе читатель не получит EOF) и сообщаем странице
        let a = app.clone();
        std::thread::spawn(move || {
            let code = child.wait().map(|s| s.exit_code() as i64).unwrap_or(-1);
            let st = a.state::<Arc<St>>();
            st.ptys.map.lock().remove(&id);
            let _ = a.emit("pty:exit", json!({ "id": id, "code": code }));
            if let Some(h) = on_exit { h(code); }
        });
        Ok(id)
    }

    pub fn write(&self, id: u32, data: &str) { if let Some(p) = self.map.lock().get_mut(&id) { let _ = p.writer.write_all(data.as_bytes()); let _ = p.writer.flush(); } }
    pub fn resize(&self, id: u32, cols: u16, rows: u16) { if let Some(p) = self.map.lock().get(&id) { let _ = p.master.resize(PtySize { rows, cols, pixel_width: 0, pixel_height: 0 }); } }
    pub fn kill(&self, id: u32) { if let Some(mut p) = self.map.lock().remove(&id) { let _ = p.killer.kill(); } }
    pub fn pid(&self, id: u32) -> Option<u32> { self.map.lock().get(&id).and_then(|p| p.pid) }
    pub fn kill_all(&self) { for (_, mut p) in self.map.lock().drain() { let _ = p.killer.kill(); } }
}

use tauri::Manager;

// сколько байт с начала — целые UTF-8 символы (хвост из незаконченного символа ждёт следующего куска)
fn utf8_cut(b: &[u8]) -> usize {
    let n = b.len();
    for back in 1..=3.min(n) {
        let c = b[n - back];
        if c & 0b1100_0000 == 0b1000_0000 { continue; }           // байт-продолжение — смотрим дальше назад
        let need = if c & 0b1000_0000 == 0 { 1 } else if c & 0b1110_0000 == 0b1100_0000 { 2 } else if c & 0b1111_0000 == 0b1110_0000 { 3 } else if c & 0b1111_1000 == 0b1111_0000 { 4 } else { 1 };
        return if back >= need { n } else { n - back };
    }
    n
}
