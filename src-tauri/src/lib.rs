// NETRUNNER на Tauri: окно + Rust-бэкенд. Страница — renderer/.
// Безопасность: страница без доступа к системе, всё «опасное» — здесь; в сеть страница не ходит (CSP);
// секреты — DPAPI; данные webview — только на время запуска (InPrivate).
mod agents;
mod cfg;
mod cmds;
mod crypt;
mod privacy;
mod proxy;
mod pty;
mod ssh;
mod state;
mod util;

use state::St;
use std::sync::Arc;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};

pub fn proxy_main(host: &str, port: &str) -> i32 { proxy::proxy_main(host, port) }

fn data_dir() -> std::path::PathBuf {
    let base = if std::env::var("NR_TEST").is_ok() { std::env::temp_dir().join("netrunner-panel-test") } else { dirs::config_dir().unwrap_or_else(std::env::temp_dir).join("NETRUNNER-Panel") };
    let _ = std::fs::create_dir_all(&base);
    base
}

// хвосты прошлых запусков (если тогда упали)
fn wipe_old_temp(cur: &std::path::Path) {
    let re = regex::Regex::new(r"^netrunner-panel-\d+$").unwrap();
    if let Ok(rd) = std::fs::read_dir(std::env::temp_dir()) {
        for e in rd.flatten() {
            let n = e.file_name().to_string_lossy().into_owned();
            if re.is_match(&n) && e.path() != cur { util::rm_shred(&e.path()); let _ = std::fs::remove_dir_all(e.path()); }
        }
    }
}

pub fn run() {
    let data = data_dir();
    crypt::init(data.clone());
    let tmp = std::env::temp_dir().join(format!("netrunner-panel-{}", std::process::id()));
    let _ = std::fs::create_dir_all(&tmp);

    let mut builder = tauri::Builder::default();
    // NR_TEST — отдельный тестовый экземпляр рядом с рабочим окном (свой профиль, без «одного окна на всех»)
    if std::env::var("NR_TEST").is_err() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _, _| {
            if let Some(w) = app.get_webview_window("main") { let _ = w.unminimize(); let _ = w.show(); let _ = w.set_focus(); }
        }));
    }
    builder
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .setup(move |app| {
            // скрипты и картинки: в сборке — ресурсы установщика, при разработке — корень репозитория
            let res = app.path().resource_dir().ok().filter(|r| r.join("meta_strip.py").exists());
            #[cfg(debug_assertions)] let dev = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..");
            #[cfg(not(debug_assertions))] let dev = std::env::current_exe().ok().and_then(|p| p.parent().map(|d| d.to_path_buf())).unwrap_or_default();   // путь сборщика в релиз не вшиваем
            let root = res.unwrap_or(dev);
            wipe_old_temp(&tmp);
            let st = Arc::new(St {
                cfg: parking_lot::Mutex::new(cfg::load(&data)), data: data.clone(), tmp: tmp.clone(), root,
                ptys: Default::default(), ssh: Default::default(), chat_home: Default::default(), jobs: Default::default(), fwds: Default::default(),
                streaming: Default::default(), stream_gen: Default::default(), voice: Default::default(), voice_wait: Default::default(),
                voice_seq: Default::default(),
            });
            app.manage(st);

            let w = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("renderer/index.html".into()))
                .title("NETRUNNER Panel")
                .inner_size(1280.0, 800.0)
                .min_inner_size(640.0, 400.0)
                .decorations(false)
                .background_color(tauri::window::Color(0x1A, 0x06, 0x09, 0xFF))
                .incognito(true)                                  // localStorage/кеш — только в памяти этого запуска
                .data_directory(tmp.join("webview"))
                .devtools(std::env::var("NR_DEV").is_ok())
                .on_navigation(|u| u.scheme() == "tauri" || u.host_str() == Some("tauri.localhost"))   // никуда не уходим со своей страницы
                .build()?;
            if let Ok(icon) = tauri::image::Image::from_bytes(include_bytes!("../../assets/netrunner-icon.png")) { let _ = w.set_icon(icon); }
            let h = app.handle().clone();
            tauri::async_runtime::spawn(async move { tokio::time::sleep(std::time::Duration::from_millis(800)).await; cmds::apply_auto_mask(&h); });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            cmds::cfg_get, cmds::cfg_reload, cmds::cfg_open, cmds::cfg_font, cmds::quick_get,
            cmds::pty_spawn, cmds::pty_write, cmds::pty_resize, cmds::pty_kill, cmds::pty_cwd,
            cmds::clip_paste, cmds::clip_paste_text, cmds::clip_copy, cmds::link_open, cmds::notify,
            cmds::voice_warm, cmds::voice_transcribe,
            cmds::server_save, cmds::server_delete, cmds::server_test,
            cmds::fs_open, cmds::fs_list, cmds::fs_read, cmds::fs_mkdir, cmds::fs_rename, cmds::fs_delete, cmds::fs_close, cmds::fs_image,
            cmds::fs_download, cmds::fs_download_dir, cmds::fs_upload,
            cmds::chat_put, cmds::server_img_paste, cmds::chat_image, cmds::local_image,
            cmds::files_pick, cmds::file_save_data, cmds::upload_prepare, cmds::upload_discard,
            cmds::git_status, cmds::git_diff, cmds::port_open, cmds::port_close, cmds::port_list,
            cmds::cfg_save_profiles, cmds::cfg_save_quick, cmds::cfg_save_prompts, cmds::session_save, cmds::cfg_save_settings,
            cmds::wipe, cmds::privacy_start,
            agents::agents_cfg, agents::agents_list, agents::agents_create, agents::agents_delete,
            agents::agents_history, agents::agents_chat, agents::agents_broadcast, agents::agents_stop, agents::agents_mode,
        ])
        .build(tauri::generate_context!())
        .expect("NETRUNNER не запустился")
        .run(|app, ev| {
            if let tauri::RunEvent::Exit = ev {
                let st = app.state::<Arc<St>>();
                st.ptys.kill_all();
                agents::kill_all();
                let (wipe, clip) = { let c = st.cfg.lock(); (c["privacy"]["wipeOnExit"].as_bool().unwrap_or(true), c["privacy"]["clearClipboardOnExit"].as_bool().unwrap_or(false)) };
                if wipe { cmds::wipe_temp(&st); let _ = std::fs::remove_dir(&st.tmp); }
                if clip { if let Ok(mut c) = arboard::Clipboard::new() { let _ = c.clear(); } }
            }
        });
}
