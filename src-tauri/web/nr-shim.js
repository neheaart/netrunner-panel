'use strict';
// Мост страницы к Rust: window.nr, вызовы идут в Rust-команды.
// renderer/app.js при этом не меняется.
(() => {
  const T = window.__TAURI__;
  const call = (cmd, args) => T.core.invoke(cmd, args).catch((e) => { throw new Error(typeof e === 'string' ? e : (e && e.message) || String(e)); });
  const fire = (cmd, args) => { call(cmd, args).catch(() => { }); };
  // подписка: новая подписка заменяет старую
  const subs = {};
  const sub = (ev) => (cb) => {
    if (subs[ev]) { subs[ev].then((un) => un()); }
    subs[ev] = T.event.listen(ev, (e) => cb(e.payload));
  };
  const ua = navigator.userAgent;
  const platform = /Windows/i.test(ua) ? 'win32' : /Mac/i.test(ua) ? 'darwin' : 'linux';

  window.nr = {
    platform,
    onMenuPaste: sub('menu:paste'),
    nativePaste: () => Promise.resolve(true),
    ptyCwd: (id) => call('pty_cwd', { id }),
    cfg: () => call('cfg_get'),
    reloadCfg: () => call('cfg_reload'),
    openCfg: () => call('cfg_open'),
    setFont: (size) => call('cfg_font', { size }),

    spawn: (kind, id, cols, rows, opts) => call('pty_spawn', { kind, id, cols, rows, opts: opts || {} }),
    write: (id, data) => fire('pty_write', { id, data }),
    resize: (id, cols, rows) => fire('pty_resize', { id, cols, rows }),
    kill: (id) => fire('pty_kill', { id }),
    onData: sub('pty:data'),
    onExit: sub('pty:exit'),

    paste: () => call('clip_paste'),
    pasteText: () => call('clip_paste_text'),
    copy: (text) => fire('clip_copy', { text }),
    openLink: (url) => fire('link_open', { url }),
    pathFor: (file) => (file && file.__nrPath) || '',

    notify: (title, body, tabId) => fire('notify', { title, body, tabId: tabId == null ? null : tabId }),
    onTabFocus: sub('tab:focus'),

    voiceWarm: () => call('voice_warm'),
    transcribe: (bytes) => call('voice_transcribe', bytes),
    onVoiceState: sub('voice:state'),

    serverSave: (s) => call('server_save', { s }),
    serverDelete: (id) => call('server_delete', { id }),
    serverTest: (s) => call('server_test', { s }),
    chatPut: (id, files, dir, jobId, auth, upId) => call('chat_put', { id, files: files || [], dir: dir || '', jobId: jobId || null, auth: auth || null, upId: upId == null ? null : upId }),
    onChatProgress: sub('chat:progress'),
    chatImage: (id, p, cwd, auth) => call('chat_image', { id, p, cwd: cwd || '', auth: auth || null }),
    localImage: (p, profileId, cwd, ptyCwd) => call('local_image', { p, profileId: profileId || '', cwd: cwd || '', ptyCwd: ptyCwd || '' }),
    saveData: (name, url) => call('file_save_data', { name: name || '', url }),
    uploadPrepare: (files) => call('upload_prepare', { files }),
    uploadDiscard: (jobId) => call('upload_discard', { jobId }),
    pickFiles: (title) => call('files_pick', { title: title || '' }),
    privacyStart: (id, cols, rows) => call('privacy_start', { id, cols, rows }),
    onPrivacyResult: sub('privacy:result'),
    onPrivacyPrompt: sub('privacy:prompt'),

    quick: (i) => call('quick_get', { i }),
    wipe: (opts) => call('wipe', { opts: opts || {} }),

    onStreaming: sub('privacy:streaming'),
    saveProfiles: (list, def) => call('cfg_save_profiles', { list, def: def || null }),
    saveQuick: (list) => call('cfg_save_quick', { list }),
    saveSettings: (p) => call('cfg_save_settings', { p }),

    fsOpen: (id, opts) => call('fs_open', { id, opts: opts || {} }),
    fsList: (id, dir) => call('fs_list', { id, dir }),
    fsRead: (id, p) => call('fs_read', { id, p }),
    fsImage: (id, p) => call('fs_image', { id, p }),
    fsMkdir: (id, p) => call('fs_mkdir', { id, p }),
    fsRename: (id, a, b) => call('fs_rename', { id, a, b }),
    fsDelete: (id, p, isDir, recursive) => call('fs_delete', { id, p, isDir: !!isDir, recursive: !!recursive }),
    fsDownload: (id, remote, name) => call('fs_download', { id, remote, name: name || '' }),
    fsDownloadDir: (id, remote, name) => call('fs_download_dir', { id, remote, name: name || '' }),
    fsUpload: (id, dir, files, jobId) => call('fs_upload', { id, dir, files: files || [], jobId: jobId || null }),
    fsClose: (id) => call('fs_close', { id }),
    imgToServer: (id, localPath, auth) => call('server_img_paste', { id, localPath, auth: auth || null }),
    savePrompts: (list) => call('cfg_save_prompts', { list }),
    saveSession: (list) => call('session_save', { list }),
    gitStatus: (target) => call('git_status', { target: target || {} }),
    gitDiff: (target, file, untracked) => call('git_diff', { target: target || {}, file, untracked: !!untracked }),
    portOpen: (id, remote, local, auth) => call('port_open', { id, remote, local: local || null, auth: auth || null }),
    portClose: (local) => call('port_close', { local }),
    portList: () => call('port_list'),

    agentsCfg: () => call('agents_cfg'),
    agentsList: () => call('agents_list'),
    agentsCreate: (name, role, model, cwd) => call('agents_create', { name, role: role || '', model: model || '', cwd: cwd || '' }),
    agentsStop: (id) => call('agents_stop', { id }),
    agentsMode: (mode) => call('agents_mode', { mode }),
    agentsDelete: (id) => call('agents_delete', { id }),
    agentsHistory: (id) => call('agents_history', { id }),
    agentsChat: (id, text) => call('agents_chat', { id, text }),
    agentsBroadcast: (text) => call('agents_broadcast', { text }),
    onAgentsEvent: sub('agents:event'),

  };

  // ── окно без системной рамки: свои кнопки «свернуть / развернуть / закрыть» и перетаскивание за шапку ──
  const W = T.window.getCurrentWindow();
  window.addEventListener('DOMContentLoaded', () => {
    document.documentElement.classList.add('plat-' + platform);
    const bar = document.getElementById('bar');
    if (!bar) return;
    bar.setAttribute('data-tauri-drag-region', '');
    const brand = bar.querySelector('.brand');
    if (brand) { brand.setAttribute('data-tauri-drag-region', ''); brand.querySelectorAll('*').forEach((x) => x.setAttribute('data-tauri-drag-region', '')); }
    bar.addEventListener('dblclick', (e) => { if (e.target === bar || (brand && brand.contains(e.target))) W.toggleMaximize(); });
    const st = document.createElement('style');
    st.textContent = '#nrWin{position:absolute;right:0;top:0;bottom:0;display:flex;z-index:5}'
      + '#nrWin button{width:46px;border:0;background:transparent;color:#8E5C66;font:13px/1 "Segoe UI Symbol",sans-serif;cursor:default;padding:0}'
      + '#nrWin button:hover{background:rgba(224,58,74,.12);color:#D6D9DD}#nrWin button.x:hover{background:#C8303F;color:#fff}';
    document.head.appendChild(st);
    const box = document.createElement('div');
    box.id = 'nrWin'; box.className = 'nodrag';
    const mk = (cls, txt, title, fn) => { const b = document.createElement('button'); b.className = cls; b.textContent = txt; b.title = title; b.tabIndex = -1; b.addEventListener('click', fn); box.appendChild(b); };
    mk('m', '─', 'Свернуть', () => W.minimize());
    mk('r', '□', 'Развернуть', () => W.toggleMaximize());
    mk('x', '✕', 'Закрыть', () => W.close());
    bar.appendChild(box);
  });

  // ── перетаскивание файлов: Tauri отдаёт пути сам, а DOM-событий drop не будет —
  //    поэтому делаем их сами, с теми же полями, что ждёт app.js (dataTransfer.files / types) ──
  const dt = (paths) => ({ types: ['Files'], files: paths.map((p) => ({ __nrPath: p, name: p.split(/[\\/]/).pop() })), items: [], dropEffect: 'copy', effectAllowed: 'all' });
  const at = (pos) => { const r = window.devicePixelRatio || 1; return document.elementFromPoint(pos.x / r, pos.y / r) || document.body; };
  const fireDom = (el, type, paths) => { const ev = new Event(type, { bubbles: true, cancelable: true }); Object.defineProperty(ev, 'dataTransfer', { value: dt(paths) }); el.dispatchEvent(ev); };
  let dragPaths = [], dragEl = null;
  T.webviewWindow.getCurrentWebviewWindow().onDragDropEvent((e) => {
    const p = e.payload;
    if (p.type === 'enter') { dragPaths = p.paths || []; dragEl = at(p.position); fireDom(dragEl, 'dragenter', dragPaths); fireDom(dragEl, 'dragover', dragPaths); }
    else if (p.type === 'over') { dragEl = at(p.position); fireDom(dragEl, 'dragover', dragPaths); }
    else if (p.type === 'drop') { const el = at(p.position); fireDom(el, 'drop', p.paths || dragPaths); dragPaths = []; dragEl = null; }
    else if (p.type === 'leave') { if (dragEl) fireDom(dragEl, 'dragleave', dragPaths); dragPaths = []; dragEl = null; }
  });
})();
