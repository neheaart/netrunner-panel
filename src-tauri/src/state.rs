use crate::{pty::Ptys, ssh};
use parking_lot::Mutex;
use serde_json::Value;
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64};

pub struct Job { pub dir: PathBuf, pub uploads: Vec<PathBuf>, pub busy: bool }
pub struct Fwd { pub abort: tokio::task::AbortHandle, pub id: String, pub remote: u16 }
pub struct Voice { pub stdin: tokio::process::ChildStdin, pub child: tokio::process::Child }

pub struct St {
    pub data: PathBuf,           // %APPDATA%\NETRUNNER-Panel — config.json, Local State
    pub tmp: PathBuf,            // временные файлы этого запуска (вставки, голос) — стираются при выходе
    pub root: PathBuf,           // meta_strip.py, voice_worker.py
    pub cfg: Mutex<Value>,
    pub ptys: Ptys,
    pub ssh: ssh::Sessions,
    pub chat_home: tokio::sync::Mutex<HashMap<String, String>>,
    pub jobs: Mutex<HashMap<String, Job>>,
    pub fwds: Mutex<HashMap<u16, Fwd>>,
    pub streaming: AtomicBool,
    pub stream_gen: AtomicU64,
    pub voice: tokio::sync::Mutex<Option<Voice>>,
    pub voice_wait: Mutex<HashMap<u64, tokio::sync::oneshot::Sender<Result<String, String>>>>,
    pub voice_seq: AtomicU64,
}

impl St {
    pub fn save_cfg(&self) { let c = self.cfg.lock().clone(); let _ = crate::cfg::save(&self.data, &c); }
    pub fn server(&self, id: &str) -> Result<Value, String> {
        self.cfg.lock()["servers"].as_array().and_then(|a| a.iter().find(|x| x["id"] == id).cloned()).ok_or_else(|| "нет такого сервера".to_string())
    }
    pub fn set_server_field(&self, id: &str, k: &str, v: Option<Value>) {
        let mut c = self.cfg.lock();
        if let Some(arr) = c["servers"].as_array_mut() {
            if let Some(s) = arr.iter_mut().find(|x| x["id"] == id) {
                match v { Some(v) => { s[k] = v; } None => { if let Some(o) = s.as_object_mut() { o.remove(k); } } }
            }
        }
    }
}
