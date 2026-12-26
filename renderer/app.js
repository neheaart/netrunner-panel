'use strict';
/* global Terminal, FitAddon, WebLinksAddon */
const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
const svg = (id) => { const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg'); const u = document.createElementNS('http://www.w3.org/2000/svg', 'use'); u.setAttribute('href', '#' + id); s.appendChild(u); return s; };

const THEME = {
  background: '#00000000', foreground: '#5CE1E6', cursor: '#5CE1E6', cursorAccent: '#220A0F',
  selectionBackground: 'rgba(224,58,74,0.45)', selectionForeground: '#EAF2F6', selectionInactiveBackground: 'rgba(224,58,74,0.28)',
  black: '#220A0F', red: '#FF4655', green: '#2EE6A6', yellow: '#F3E600', blue: '#5A9CFF', magenta: '#B38CFF', cyan: '#5CE1E6', white: '#C9D6DE',
  brightBlack: '#6B3A44', brightRed: '#FF7380', brightGreen: '#6FF0C4', brightYellow: '#F7EE66', brightBlue: '#8AB8FF', brightMagenta: '#CDB0FF', brightCyan: '#8EEBEF', brightWhite: '#EAF2F6',
};

const MAC = nr.platform === 'darwin';
const MOD = MAC ? '⌘' : 'Ctrl';          // подписи подсказок
let CFG;
const tabs = [];
let active = null;
let tabSeq = 0;
const byPty = new Map();

// ─── мелочи ─────────────────────────────────────────────────────
let toastT;
function toast(text, err) {
  const t = $('#toast');
  t.textContent = text; t.classList.toggle('err', !!err); t.classList.add('on');
  clearTimeout(toastT); toastT = setTimeout(() => t.classList.remove('on'), 2600);
}
const shortName = (p) => { const a = String(p).split(/[\\/]/).filter(Boolean); return a.slice(-2).join('/'); };   // «папка/файл»
const isImagePath = (p) => /\.(png|jpe?g|gif|webp|bmp|tiff?|heic|heif|avif)$/i.test(String(p));   // картинка по расширению
let maskUser = false;         // ручной тумблер «Скрыть IP»
let maskForced = false;       // включён авто-режимом (идёт запись/трансляция)
let MASK = false;             // итог: прячем IP, если включено руками ИЛИ обнаружена запись
// IP (v4/v6) вместе с портом, если он сразу за адресом — в режиме трансляции прячем и его
const IP_RX = /\b\d{1,3}(?:\.\d{1,3}){3}(?::\d{1,5})?\b|\[(?:[0-9a-f]{0,4}:){2,}[0-9a-f]{0,4}\](?::\d{1,5})?|\b(?:[0-9a-f]{0,4}:){3,}[0-9a-f]{0,4}\b/gi;
function hostSpan(host) { const s = el('span', MASK ? 'masked' : '', host); if (MASK) s.title = ''; return s; }   // размывается в режиме трансляции
function maskInto(node, text) {        // текст с IP → фрагмент, где IP размыт (если MASK)
  node.replaceChildren();
  if (!MASK) { node.textContent = text; return; }
  let last = 0; text.replace(IP_RX, (m, i) => { node.append(document.createTextNode(text.slice(last, i)), el('span', 'masked', m)); last = i + m.length; return m; });
  node.append(document.createTextNode(text.slice(last)));
}
const errText = (e) => String((e && e.message) || e).replace(/^Error invoking remote method '[^']+': (Error: )?/, '');

// окно ввода вместо window.prompt: Promise<string|null>
function askSecret(title, msg, masked = true, def = '') {
  const dlg = $('#askDlg'), inp = $('#askInput'), form = $('#askForm'), cancel = $('#askCancel');
  $('#askTitle').textContent = title || 'Ввод';
  maskInto($('#askMsg'), msg || '');       // если включён режим трансляции — IP в названии сервера размоется
  inp.type = masked ? 'password' : 'text';
  inp.value = def || '';
  return new Promise((resolve) => {
    let done = false;
    const finish = (v) => { if (done) return; done = true; form.removeEventListener('submit', onSubmit); cancel.removeEventListener('click', onCancel); dlg.removeEventListener('close', onClose); resolve(v); };
    const onSubmit = (e) => { e.preventDefault(); const v = inp.value; dlg.close(); finish(v); };
    const onCancel = () => { dlg.close(); finish(null); };
    const onClose = () => { if (!dlg.open) finish(null); };   // событие close приходит с задержкой: не закрыть им следующий вопрос
           // Esc / клик вне
    form.addEventListener('submit', onSubmit);
    cancel.addEventListener('click', onCancel);
    dlg.addEventListener('close', onClose);
    dlg.showModal();
    inp.focus();
    if (def) { const dot = def.lastIndexOf('.'); inp.setSelectionRange(0, dot > 0 ? dot : def.length); }
  });
}

// «Ctrl+Shift+T» → проверка события; по ev.code, чтобы работало и на русской раскладке
const CODE = { Equal: '=', Minus: '-', Space: 'SPACE', Tab: 'TAB', Delete: 'DELETE', Backquote: '`', Comma: ',', Period: '.' };
function keyName(ev) { return CODE[ev.code] || ev.code.replace(/^Key|^Digit|^Numpad/, '').toUpperCase(); }
function match(ev, spec) {
  if (!spec) return false;
  const parts = spec.toUpperCase().split('+');
  const k = parts.pop();
  return ev.ctrlKey === parts.includes('CTRL') && ev.shiftKey === parts.includes('SHIFT') && ev.altKey === parts.includes('ALT') && keyName(ev) === (k === '' ? '+' : k);
}

// ─── вкладки ────────────────────────────────────────────────────
function makeTerm(container, opts = {}) {
  const term = new Terminal({
    fontFamily: '"' + CFG.font.family + '", ' + getComputedStyle(document.body).getPropertyValue('--mono'),
    fontSize: CFG.font.size, lineHeight: CFG.font.lineHeight, cursorBlink: true, cursorStyle: 'block',
    allowTransparency: true, theme: THEME, scrollback: opts.scrollback || CFG.scrollback, allowProposedApi: true,
    windowsPty: { backend: 'conpty' }, macOptionIsMeta: false, rightClickSelectsWord: false,
  });
  const fit = new FitAddon.FitAddon();
  term.loadAddon(fit);
  term.loadAddon(new WebLinksAddon.WebLinksAddon((_e, url) => nr.openLink(url)));
  term.open(container);
  return { term, fit };
}

async function openTab(kind, ref, opts = {}) {
  const info = kind === 'profile' ? CFG.profiles.find((p) => p.id === ref) : CFG.servers.find((s) => s.id === ref);
  if (!info) return toast('Не найдено: ' + ref, true);
  const priv = !!opts.private || (kind === 'server' && info.private);
  const box = el('div', 'term');
  $('#terms').appendChild(box);
  const { term, fit } = makeTerm(box, { scrollback: priv ? 2000 : 0 });
  const tab = { tid: ++tabSeq, kind, ref, name: info.name, color: info.color || (kind === 'server' ? '#FF4655' : '#5CE1E6'),
    private: priv, box, term, fit, pty: null, alive: true, lastOut: 0, burst: 0, title: '', lastActive: Date.now(), retries: 0 };
  // tmux: у каждой вкладки сервера своя именованная сессия — при переподключении попадаем в неё же
  if (kind === 'server' && info.tmux) {
    const used = new Set(tabs.filter((t) => t.kind === 'server' && t.ref === ref).map((t) => t.tmux));
    let n = 1; while (used.has('nr' + n)) n++;
    tab.tmux = 'nr' + n;
  }
  tabs.push(tab);
  wireTerm(tab);
  watchSize(tab);
  renderTabs();
  activate(tab);
  fit.fit();
  await spawnInto(tab);
  return tab;
}
async function spawnInto(tab) {
  const { term } = tab;
  try {
    const r = await nr.spawn(tab.kind, tab.ref, Math.max(term.cols, 2), Math.max(term.rows, 2), tab.tmux ? { tmux: tab.tmux } : {});
    tab.pty = r.id; byPty.set(r.id, tab);
    tab.server = r.server || null;
    tab.alive = true; tab.startedAt = Date.now();
  } catch (e) {
    term.write('\r\n\x1b[31m[NETRUNNER] не запустилось: ' + errText(e) + '\x1b[0m\r\n');
    tab.alive = false;
  }
  renderTabs(); if (tab === active) status();
}
// перезапуск/переподключение мёртвой вкладки в том же окне терминала
async function reconnect(tab) {
  if (!tab || tab.closed || tab.alive) return;
  clearTimeout(tab.retryT);
  if (tab.pty) byPty.delete(tab.pty);
  tab.term.write('\r\n\x1b[38;2;92;225;230m[' + (tab.kind === 'server' ? 'переподключаюсь' + (tab.tmux ? ' к tmux-сессии ' + tab.tmux : '') : 'перезапускаю') + '…]\x1b[0m\r\n');
  tab.agentState = null;
  await spawnInto(tab);
}

function wireTerm(tab) {
  const { term } = tab;
  term.onData((d) => {
    if (!tab.alive) { if (d === '\r' && !tab.closed) reconnect(tab); return; }
    if (tab.pty) nr.write(tab.pty, d);
    tab.burst = 0; tab.attn = false; markAttn(tab, false);
    if (tab.agentState === 'done') setAgentState(tab, 'idle');
  });
  tab.box.addEventListener('mousedown', () => { if (split && split.includes(tab) && active !== tab) activate(tab); }, true);
  term.onResize(({ cols, rows }) => { if (tab.pty) nr.resize(tab.pty, cols, rows); scheduleScan(tab); });
  term.onTitleChange((t) => { tab.title = t; renderTabs(); if (tab === active) status(); });
  term.onBell(() => notifyTab(tab, 'сигнал'));
  // OSC 9 / OSC 777: уведомления, которые шлют сами программы
  term.parser.registerOscHandler(9, (data) => { if (!/^\d+;/.test(data)) notifyTab(tab, data); return true; });
  term.parser.registerOscHandler(777, (data) => { const p = data.split(';'); if (p[0] === 'notify') notifyTab(tab, p.slice(2).join(';') || p[1]); return true; });
  term.attachCustomKeyEventHandler((ev) => handleKey(ev, tab));
  // OSC 7: шелл сообщает текущую папку (file://host/path) — от неё считаем относительные пути картинок
  term.parser.registerOscHandler(7, (data) => { const m = /^file:\/\/[^/]*(\/.*)$/.exec(data); if (m) { try { tab.cwd = decodeURIComponent(m[1]); } catch { tab.cwd = m[1]; } } return true; });
  // OSC 52: программа сама кладёт текст в буфер обмена (так копирует Claude Code — «c to copy» на экране входа и т.п.).
  // Формат: 52;<c|p|s…>;<base64>. Запрос чтения буфера («?») не выполняем — программам незачем читать твой буфер.
  term.parser.registerOscHandler(52, (data) => {
    const i = data.indexOf(';'); const b64 = i >= 0 ? data.slice(i + 1) : '';
    if (!b64 || b64 === '?') return true;
    try {
      const bin = atob(b64.replace(/\s+/g, '')); const bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
      const text = new TextDecoder('utf-8').decode(bytes);
      if (text && text.length <= 1e6) { nr.copy(text); toast('Скопировано'); }
    } catch { }
    return true;
  });
  term.registerLinkProvider(imageLinks(tab));
  term.registerLinkProvider(wrappedUrlLinks(tab));        // ссылки, порубленные программой по ширине окна
  // копирование прямо выделением (как в Windows Terminal): отпустил мышь — выделенное уже в буфере
  tab.box.addEventListener('mouseup', (ev) => {
    if (ev.button !== 0) return;
    const sel = selText(term);
    if (sel) { nr.copy(sel); copyHint(); }
  });
  tab.box.addEventListener('contextmenu', async (ev) => {      // правый клик: есть выделение — копировать, нет — вставить
    ev.preventDefault();
    if (term.hasSelection()) { nr.copy(selText(term)); term.clearSelection(); toast('Скопировано'); }
    else smartPaste(tab);
  });
}
// «чистое» копирование: терминал (и Claude Code) сам переносит строки по ширине окна и ставит отступы,
// поэтому сырое выделение — это рубленые строки с пробелами в начале и конце. Здесь:
//   маркеры ● ⏺ ⎿ убираются, общий отступ снимается, хвостовые пробелы режутся,
//   строки, перенесённые из-за ширины окна, склеиваются обратно в абзац, лишние пустые строки схлопываются.
// Ctrl+Shift+C — копирование как есть, без обработки.
function cleanCopy(raw, cols) {
  let lines = String(raw).replace(/\r\n?/g, '\n').split('\n')
    .map((l) => l.replace(/[ \t ]+$/, '').replace(/^(\s*)[●⏺⎿](\s+)/, (_m, a, b) => a + ' ' + b));
  const ind = (l) => l.length - l.trimStart().length;
  const body = lines.filter((l) => l.trim());
  if (!body.length) return '';
  const cut = Math.min(...body.map(ind));
  lines = lines.map((l) => (l.trim() ? l.slice(cut) : ''));
  const width = Math.max(20, (cols || 80) - cut);
  const listStart = /^\s*([-*•+]|\d+[.)])\s/;
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i], prev = out.length ? out[out.length - 1] : null, prevRaw = i ? lines[i - 1] : null;
    // предыдущая строка была перенесена по ширине, если следующее слово на неё бы не влезло
    const firstWord = (l.trim().split(/\s+/)[0] || '').length;
    const wrapped = prev !== null && prevRaw && prevRaw.trim() && l.trim() && !listStart.test(l)
      && ind(l) >= ind(prevRaw) - 0 && prevRaw.length + 1 + firstWord > width - 4 && prevRaw.length > width * 0.6;
    if (wrapped) out[out.length - 1] = prev + ' ' + l.trim();
    else if (!l.trim() && prev === '') continue;                 // несколько пустых строк → одна
    else out.push(l);
  }
  while (out.length && !out[0]) out.shift();
  while (out.length && !out[out.length - 1]) out.pop();
  return out.join('\n');
}
const selText = (term) => cleanCopy(term.getSelection(), term.cols);

// подсказка про выделение — первые разы, чтобы было понятно (в TUI Claude выделять с зажатым Shift)
let copyHints = +(localStorage.getItem('nr.copyHints') || 0);
function copyHint() {
  if (copyHints >= 3) { toast('Скопировано'); return; }
  copyHints++; localStorage.setItem('nr.copyHints', copyHints);
  toast('Скопировано · выделяй мышью (в Claude — с зажатым Shift), правый клик — вставить');
}

function activate(tab) {
  if (split && tab && !split.includes(tab)) {                 // открыли третью вкладку — она встаёт на место текущей половины
    const i = split.indexOf(active); split[i >= 0 ? i : 1] = tab;
  }
  active = tab;
  if (tab) tab.lastActive = Date.now();
  if (tab && tab.agentState === 'done') tab.agentState = 'idle';
  $('#terms').classList.toggle('split', !!split);
  for (const t of tabs) {
    t.box.classList.toggle('active', t === tab);
    t.box.classList.toggle('pane-l', !!split && split[0] === t);
    t.box.classList.toggle('pane-r', !!split && split[1] === t);
  }
  renderAskBar(); renderPortHint(); if (findOpen) findReset();
  renderTabs(); status();
  $('#app').classList.toggle('notabs', !tab);
  renderTray();
  if (tab) { markAttn(tab, false); requestAnimationFrame(() => { fitNow(tab); if (split) split.forEach((t) => t !== tab && fitNow(t)); tab.term.focus(); }); }
}

function closeTab(tab) {
  if (!tab) return;
  if (tab.pty) nr.kill(tab.pty);
  byPty.delete(tab.pty);
  tab.alive = false; tab.closed = true;
  clearTimeout(tab.retryT); clearTimeout(tab.fitT);
  if (tab.ro) { tab.ro.disconnect(); tab.ro = null; }
  if (split && split.includes(tab)) split = null;
  if (tab.masks) { for (const d of tab.masks.values()) try { d.dispose(); } catch { } tab.masks.clear(); }
  if (tab.img) { clearTimeout(tab.img.scanT); tab.img.list = []; tab.img.q = []; }
  try { tab.term.clear(); tab.term.reset(); } catch { }        // буфер стирается до освобождения памяти
  tab.term.dispose();
  tab.box.remove();
  const i = tabs.indexOf(tab);
  tabs.splice(i, 1);
  if (active === tab) activate(tabs[Math.min(i, tabs.length - 1)] || null);
  renderTabs();
}

function renderTabs() {
  const box = $('#tabs');
  box.replaceChildren();
  for (const t of tabs) {
    const b = el('div', 'tab' + (t === active ? ' active' : '') + (t.attn ? ' attn' : '') + (t.alive ? '' : ' dead')
      + (t.agentState ? ' st-' + t.agentState : '') + (split && split.includes(t) ? ' in-split' : ''));
    b.setAttribute('role', 'tab'); b.tabIndex = 0;
    b.style.setProperty('--c', t.color);
    b.append(el('span', 'dot'));
    if (t.private) { const l = svg('i-lock'); l.classList.add('lock'); b.append(l); }
    const nm = el('span', 'name'); if (t.kind === 'server') maskInto(nm, t.name); else nm.textContent = t.name; b.append(nm);
    const x = el('span', 'x', '×'); x.title = 'Закрыть (Ctrl+Shift+W)';
    x.addEventListener('click', (e) => { e.stopPropagation(); closeTab(t); });
    b.append(x);
    b.title = (t.title || t.name) + (t.agentState ? '\n' + AGENT_TXT[t.agentState] : '') + (t.alive ? '' : '\nпроцесс завершён — Enter во вкладке: ' + (t.kind === 'server' ? 'переподключиться' : 'перезапустить'));
    b.addEventListener('click', () => activate(t));
    b.addEventListener('auxclick', (e) => { if (e.button === 1) closeTab(t); });
    box.append(b);
  }
  saveSessionSoon();
}

function status() {
  const t = active;
  maskInto($('#stTab'), t ? (t.kind === 'server' ? 'ssh ' : '') + t.name + (t.title ? '  ·  ' + t.title.slice(0, 60) : '') : '—');
  $('#stPriv').hidden = !(t && t.private);
  renderAgentStatus();
}

// ─── вывод pty ──────────────────────────────────────────────────
nr.onData(({ id, data }) => {
  const tab = byPty.get(id);
  if (tab) { tab.term.write(data); tab.lastOut = Date.now(); tab.burst += data.length; scheduleScan(tab); return; }
  if (pv.pty === id && pv.term) pv.term.write(data);
});
nr.onExit(({ id, code }) => {
  const tab = byPty.get(id);
  if (tab) {
    tab.alive = false;
    tab.agentState = null;
    const srv = tab.kind === 'server' && CFG.servers.find((x) => x.id === tab.ref);
    // связь оборвалась (ssh: код 255) у tmux-сервера → переподключаемся сами, с паузой и не до бесконечности
    const auto = srv && srv.tmux && code !== 0 && Date.now() - (tab.startedAt || 0) > 4000 ? tab.retries < 6 : false;
    tab.term.write('\r\n\x1b[38;2;224;58;74m[' + (tab.kind === 'server' && code !== 0 ? 'связь потеряна' : 'процесс завершён') + ', код ' + code
      + (auto ? ' · переподключусь через ' + (3 << tab.retries) + ' с' : '') + ' · Enter — ' + (tab.kind === 'server' ? 'переподключиться' : 'перезапустить') + ' · закрыть: Ctrl+Shift+W]\x1b[0m\r\n');
    if (auto) { tab.retryT = setTimeout(() => reconnect(tab), (3 << tab.retries) * 1000); tab.retries++; }
    else if (Date.now() - (tab.startedAt || 0) > 60000) tab.retries = 0;
    renderTabs(); if (tab === active) status();
  }
});
nr.onTabFocus((tid) => { const t = tabs.find((x) => x.tid === tid); if (t) activate(t); });

// ─── уведомления: программа замолчала после работы — значит готово или ждёт ответа ─
function markAttn(tab, on) { if (tab.attn !== on) { tab.attn = on; renderTabs(); } }
function notifyTab(tab, text) {
  const focused = document.hasFocus() && tab === active;
  if (focused) return;
  markAttn(tab, true);
  nr.notify('NETRUNNER · ' + tab.name, text || 'Готово или ждёт ответа', tab.tid);
}
setInterval(() => {
  const quiet = (CFG.notify.idleSeconds || 6) * 1000;
  const now = Date.now();
  for (const t of tabs) {
    if (!t.agent && t.burst > 3000 && now - t.lastOut > quiet) {
      t.burst = 0;
      notifyTab(t, (t.title && t.title.replace(/^[^\p{L}\p{N}]+/u, '')) || 'Готово или ждёт ответа');
    }
  }
}, 1000);

// приватная вкладка размывается, когда окно не в фокусе (от чужих глаз)
window.addEventListener('blur', () => { for (const t of tabs) if (t.private) t.box.classList.add('veil'); });
window.addEventListener('focus', () => { for (const t of tabs) t.box.classList.remove('veil'); });

// ─── вставка: Ctrl+V для всего ──────────────────────────────────
async function smartPaste(tab, textOnly) {
  if (!tab || !tab.alive) return;
  try {
    const r = textOnly ? await nr.pasteText() : await nr.paste();
    if (!r.text) return;
    if (tab.kind === 'server' && r.paths && r.paths.length) {
      // картинки (скрин из буфера ИЛИ скопированный файл-картинка) → заливаем на сервер и вставляем
      // удалённый путь, чтобы Claude на сервере их увидел; прочие файлы → диалог загрузки, как раньше
      if (r.type === 'image' || r.paths.every(isImagePath)) return imgToServerPaste(tab, r.paths);
      return openUpload(tab.ref, r.paths);
    }
    // путь к картинке — без хвостового пробела: иначе Claude не распознаёт его как картинку
    tab.term.paste(r.type === 'path' ? r.text + ' ' : r.text);
    if (r.type === 'image') toast('Картинка вставлена как файл');
  } catch (e) { toast(errText(e), true); }
}

// ─── сервер: вход для SFTP-«чата» (ключ / пароль / новый ключ сервера) ───
// call(auth) → ответ главного процесса; если сервер просит пароль или подтверждение ключа — спрашиваем
// и повторяем. Возвращает ответ { ok:true… } / { ok:false, error } или null, если пользователь отменил.
async function serverAuth(sid, call) {
  const s = CFG.servers.find((x) => x.id === sid);
  const auth = {};
  for (let i = 0; i < 6; i++) {
    let r;
    try { r = await call(auth); } catch (e) { return { ok: false, error: errText(e) }; }
    if (!r || r.ok) return r;
    if (r.hostKeyChanged || r.hostKeyNew) {
      const msg = r.hostKeyChanged ? '⚠ КЛЮЧ СЕРВЕРА ИЗМЕНИЛСЯ (' + r.fingerprint + '). Доверять и продолжить?'
        : 'Новый сервер, отпечаток ключа ' + r.fingerprint + '. Доверять?';
      if (!confirm(msg)) return null;
      auth.acceptNewKey = true; continue;
    }
    if (r.needPass) {
      const forKey = r.keyPass || (s && s.identityFile);
      const v = await askSecret(forKey ? 'Пароль от SSH-ключа' : 'Пароль пользователя',
        (s ? s.name : 'сервер') + (forKey ? ' · введи passphrase от ключа (запомню зашифрованным)' : ' · введи пароль пользователя (спрошу один раз за сессию)'));
      if (v == null) return null;
      if (forKey) auth.passphrase = v; else auth.password = v;
      continue;
    }
    return r;
  }
  return { ok: false, error: 'не удалось подключиться к серверу' };
}

// ─── пути → в чат вкладки сервера ────────────────────────────────
const quotePath = (p) => (/[\s&()^;,']/.test(p) ? '"' + p + '"' : p);     // это текст для агента, не шелл — только кавычки
const sentPaths = new Set();               // то, что мы сами вставили, — не показываем в ленте картинок
function serverTab(sid) {
  if (active && active.kind === 'server' && active.ref === sid && active.alive) return active;
  return tabs.find((t) => t.kind === 'server' && t.ref === sid && t.alive) || null;
}
// вставить пути в вкладку: картинки — без хвостового пробела (так Claude распознаёт их как картинки)
function pastePaths(tab, paths) {
  for (const p of paths) sentPaths.add(p);
  const allImg = paths.every(isImagePath);
  tab.term.paste(paths.map(quotePath).join(' ') + (allImg ? '' : ' '));
  if (tab !== active) activate(tab);
  tab.term.focus();
}
// в чат сервера; нет открытой вкладки — пути в буфер. true = вставлено во вкладку
function toChat(sid, paths) {
  if (!paths || !paths.length) return false;
  const tab = serverTab(sid);
  if (tab) { pastePaths(tab, paths); return true; }
  nr.copy(paths.map(quotePath).join(' '));
  toast('Вкладка сервера не открыта — пути скопированы в буфер');
  return false;
}

// вставка картинки(ок) в серверную вкладку: заливаем по SFTP и печатаем удалённые пути,
// чтобы Claude, запущенный на сервере, увидел картинку. Пароль/passphrase спросит один раз за сессию.
async function imgToServerPaste(tab, localPaths) {
  const list = (Array.isArray(localPaths) ? localPaths : [localPaths]).filter(Boolean);
  if (!list.length) return;
  const sid = tab.ref;
  const done = [];
  toast(list.length > 1 ? 'Заливаю ' + list.length + ' картинки на сервер…' : 'Заливаю скрин на сервер…');
  for (const lp of list) {
    const r = await serverAuth(sid, (auth) => nr.imgToServer(sid, lp, auth));
    if (!r) return toast('Отменено', true);
    if (!r.ok) return toast(errText(r.error) || 'не удалось залить на сервер', true);
    done.push(r.path);
  }
  if (done.length && tab.alive) pastePaths(tab, done);
  toast(done.length > 1 ? done.length + ' картинки на сервере, пути вставлены' : 'Скрин на сервере, путь вставлен');
}

// ─── клавиши ────────────────────────────────────────────────────
function handleKey(ev, tab) {
  if (ev.type !== 'keydown') return true;
  const K = CFG.keys;
  if (ev.altKey && !ev.ctrlKey && !ev.metaKey && /^Digit[1-9]$/.test(ev.code) && tab.askOpts && tab.agentState === 'ask') {   // Alt+1…9 — ответ на вопрос агента
    ev.preventDefault(); answerAsk(tab, ev.code.slice(5)); return false;
  }
  if (ev.key === 'Escape' && findOpen) { ev.preventDefault(); closeFind(); return false; }
  const pasteMod = ev.ctrlKey || (MAC && ev.metaKey);          // mac: Cmd+V — та же умная вставка (скрин → на сервер)
  if (pasteMod && !ev.altKey && ev.code === 'KeyV') { ev.preventDefault(); lastKeyPaste = Date.now(); smartPaste(tab, ev.shiftKey); return false; }
  if (MAC && ev.metaKey && !ev.altKey && ev.code === 'KeyC') {
    if (tab.term.hasSelection()) { nr.copy(selText(tab.term)); tab.term.clearSelection(); toast('Скопировано'); }
    ev.preventDefault(); return false;
  }
  if (ev.ctrlKey && !ev.altKey && ev.code === 'KeyC' && (ev.shiftKey || tab.term.hasSelection())) {
    if (tab.term.hasSelection()) { nr.copy(ev.shiftKey ? tab.term.getSelection() : selText(tab.term)); tab.term.clearSelection(); if (ev.shiftKey) toast('Скопировано как есть'); }
    ev.preventDefault(); return false;
  }
  if (appKey(ev)) { ev.preventDefault(); return false; }
  return true;
}

// mac: «Правка → Вставить» (Cmd+V из меню). Если клавишу уже обработал терминал — не вставляем второй раз.
let lastKeyPaste = 0;
nr.onMenuPaste((mode) => {
  if (Date.now() - lastKeyPaste < 400) return;
  const ae = document.activeElement;
  const inTerm = active && ae && active.box.contains(ae) && !document.querySelector('dialog[open]');
  if (inTerm) smartPaste(active, mode === 'text'); else nr.nativePaste();
});
// mac: привычные Cmd-сочетания поверх настраиваемых Ctrl+Shift (Ctrl на маке остаётся терминалу)
function macKey(ev) {
  if (!MAC || !ev.metaKey || ev.ctrlKey || ev.altKey) return false;
  const c = ev.code;
  if (!ev.shiftKey && c === 'KeyT') { openTab('profile', CFG.defaultProfile); return true; }
  if (ev.shiftKey && c === 'KeyN') { openTab('profile', CFG.defaultProfile, { private: true }); return true; }
  if (!ev.shiftKey && c === 'KeyW') { closeTab(active); return true; }
  if (ev.shiftKey && (c === 'BracketLeft' || c === 'BracketRight')) {
    if (tabs.length) { const d = c === 'BracketRight' ? 1 : -1; activate(tabs[(tabs.indexOf(active) + d + tabs.length) % tabs.length]); }
    return true;
  }
  if (!ev.shiftKey && /^Digit[1-9]$/.test(c)) { const t = tabs[+c.slice(5) - 1]; if (t) activate(t); return true; }
  if (!ev.shiftKey && (c === 'Equal' || c === 'NumpadAdd')) { setFont(CFG.font.size + 1); return true; }
  if (!ev.shiftKey && (c === 'Minus' || c === 'NumpadSubtract')) { setFont(CFG.font.size - 1); return true; }
  if (!ev.shiftKey && c === 'Digit0') { setFont(12); return true; }
  if (!ev.shiftKey && c === 'KeyO') { attach(); return true; }
  if (!ev.shiftKey && c === 'KeyK') { if (active) active.term.clear(); return true; }      // как в Terminal.app
  if (!ev.shiftKey && c === 'KeyF') { openFind(); return true; }
  if (!ev.shiftKey && c === 'KeyD') { toggleSplit(); return true; }
  if (ev.shiftKey && c === 'KeyP') { openPalette(); return true; }
  return false;
}
function appKey(ev) {
  if (macKey(ev)) return true;
  const K = CFG.keys;
  if (match(ev, K.palette || 'Ctrl+Shift+P')) { openPalette(); return true; }
  if (match(ev, K.search || 'Ctrl+Shift+F')) { openFind(); return true; }
  if (match(ev, K.split || 'Ctrl+Shift+D')) { toggleSplit(); return true; }
  if (match(ev, K.changes || 'Ctrl+Shift+G')) { openChanges(); return true; }
  if (match(ev, K.newTab)) { openTab('profile', CFG.defaultProfile); return true; }
  if (match(ev, K.privateTab)) { openTab('profile', CFG.defaultProfile, { private: true }); return true; }
  if (match(ev, K.closeTab)) { closeTab(active); return true; }
  if (match(ev, K.nextTab) || match(ev, K.prevTab)) {
    if (tabs.length) { const d = match(ev, K.nextTab) ? 1 : -1; activate(tabs[(tabs.indexOf(active) + d + tabs.length) % tabs.length]); }
    return true;
  }
  if (ev.ctrlKey && !ev.shiftKey && !ev.altKey && /^Digit[1-9]$/.test(ev.code)) { const t = tabs[+ev.code.slice(5) - 1]; if (t) activate(t); return true; }
  if (match(ev, K.sidebar)) { toggleSide(); return true; }
  if (match(ev, K.voice)) { toggleVoice(); return true; }
  if (match(ev, K.wipe)) { wipe(); return true; }
  if (match(ev, K.upload)) { if (active && active.kind === 'server') openUpload(active.ref, []); else toast('Загрузка — во вкладке сервера', true); return true; }
  if (match(ev, K.attach || 'Ctrl+Shift+O')) { attach(); return true; }
  if (match(ev, K.fontUp)) { setFont(CFG.font.size + 1); return true; }
  if (match(ev, K.fontDown)) { setFont(CFG.font.size - 1); return true; }
  if (match(ev, K.fontReset)) { setFont(12); return true; }
  return false;
}
window.addEventListener('keydown', (ev) => {
  if (ev.target.closest && ev.target.closest('.xterm')) return;       // это обработал терминал
  if (document.querySelector('dialog[open]')) return;
  if (appKey(ev)) ev.preventDefault();
});

function setFont(size) {
  size = Math.max(7, Math.min(40, size));
  CFG.font.size = size;
  for (const t of tabs) { t.term.options.fontSize = size; try { t.fit.fit(); } catch { } }
  nr.setFont(size);
}
function toggleSide() { $('#app').classList.toggle('noside'); setTimeout(refit, 30); }
// Подгонка размера терминала. Раньше подгонялось только при изменении всей рабочей области (#stage) — а размер
// конкретной коробки меняется и без этого (две половины, полоска сверху, смена вкладки в половине), и тогда
// программа рисовала шире видимого: текст уходил за край вместо переноса. Теперь каждая вкладка сама следит
// за своей коробкой. Новый размер уходит в программу с паузой 80 мс: пока тянешь окно, Claude не перерисовывает
// экран на каждый пиксель (от этого текст «уезжал» вверх), а получает один размер, когда отпустил.
function fitNow(t) {
  if (!t || t.closed) return;
  const r = t.box.getBoundingClientRect();
  if (r.width < 20 || r.height < 20) return;                 // коробка ещё не разложена — нечего мерить
  try { t.fit.fit(); } catch { }
}
function scheduleFit(t, ms = 80) { clearTimeout(t.fitT); t.fitT = setTimeout(() => fitNow(t), ms); }
function refit() { for (const t of tabs) fitNow(t); }
function watchSize(t) { t.ro = new ResizeObserver(() => scheduleFit(t)); t.ro.observe(t.box); }

// ─── боковая панель ─────────────────────────────────────────────
function renderSide() {
  const pBox = $('#profiles'); pBox.replaceChildren();
  for (const p of CFG.profiles) {
    const b = el('button', 'item'); b.style.setProperty('--c', p.color);
    b.append(el('span', 't', p.name));
    b.addEventListener('click', () => openTab('profile', p.id));
    pBox.append(b);
  }
  const sBox = $('#servers'); sBox.replaceChildren();
  for (const s of CFG.servers) {
    const b = el('div', 'item'); b.style.setProperty('--c', '#FF4655'); b.tabIndex = 0;
    const t = el('span', 't'); const nmt = el('span'); maskInto(nmt, s.name); t.append(nmt);
    const sub = el('span', 'sub'); sub.append(document.createTextNode((s.user ? s.user + '@' : '')), hostSpan(s.host),
      MASK ? Object.assign(el('span', 'masked', ':' + s.port), {}) : document.createTextNode(':' + s.port));
    t.append(sub);
    b.append(t);
    if (s.hasProxy) { const x = el('span', 'badge px' + (s.proxyOff ? ' off' : ''), s.proxyOff ? 'PROXY OFF' : 'PROXY'); x.title = s.proxyOff ? 'Прокси сохранён, но отключён — подключение напрямую' : s.proxyLabel; b.append(x); }
    if (s.private) b.append(el('span', 'badge pv', 'PRIV'));
    const acts = el('span', 'acts');
    const u = el('button'); u.title = 'Загрузить файлы'; u.append(svg('i-up')); u.addEventListener('click', (e) => { e.stopPropagation(); openUpload(s.id, []); });
    const ed = el('button'); ed.title = 'Настроить'; ed.append(svg('i-edit')); ed.addEventListener('click', (e) => { e.stopPropagation(); editServer(s); });
    const fb = el('button'); fb.title = 'Файлы сервера'; fb.append(svg('i-folder')); fb.addEventListener('click', (e) => { e.stopPropagation(); openExplorer(s.id); });
    const pv = el('button'); pv.title = 'Проверка приватности'; pv.append(svg('i-shield')); pv.addEventListener('click', (e) => { e.stopPropagation(); privacyCheck(s.id); });
    acts.append(fb, pv, u, ed); b.append(acts);
    b.addEventListener('click', () => openTab('server', s.id));
    b.addEventListener('keydown', (e) => { if (e.key === 'Enter') openTab('server', s.id); });
    sBox.append(b);
  }
  if (!CFG.servers.length) sBox.append(el('p', 'sub', 'Пока пусто — добавь «+»'));
  const qBox = $('#quick'); qBox.replaceChildren();
  for (const q of CFG.quick) {
    const b = el('button', 'chip', q.label);
    b.addEventListener('click', async () => {
      if (!active || !active.alive) return toast('Нет активной вкладки', true);
      nr.write(active.pty, await nr.quick(q.i)); active.term.focus();
    });
    qBox.append(b);
  }
  const pBox2 = $('#prompts'); pBox2.replaceChildren();
  for (const q of CFG.prompts || []) {
    const b = el('button', 'chip pr', q.label); b.title = q.text;
    b.addEventListener('click', () => runPrompt(q));
    pBox2.append(b);
  }
  if (!(CFG.prompts || []).length) pBox2.append(el('span', 'sub', 'пусто — добавь в «Настройки → Промпты»'));
}

// меню «+»
function showMenu(anchor) {
  const m = $('#menu'); m.replaceChildren();
  const add = (label, color, fn, hint) => { const b = el('button'); const sw = el('span', 'sw'); sw.style.setProperty('--c', color); b.append(sw, el('span', '', label)); if (hint) b.append(el('small', '', hint)); b.addEventListener('click', () => { hideMenu(); fn(); }); m.append(b); };
  for (const p of CFG.profiles) add(p.name, p.color, () => openTab('profile', p.id), p.id === CFG.defaultProfile ? 'Ctrl+Shift+T' : '');
  m.append(el('hr'));
  add('Приватная вкладка', '#F3E600', () => openTab('profile', CFG.defaultProfile, { private: true }), 'Ctrl+Shift+N');
  for (const s of CFG.servers) add('ssh ' + s.name, '#FF4655', () => openTab('server', s.id));
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, innerWidth - 240) + 'px'; m.style.top = r.bottom + 2 + 'px';
  m.hidden = false;
  m.querySelector('button').focus();
}
function hideMenu() { $('#menu').hidden = true; }
document.addEventListener('mousedown', (e) => { if (!e.target.closest('#menu') && e.target.id !== 'newTab') hideMenu(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hideMenu(); });

// ─── сервер: редактор ───────────────────────────────────────────
let editing = null;
function editServer(s) {
  editing = s || null;
  const f = $('#srvForm');
  f.reset();
  f.name.value = s ? s.name : ''; f.host.value = s ? s.host : ''; f.port.value = s ? s.port : 22; f.user.value = s ? s.user : 'root';
  f.identityFile.value = s ? s.identityFile : ''; f.private.checked = s ? s.private : true; f.strictCrypto.checked = s ? s.strictCrypto : true; f.tmux.checked = s ? !!s.tmux : false;
  f.proxy.value = '';
  $('#proxySaved').textContent = s && s.hasProxy ? 'Сохранён (зашифрован): ' + s.proxyLabel + '. Пусто = оставить как есть.' : 'Пусто = без прокси. Хранится зашифрованным (DPAPI).';
  f.proxyOff.checked = s ? !!s.proxyOff : false;
  f.proxyOff.parentElement.hidden = !(s && s.hasProxy);   // отключать нечего, если прокси не сохранён
  f.noproxy.parentElement.hidden = !(s && s.hasProxy);
  $('#srvDel').hidden = !s;
  setMsg('#srvMsg', '');
  $('#srvDlg').showModal();
  f.host.focus();
}
function formServer() {
  const f = $('#srvForm');
  const o = { id: editing ? editing.id : undefined, name: f.name.value, host: f.host.value, port: Number(f.port.value), user: f.user.value,
    identityFile: f.identityFile.value, private: f.private.checked, strictCrypto: f.strictCrypto.checked, proxyOff: f.proxyOff.checked, tmux: f.tmux.checked };
  if (f.noproxy.checked) o.proxy = '';
  else if (f.proxy.value.trim()) o.proxy = f.proxy.value.trim();
  else if (!editing) o.proxy = '';
  return o;
}
function setMsg(sel, text, kind) { const m = $(sel); m.textContent = text; m.className = 'msg' + (kind ? ' ' + kind : ''); }
$('#srvForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  try { CFG = await nr.serverSave(formServer()); renderSide(); $('#srvDlg').close(); toast('Сервер сохранён'); }
  catch (er) { setMsg('#srvMsg', errText(er), 'err'); }
});
$('#srvTest').addEventListener('click', async () => {
  setMsg('#srvMsg', 'Проверяю…');
  $('#srvTest').disabled = true;
  try { const r = await nr.serverTest(formServer()); setMsg('#srvMsg', r.text, r.ok ? 'ok' : 'err'); }
  catch (er) { setMsg('#srvMsg', errText(er), 'err'); }
  $('#srvTest').disabled = false;
});
$('#srvCancel').addEventListener('click', () => $('#srvDlg').close());
$('#srvDel').addEventListener('click', async () => {
  if (!editing) return;
  if ($('#srvDel').dataset.sure !== '1') { $('#srvDel').dataset.sure = '1'; $('#srvDel').textContent = 'Точно удалить?'; return; }
  CFG = await nr.serverDelete(editing.id); renderSide(); $('#srvDlg').close();
});
$('#srvDlg').addEventListener('close', () => { $('#srvDel').dataset.sure = ''; $('#srvDel').textContent = 'Удалить'; $('#srvForm').proxy.value = ''; if (active) active.term.focus(); });

// ─── загрузка файлов на сервер ──────────────────────────────────
// SFTP через тот же туннель; по завершении главный процесс отдаёт АБСОЛЮТНЫЕ пути на сервере,
// и они сразу вставляются в чат вкладки этого сервера (агент видит файлы без ручного набора).
const up = { sid: null, files: [], running: false, job: null, confirm: false, upId: 0, paths: [] };
let upSeq = 0;
const upDirKey = (sid) => 'nr.upDir.' + sid;
function openUpload(sid, files) {
  const s = CFG.servers.find((x) => x.id === sid);
  if (!s) return;
  if (up.running && $('#upDlg').open) { up.files = [...new Set([...up.files, ...files])]; renderUpList(); return; }
  up.sid = sid; up.files = [...new Set(files)]; up.paths = [];
  resetPrep();
  $('#upStrip').checked = CFG.metadata ? CFG.metadata.stripOnUpload !== false : true;
  maskInto($('#upSrv'), s.name + (s.hasProxy ? ' · через прокси' : ''));   // IP в названии размывается в режиме трансляции
  try { $('#upDir').value = localStorage.getItem(upDirKey(sid)) || ''; } catch { $('#upDir').value = ''; }
  showUpDone(null);
  setProg(null);
  setMsg('#upMsg', serverTab(sid) ? '' : 'Вкладка этого сервера не открыта — после загрузки пути скопирую в буфер');
  $('#upGo').disabled = false;
  renderUpList();
  if (!$('#upDlg').open) $('#upDlg').showModal();
}
function renderUpList() {
  const ul = $('#upList'); ul.replaceChildren();
  for (const f of up.files) {
    const li = el('li'); const nm = el('span', '', shortName(f)); nm.title = f; li.append(nm);
    const x = el('button', '', '×'); x.disabled = up.running;
    x.addEventListener('click', () => { up.files = up.files.filter((y) => y !== f); resetPrep(); renderUpList(); });
    li.append(x); ul.append(li);
  }
  if (!up.files.length) ul.append(el('li', 'empty', 'Файлов нет — перетащи их сюда или на вкладку сервера, или нажми «Добавить файлы»'));
}
$('#upAdd').addEventListener('click', async () => { up.files = [...new Set([...up.files, ...(await nr.pickFiles('Файлы на сервер'))])]; resetPrep(); renderUpList(); });
$('#upStrip').addEventListener('change', resetPrep);
// файлы можно бросить прямо в окно загрузки
$('#upDlg').addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
$('#upDlg').addEventListener('drop', (e) => {
  e.preventDefault();
  if (up.running) return;
  const paths = [...e.dataTransfer.files].map((f) => nr.pathFor(f)).filter(Boolean);
  if (paths.length) { up.files = [...new Set([...up.files, ...paths])]; resetPrep(); showUpDone(null); renderUpList(); }
});

function setProg(p) {
  const box = $('#upProg');
  if (!p) { box.hidden = true; return; }
  box.hidden = false;
  const pct = p.total ? Math.min(100, Math.round(p.bytes / p.total * 100)) : (p.count ? Math.round(p.done / p.count * 100) : 0);
  box.querySelector('i').style.width = pct + '%';
  box.querySelector('span').textContent = pct + '% · ' + p.done + '/' + p.count + ' · ' + fmtSize(p.bytes) + ' из ' + fmtSize(p.total) + (p.name ? ' · ' + p.name : '');
}
nr.onChatProgress((m) => { if (m && m.upId === up.upId && up.running) setProg(m); });
function showUpDone(paths) {
  const has = !!(paths && paths.length);
  $('#upDone').hidden = !has; $('#upToChat').hidden = !has; $('#upCopy').hidden = !has;
  const ul = $('#upPaths'); ul.replaceChildren();
  if (!has) return;
  for (const p of paths) {
    const li = el('li'); const nm = el('span', '', p); nm.title = p; li.append(nm);
    const c = el('button'); c.title = 'В чат'; c.append(svg('i-chat'));
    c.addEventListener('click', () => { if (toChat(up.sid, [p])) $('#upDlg').close(); });
    li.append(c); ul.append(li);
  }
  $('#upToChat').disabled = !serverTab(up.sid);
  $('#upToChat').title = serverTab(up.sid) ? 'Вставить пути в чат вкладки сервера' : 'Вкладка сервера не открыта';
}
$('#upToChat').addEventListener('click', () => { if (toChat(up.sid, up.paths)) $('#upDlg').close(); });
$('#upCopy').addEventListener('click', () => { nr.copy(up.paths.map(quotePath).join(' ')); toast('Пути скопированы'); });

// подготовка: копии без метаданных + проверка кода. Нашлось подозрительное — сначала показываем, потом «Загрузить всё равно».
function resetPrep() {
  if (up.job) nr.uploadDiscard(up.job);
  up.job = null; up.confirm = false;
  $('#upReport').replaceChildren();
  $('#upGo').textContent = 'Загрузить';
}
function renderReport(r) {
  const box = $('#upReport'); box.replaceChildren();
  const sum = el('div', 'sum', 'Файлов: ' + r.files + ' · очищено от метаданных: ' + r.cleaned + (r.problems ? ' · требуют внимания: ' + r.problems : ' · следов не найдено'));
  box.append(sum);
  for (const it of r.report) {
    const bad = it.error || it.leaks.length;
    const d = el('div', 'r' + (bad ? ' bad' : it.warn || it.skip ? ' warn' : ''));
    const fn = el('div', 'fn', shortName(it.name)); fn.title = it.name; d.append(fn);
    if (it.removed.length) d.append(el('div', 'd', 'убрано: ' + it.removed.join(', ')));
    if (it.skip) d.append(el('div', 'd', 'пропущено: ' + it.skip));
    if (it.warn) d.append(el('div', 'lk', '⚠ ' + it.warn));
    if (it.error) d.append(el('div', 'er', 'не удалось почистить — файл НЕ будет отправлен: ' + it.error));
    for (const l of it.leaks.slice(0, 8)) d.append(el('div', 'lk', 'строка ' + l.line + ': ' + l.what + ' — ' + l.frag));
    if (it.leaks.length > 8) d.append(el('div', 'lk', '…и ещё ' + (it.leaks.length - 8)));
    box.append(d);
  }
}
function upBusy(on) {
  up.running = on;
  $('#upGo').disabled = on; $('#upAdd').disabled = on; $('#upDir').disabled = on; $('#upStrip').disabled = on;
  renderUpList();
}
$('#upGo').addEventListener('click', async () => {
  if (up.running) return;
  if (!up.files.length) return setMsg('#upMsg', 'Сначала добавь файлы', 'err');
  showUpDone(null);
  const strip = $('#upStrip').checked;
  if (strip && !up.job) {
    setMsg('#upMsg', 'Чищу метаданные и проверяю…');
    $('#upGo').disabled = true;
    try {
      const r = await nr.uploadPrepare(up.files);
      up.job = r.jobId;
      renderReport(r);
      $('#upGo').disabled = false;
      if (!r.ready) return setMsg('#upMsg', 'После очистки отправлять нечего', 'err');
      if (r.problems) {
        up.confirm = true;
        $('#upGo').textContent = 'Загрузить всё равно';
        return setMsg('#upMsg', 'Посмотри находки выше. Код я не правлю — если там лишнее, убери и добавь файл заново.', 'err');
      }
    } catch (e) { $('#upGo').disabled = false; return setMsg('#upMsg', errText(e), 'err'); }
  }
  const sid = up.sid, dir = $('#upDir').value.trim();
  try { localStorage.setItem(upDirKey(sid), dir); } catch { }
  const upId = up.upId = ++upSeq;
  upBusy(true);
  setMsg('#upMsg', 'Подключаюсь через туннель…');
  setProg({ bytes: 0, total: 0, done: 0, count: up.files.length });
  const job = strip ? up.job : null;
  const r = await serverAuth(sid, (auth) => { setMsg('#upMsg', 'Загружаю…'); return nr.chatPut(sid, up.files, dir, job, auth, upId); });
  if (up.upId !== upId) return;                      // окно закрыли/переоткрыли, пока грузилось
  upBusy(false);
  setProg(null);
  if (!r) { setMsg('#upMsg', 'Отменено', 'err'); return; }
  if (!r.ok) { resetPrep(); setMsg('#upMsg', errText(r.error) || 'не вышло', 'err'); return; }
  up.job = null;                                     // копии затёр главный процесс
  $('#upGo').textContent = 'Загрузить';
  up.paths = r.paths; up.files = []; renderUpList();
  toast('Загружено на сервер: ' + r.paths.length);
  if (serverTab(sid)) { toChat(sid, r.paths); $('#upDlg').close(); return; }
  nr.copy(r.paths.map(quotePath).join(' '));
  setMsg('#upMsg', 'Готово → ' + r.dir + '. Вкладка сервера не открыта — пути скопированы в буфер.', 'ok');
  showUpDone(r.paths);
});
$('#upClose').addEventListener('click', () => $('#upDlg').close());
$('#upDlg').addEventListener('close', () => {
  up.upId = 0; up.running = false;                   // ответ загрузки, если ещё идёт, просто проигнорируется
  upBusy(false); setProg(null);
  resetPrep();                                       // неотправленные очищенные копии — затереть
  up.files = []; up.paths = [];
  if (active) active.term.focus();
});

// ─── «+ файл»: в обычной вкладке вставляет путь, во вкладке сервера — загрузка ─
async function attach() {
  if (!active) return toast('Нет активной вкладки', true);
  if (active.kind === 'server') return openUpload(active.ref, await nr.pickFiles('Файлы на сервер'));
  const files = await nr.pickFiles('Вставить файл');
  if (!files.length || !active.alive) return;
  active.term.paste(files.map((p) => (/[\s&()^;,]/.test(p) ? '"' + p + '"' : p)).join(' ') + ' ');
  active.term.focus();
}
$('#attachBtn').addEventListener('click', attach);

// ─── проверка приватности ───────────────────────────────────────
const pv = { sid: null, pty: null, term: null };
const PV_MARK = { ok: '✓', warn: '!', fail: '✗', info: '·' };
async function privacyCheck(sid) {
  const s = CFG.servers.find((x) => x.id === sid);
  if (!s) return;
  pv.sid = sid;
  $('#pvSrv').textContent = s.name;
  $('#pvRows').replaceChildren();
  $('#pvState').className = 'note';
  $('#pvState').textContent = 'Узнаю твой IP, подключаюсь к серверу тем же туннелем, смотрю, что он видит…';
  $('#pvTerm').classList.remove('on');
  $('#pvTerm').replaceChildren();
  $('#pvLog').textContent = 'Показать лог';
  $('#pvAgain').disabled = true;
  if (!$('#pvDlg').open) $('#pvDlg').showModal();
  if (pv.term) pv.term.dispose();
  const { term, fit } = makeTerm($('#pvTerm'), { scrollback: 2000 });
  pv.term = term; pv.fit = fit;
  $('#pvTerm').classList.add('on'); fit.fit(); $('#pvTerm').classList.remove('on');
  term.onData((d) => { if (pv.pty) nr.write(pv.pty, d); });
  try { pv.pty = (await nr.privacyStart(sid, term.cols, term.rows)).id; }
  catch (e) { $('#pvState').textContent = errText(e); $('#pvState').className = 'note fail'; $('#pvAgain').disabled = false; }
}
nr.onPrivacyPrompt((id) => {          // сервер спрашивает пароль / подтверждение ключа — показываем окошко
  if (id !== pv.pty) return;
  $('#pvTerm').classList.add('on'); pv.fit.fit(); pv.term.focus();
  $('#pvState').textContent = 'Сервер спрашивает пароль или подтверждение ключа — ответь в окошке ниже';
});
nr.onPrivacyResult(({ id, report }) => {
  if (id !== pv.pty) return;
  pv.pty = null;
  const ul = $('#pvRows'); ul.replaceChildren();
  for (const r of report.rows) {
    const li = el('li', r.state);
    const vl = el('span', 'vl'); maskInto(vl, String(r.value));
    li.append(el('span', 'st', PV_MARK[r.state]), el('span', 'lb', r.label), vl);
    ul.append(li);
  }
  const text = { ok: 'Всё чисто: сервер не видит тебя, туннель держит.', warn: 'Работает, но есть что улучшить — смотри «!».', fail: 'Есть утечка или проблема — смотри «✗».' };
  $('#pvState').textContent = text[report.worst];
  $('#pvState').className = 'note ' + report.worst;
  $('#pvAgain').disabled = false;
});
$('#pvLog').addEventListener('click', () => {
  const on = $('#pvTerm').classList.toggle('on');
  $('#pvLog').textContent = on ? 'Скрыть лог' : 'Показать лог';
  if (on && pv.fit) pv.fit.fit();
});
$('#pvAgain').addEventListener('click', () => privacyCheck(pv.sid));
$('#pvClose').addEventListener('click', () => $('#pvDlg').close());
$('#pvDlg').addEventListener('close', () => {
  if (pv.pty) nr.kill(pv.pty);
  pv.pty = null;
  if (pv.term) { pv.term.reset(); pv.term.dispose(); pv.term = null; }
  if (active) active.term.focus();
});

// ─── перетаскивание файлов ──────────────────────────────────────
let dragDepth = 0;
const stage = $('#stage');
stage.addEventListener('dragenter', (e) => {
  if (![...e.dataTransfer.types].includes('Files')) return;
  dragDepth++;
  $('#dropHint').textContent = active && active.kind === 'server' ? 'Вкладка сервера: файлы уйдут на сервер через туннель' : 'Путь вставится в терминал';
  $('#drop').firstElementChild.firstChild.textContent = active && active.kind === 'server' ? 'Отпусти, чтобы загрузить на сервер' : 'Отпусти, чтобы вставить путь';
  $('#drop').classList.add('on');
});
stage.addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
stage.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('#drop').classList.remove('on'); } });
stage.addEventListener('drop', (e) => {
  e.preventDefault(); dragDepth = 0; $('#drop').classList.remove('on');
  const paths = [...e.dataTransfer.files].map((f) => nr.pathFor(f)).filter(Boolean);
  if (!paths.length || !active) return;
  if (active.kind === 'server') return paths.every(isImagePath) ? imgToServerPaste(active, paths) : openUpload(active.ref, paths);
  active.term.paste(paths.map((p) => (/[\s&()^;,]/.test(p) ? '"' + p + '"' : p)).join(' ') + ' ');
  active.term.focus();
});
document.addEventListener('dragover', (e) => e.preventDefault());
document.addEventListener('drop', (e) => e.preventDefault());

// ─── голос ──────────────────────────────────────────────────────
const voice = { rec: null, chunks: [], stream: null, busy: false, ready: false, ac: null, meter: null, peak: 0, lvl: 0 };
nr.onVoiceState((s) => { voice.ready = s === 'ready'; voiceUi(); });
const micSaved = () => { try { return localStorage.getItem('nr.mic') || ''; } catch { return ''; } };
const micSave = (id) => { try { id ? localStorage.setItem('nr.mic', id) : localStorage.removeItem('nr.mic'); } catch { } };
function voiceUi(state) {
  const b = $('#micBtn'), st = $('#stVoice');
  b.classList.toggle('rec', state === 'rec'); b.classList.toggle('busy', state === 'busy');
  st.classList.toggle('on', state === 'rec');
  if (state === 'rec') { const n = Math.round(voice.lvl * 20); st.textContent = '● ' + '▮'.repeat(n) + '▭'.repeat(20 - n) + ' — стоп Ctrl+Shift+M'; }
  else st.textContent = state === 'busy' ? 'распознаю…' : state === 'load' ? 'загружаю модель голоса…' : '';
}
// открыть мик: сохранённый deviceId, при его пропаже — дефолтный
async function openMic() {
  const id = micSaved();
  const base = { echoCancellation: true, noiseSuppression: true, autoGainControl: true };
  try { return await navigator.mediaDevices.getUserMedia({ audio: id ? { ...base, deviceId: { exact: id } } : base }); }
  catch (e) { if (id && (e.name === 'OverconstrainedError' || e.name === 'NotFoundError')) { micSave(''); return navigator.mediaDevices.getUserMedia({ audio: base }); } throw e; }
}
// измеритель уровня: пишем пик RMS, чтобы отличить тишину от речи
function startMeter(stream) {
  try {
    const ac = new (window.AudioContext || window.webkitAudioContext)();
    const src = ac.createMediaStreamSource(stream), an = ac.createAnalyser();
    an.fftSize = 512; src.connect(an);
    const buf = new Float32Array(an.fftSize);
    voice.ac = ac; voice.peak = 0; voice.lvl = 0;
    voice.meter = setInterval(() => {
      an.getFloatTimeDomainData(buf);
      let s = 0; for (let i = 0; i < buf.length; i++) s += buf[i] * buf[i];
      const rms = Math.sqrt(s / buf.length);
      voice.lvl = Math.min(1, rms * 8); if (rms > voice.peak) voice.peak = rms;
      if (voice.rec) voiceUi('rec');
    }, 100);
  } catch { }
}
function stopMeter() { if (voice.meter) clearInterval(voice.meter); voice.meter = null; if (voice.ac) { try { voice.ac.close(); } catch { } voice.ac = null; } }
async function toggleVoice() {
  if (voice.busy) return;
  if (voice.rec) { voice.rec.stop(); return; }
  if (!active || !active.alive) return toast('Нет активной вкладки', true);
  try {
    if (!voice.ready) { voiceUi('load'); nr.voiceWarm(); }
    voice.stream = await openMic();
    const target = active;
    voice.chunks = [];
    voice.rec = new MediaRecorder(voice.stream, { mimeType: 'audio/webm;codecs=opus' });
    const track = voice.stream.getAudioTracks()[0];
    const t0 = Date.now();
    startMeter(voice.stream);
    voice.rec.ondataavailable = (e) => { if (e.data.size) voice.chunks.push(e.data); };
    voice.rec.onerror = (e) => toast('Запись: ' + ((e && e.error && e.error.name) || 'ошибка'), true);
    voice.rec.onstop = async () => {
      const diag = { label: (track && track.label) || 'микрофон по умолчанию', muted: !!(track && track.muted),
        enabled: track ? track.enabled : false, parts: voice.chunks.length, ms: Date.now() - t0, peak: voice.peak };
      stopMeter();
      voice.stream.getTracks().forEach((t) => t.stop());
      voice.rec = null; voice.busy = true; voiceUi('busy');
      try {
        const buf = new Uint8Array(await new Blob(voice.chunks).arrayBuffer());
        voice.chunks = [];
        // тишина: с мика не пришло звука — объясняем и предлагаем сменить устройство
        if (buf.length < 100 || diag.peak < 0.004) {
          const why = diag.muted ? 'он заглушён (muted)' : !diag.enabled ? 'дорожка выключена'
            : diag.peak < 0.004 ? 'сигнала нет — проверь, что это рабочий микрофон и не выкручен в ноль' : 'запись пустая';
          toast('Тишина с «' + diag.label + '»: ' + why + '. Правый клик по кнопке «Голос» — выбрать другой микрофон.', true);
          voice.busy = false; voiceUi(); return;
        }
        const text = await nr.transcribe(buf);
        buf.fill(0);
        if (text && target.alive) { target.term.paste(text); target.term.focus(); } else if (!text) toast('Ничего не расслышал — говори чуть ближе к микрофону', true);
      } catch (e) { toast(errText(e), true); }
      voice.busy = false; voiceUi();
    };
    voice.rec.start(250);                                     // куски каждые 250 мс, а не один в самом конце
    voiceUi('rec');
  } catch (e) { stopMeter(); voiceUi(); toast('Микрофон: ' + errText(e), true); }
}
// выбор микрофона (правый клик по кнопке «Голос»)
async function micMenu(anchor) {
  const m = $('#menu'); m.replaceChildren();
  let devs = [];
  try {
    devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    if (devs.some((d) => !d.label)) { const s = await openMic(); s.getTracks().forEach((t) => t.stop()); devs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput'); }
  } catch (e) { toast('Нет доступа к списку микрофонов: ' + errText(e), true); return; }
  const cur = micSaved();
  const row = (label, id, on) => { const b = el('button'); const sw = el('span', 'sw'); sw.style.setProperty('--c', on ? '#5CE1E6' : '#555'); b.append(sw, el('span', '', label)); if (on) b.append(el('small', '', '✓')); b.addEventListener('click', () => { hideMenu(); micSave(id); toast('Микрофон: ' + label); }); m.append(b); };
  row('По умолчанию (системный)', '', !cur);
  m.append(el('hr'));
  for (const d of devs) row(d.label || ('микрофон ' + d.deviceId.slice(0, 6)), d.deviceId, d.deviceId === cur);
  const r = anchor.getBoundingClientRect();
  m.style.left = Math.min(r.left, innerWidth - 280) + 'px'; m.style.top = Math.max(8, r.top - 8 - m.offsetHeight) + 'px';
  m.hidden = false; m.style.top = Math.max(8, r.top - 8 - m.offsetHeight) + 'px';
  const f = m.querySelector('button'); if (f) f.focus();
}

// ─── зачистка ───────────────────────────────────────────────────
async function wipe() {
  for (const t of tabs) { try { t.term.clear(); } catch { } }
  try { await nr.wipe({ clipboard: true }); toast('Зачищено: история вкладок, буфер обмена, временные файлы'); }
  catch (e) { toast(errText(e), true); }
}

// ─── режим трансляции (маска IP) ────────────────────────────────
function applyMask() {
  MASK = maskUser || maskForced;
  const b = $('#maskBtn');
  b.classList.toggle('on', MASK);
  b.classList.toggle('forced', maskForced && !maskUser);
  b.querySelector('span').textContent = maskForced ? 'идёт запись' : MASK ? 'IP скрыт' : 'Скрыть IP';
  b.title = maskForced ? 'Обнаружена запись/трансляция — IP скрыт автоматически' : 'Режим трансляции: прячет IP серверов на экране';
  renderSide(); status(); rescanMasks();
  if ($('#fsDlg').open && fx.sid) maskInto($('#fsSrv'), CFG.servers.find((s) => s.id === fx.sid).name + ' · ' + hostOf(fx.sid));
}
function toggleMask() { maskUser = !maskUser; applyMask(); nr.saveSettings({ privacy: { maskIp: maskUser } }).catch(() => {}); }
nr.onStreaming(({ on, app }) => {
  maskForced = !!on;
  applyMask();
  if (on) toast('Обнаружена запись (' + (app || 'экран') + ') — IP скрыт', false);
});
const hostOf = (id) => { const s = CFG.servers.find((x) => x.id === id); return s ? s.host + ':' + s.port : ''; };

// ─── проводник по серверу (SFTP) ────────────────────────────────
// Слева список (сортировка, фильтр, мультивыбор Ctrl/Shift, клавиатура), справа превью выбранного:
// картинки показываются сразу, текст — началом файла. «В чат» вставляет пути в вкладку сервера.
const fx = { sid: null, path: '.', home: '', items: [], view: [], sel: new Set(), anchor: null, focus: null,
  sort: 'name', dir: 1, filter: '', hidden: false, prevTok: 0, cache: new Map() };
try { fx.hidden = localStorage.getItem('nr.fsHidden') === '1'; const so = JSON.parse(localStorage.getItem('nr.fsSort') || 'null'); if (so) { fx.sort = so.sort; fx.dir = so.dir; } } catch { }
const fmtSize = (n) => (n < 1024 ? n + ' Б' : n < 1048576 ? (n / 1024).toFixed(1) + ' КБ' : n < 1073741824 ? (n / 1048576).toFixed(1) + ' МБ' : (n / 1073741824).toFixed(2) + ' ГБ');
const fmtDate = (t) => { const d = new Date(t * 1000); return isNaN(d) ? '' : d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit' }); };
const TEXT_EXT = /\.(txt|md|markdown|log|json|jsonl|ya?ml|toml|ini|cfg|conf|env|csv|tsv|xml|html?|css|scss|js|mjs|cjs|ts|tsx|jsx|py|rb|go|rs|java|kt|c|h|cpp|hpp|cs|php|sh|bash|zsh|fish|sql|lua|pl|r|swift|vue|svelte|dockerfile|gitignore|service|lock)$/i;
const fxFull = (name) => join(fx.path, name);

async function openExplorer(sid) {
  fx.sid = sid; fx.path = '.'; fx.sel = new Set(); fx.focus = null; fx.filter = ''; fx.cache.clear();
  const s = CFG.servers.find((x) => x.id === sid);
  maskInto($('#fsSrv'), s.name + ' · ' + s.host + ':' + s.port);
  $('#fsList').replaceChildren(); $('#fsCrumbs').replaceChildren(); $('#fsPath').value = ''; $('#fsFilter').value = ''; setMsg('#fsMsg', '');
  $('#fsHidden').checked = fx.hidden;
  $('#fsAuth').hidden = true; $('#fsSecret').value = '';
  renderPreview();
  if (!$('#fsDlg').open) $('#fsDlg').showModal();
  await fsConnect(sid, {});
}
async function fsConnect(sid, opts) {
  setMsg('#fsMsg', 'Подключаюсь через туннель…');
  let r;
  try { r = await nr.fsOpen(sid, opts); } catch (e) { return setMsg('#fsMsg', errText(e), 'err'); }
  if (r.ok) { $('#fsAuth').hidden = true; fx.home = r.path; renderFs(r.path, r.items); setMsg('#fsMsg', ''); $('#fsList').focus(); return; }
  if (r.needPass || r.hostKeyNew || r.hostKeyChanged) {
    $('#fsAuth').hidden = false;
    $('#fsAuthMsg').textContent = r.hostKeyChanged ? '⚠ КЛЮЧ СЕРВЕРА ИЗМЕНИЛСЯ (' + r.fingerprint + '). Доверять? Напиши yes'
      : r.hostKeyNew ? 'Новый сервер, отпечаток ключа ' + r.fingerprint + '. Доверять? Напиши yes'
        : 'Пароль ' + (r.keyPass || CFG.servers.find((s) => s.id === sid).identityFile ? 'от ключа' : 'пользователя') + ':';
    $('#fsAuth').dataset.kind = r.hostKeyChanged ? 'hostchg' : r.hostKeyNew ? 'hostnew' : (r.keyPass ? 'key' : 'pass');
    $('#fsSecret').type = r.needPass ? 'password' : 'text';
    $('#fsSecret').focus();
    setMsg('#fsMsg', '');
    return;
  }
  setMsg('#fsMsg', errText(r.error) || 'не подключилось', 'err');
}
$('#fsSecret').addEventListener('keydown', async (e) => {
  if (e.key !== 'Enter') return;
  const kind = $('#fsAuth').dataset.kind, v = $('#fsSecret').value;
  $('#fsSecret').value = '';
  const s = CFG.servers.find((x) => x.id === fx.sid);
  if (kind === 'pass' || kind === 'key') await fsConnect(fx.sid, kind === 'key' || s.identityFile ? { passphrase: v } : { password: v });
  else { if (!/^y(es)?$/i.test(v.trim())) return setMsg('#fsMsg', 'Отменено — ключ не принят', 'err'); await fsConnect(fx.sid, { acceptNewKey: true }); }
});

function renderFs(dpath, items, keepSel) {
  const prevPath = fx.path;
  fx.path = dpath; fx.items = items;
  if (!keepSel || prevPath !== dpath) { fx.sel = new Set(); fx.focus = null; fx.anchor = null; }
  else { const names = new Set(items.map((i) => i.name)); fx.sel = new Set([...fx.sel].filter((n) => names.has(n))); if (fx.focus && !names.has(fx.focus)) fx.focus = null; }
  $('#fsPath').value = dpath;
  renderCrumbs(dpath);
  renderFsList();
  renderPreview();
}
function renderCrumbs(dpath) {
  const box = $('#fsCrumbs'); box.replaceChildren();
  const parts = dpath.split('/').filter(Boolean);
  const mk = (label, target) => { const b = el('button', 'cr', label); b.title = target; b.addEventListener('click', (e) => { e.stopPropagation(); fsGo(target); }); return b; };
  box.append(mk('/', '/'));
  parts.forEach((p, i) => { if (i) box.append(el('span', 'crs', '/')); box.append(mk(p, '/' + parts.slice(0, i + 1).join('/'))); });
  requestAnimationFrame(() => { box.scrollLeft = box.scrollWidth; });
}
// клик по пустому месту «крошек» — ввести путь руками
$('#fsCrumbs').addEventListener('click', () => { $('#fsCrumbs').hidden = true; $('#fsPath').hidden = false; $('#fsPath').focus(); $('#fsPath').select(); });
const crumbsBack = () => { $('#fsPath').hidden = true; $('#fsCrumbs').hidden = false; };
$('#fsPath').addEventListener('blur', crumbsBack);
$('#fsPath').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { const v = $('#fsPath').value.trim() || '.'; crumbsBack(); fsGo(v.replace(/^~(?=\/|$)/, fx.home)); $('#fsList').focus(); }
  if (e.key === 'Escape') { e.preventDefault(); crumbsBack(); $('#fsList').focus(); }
});

function fsVisible() {
  const f = fx.filter.toLowerCase();
  const list = fx.items.filter((it) => (fx.hidden || !it.name.startsWith('.')) && (!f || it.name.toLowerCase().includes(f)));
  const k = fx.sort, d = fx.dir;
  list.sort((x, y) => {
    if (x.dir !== y.dir) return x.dir ? -1 : 1;
    if (k === 'size' && x.size !== y.size) return (x.size - y.size) * d;
    if (k === 'mtime' && x.mtime !== y.mtime) return (x.mtime - y.mtime) * d;
    return x.name.localeCompare(y.name, undefined, { numeric: true, sensitivity: 'base' }) * (k === 'name' ? d : 1);
  });
  return list;
}
function renderFsList() {
  fx.view = fsVisible();
  document.querySelectorAll('.fs-cols [data-sort]').forEach((c) => { c.classList.toggle('on', c.dataset.sort === fx.sort); c.dataset.dir = fx.dir > 0 ? '▲' : '▼'; });
  const box = $('#fsList'); box.replaceChildren();
  for (const it of fx.view) {
    const img = !it.dir && isImagePath(it.name);
    const row = el('div', 'fs-row' + (it.dir ? ' d' : '') + (fx.sel.has(it.name) ? ' sel' : '') + (fx.focus === it.name ? ' focus' : ''));
    row.dataset.name = it.name;
    row.append(svg(it.dir ? 'i-folder' : img ? 'i-img' : 'i-file'));
    const nm = el('span', 'nm', it.name + (it.link && it.target ? ' → ' + it.target : '')); nm.title = it.name;
    row.append(nm);
    row.append(el('span', 'sz', it.dir ? '' : fmtSize(it.size)));
    row.append(el('span', 'dt', fmtDate(it.mtime)));
    const ra = el('span', 'ra');
    const btn = (icon, title, fn, cls) => { const b = el('button', cls || ''); b.title = title; b.append(svg(icon)); b.addEventListener('click', (e) => { e.stopPropagation(); fn(); }); ra.append(b); };
    btn('i-chat', 'Путь в чат', () => fsToChat([it.name]));
    btn('i-dl', it.dir ? 'Скачать папку' : 'Скачать', () => (it.dir ? fsDownloadDir : fsDownload)(it));
    btn('i-edit', 'Переименовать (F2)', () => fsRename(it));
    btn('i-trash', MAC ? 'Удалить (⌘⌫)' : 'Удалить (Delete)', () => fsDelete([it]), 'del');
    row.append(ra);
    row.addEventListener('mousedown', (e) => { if (e.detail > 1) e.preventDefault(); });      // двойной клик не выделяет текст
    row.addEventListener('click', (e) => fsClickRow(it, e));
    row.addEventListener('dblclick', () => fsOpenItem(it));
    box.append(row);
  }
  if (!fx.view.length) box.append(el('div', 'fs-row empty', fx.items.length ? 'ничего не подходит под фильтр' : 'пусто'));
  fsSelInfo();
}
function fsSelInfo() {
  const n = fx.sel.size;
  $('#fsSelInfo').textContent = n > 1 ? 'выбрано: ' + n : '';
  $('#fsToChat').disabled = !n;
  $('#fsToChat').title = n ? 'Вставить ' + (n > 1 ? n + ' путей' : 'путь') + ' в чат вкладки сервера' : 'Выбери файл(ы)';
}
function fsSyncSel() {
  $('#fsList').querySelectorAll('.fs-row[data-name]').forEach((r) => { r.classList.toggle('sel', fx.sel.has(r.dataset.name)); r.classList.toggle('focus', fx.focus === r.dataset.name); });
  fsSelInfo();
}
function fsClickRow(it, e) {
  const names = fx.view.map((x) => x.name);
  if (e.shiftKey && fx.anchor && names.includes(fx.anchor)) {
    const [a, b] = [names.indexOf(fx.anchor), names.indexOf(it.name)].sort((x, y) => x - y);
    if (!e.ctrlKey && !e.metaKey) fx.sel.clear();
    names.slice(a, b + 1).forEach((n) => fx.sel.add(n));
  } else if (e.ctrlKey || e.metaKey) {
    fx.sel.has(it.name) ? fx.sel.delete(it.name) : fx.sel.add(it.name);
    fx.anchor = it.name;
  } else { fx.sel = new Set([it.name]); fx.anchor = it.name; }
  fx.focus = it.name;
  fsSyncSel();
  renderPreview();
}
function fsMoveFocus(delta, extend) {
  if (!fx.view.length) return;
  const names = fx.view.map((x) => x.name);
  let i = names.indexOf(fx.focus);
  i = i < 0 ? (delta > 0 ? 0 : names.length - 1) : Math.max(0, Math.min(names.length - 1, i + delta));
  fx.focus = names[i];
  if (extend) fx.sel.add(fx.focus); else { fx.sel = new Set([fx.focus]); fx.anchor = fx.focus; }
  fsSyncSel();
  const row = $('#fsList').querySelector('.fs-row.focus'); if (row) row.scrollIntoView({ block: 'nearest' });
  renderPreview();
}
const fsSelected = () => fx.view.filter((x) => fx.sel.has(x.name));
const fsItem = (name) => fx.items.find((x) => x.name === name);
function fsQuickLook(it) {
  if (it.dir) return;
  if (isImagePath(it.name)) return fsOpenImage(it);
  if (it.size <= 2 << 20) return fsView(it);
  toast('Файл больше 2 МБ — скачай его', true);
}
function fsOpenItem(it) {
  if (it.dir) return fsEnter(it.name);
  if (isImagePath(it.name)) return fsOpenImage(it);
  return fsView(it);
}
$('#fsList').addEventListener('keydown', (e) => {
  if (e.target !== $('#fsList')) return;
  const f = fx.focus && fsItem(fx.focus);
  if (e.key === 'ArrowDown' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); fsMoveFocus(1, e.shiftKey); }
  else if (e.key === 'ArrowUp' && !e.metaKey && !e.ctrlKey) { e.preventDefault(); fsMoveFocus(-1, e.shiftKey); }
  else if (e.key === 'PageDown') { e.preventDefault(); fsMoveFocus(10, e.shiftKey); }
  else if (e.key === 'PageUp') { e.preventDefault(); fsMoveFocus(-10, e.shiftKey); }
  else if (e.key === 'Home') { e.preventDefault(); fx.focus = null; fsMoveFocus(1, false); }
  else if (e.key === 'End') { e.preventDefault(); fx.focus = null; fsMoveFocus(-1, false); }
  else if (e.key === 'Enter' && f) { e.preventDefault(); fsOpenItem(f); }
  else if (e.key === ' ' && f) { e.preventDefault(); fsQuickLook(f); }                       // пробел — быстрый просмотр, как в Finder
  else if ((e.metaKey || e.ctrlKey) && e.key === 'ArrowUp') { e.preventDefault(); $('#fsUp').click(); }
  else if ((e.metaKey || e.ctrlKey) && e.key === 'ArrowDown' && f) { e.preventDefault(); fsOpenItem(f); }
  else if ((e.key === 'Delete' || (e.metaKey && e.key === 'Backspace')) && fx.sel.size) { e.preventDefault(); fsDelete(fsSelected()); }   // mac: ⌘⌫
  else if (e.key === 'Backspace') { e.preventDefault(); $('#fsUp').click(); }
  else if (e.key === 'F2' && f) { e.preventDefault(); fsRename(f); }
  else if ((e.ctrlKey || e.metaKey) && e.code === 'KeyA') { e.preventDefault(); fx.sel = new Set(fx.view.map((x) => x.name)); fsSyncSel(); }
  else if (e.key.length === 1 && !e.ctrlKey && !e.altKey && !e.metaKey) { $('#fsFilter').focus(); }       // начал печатать — в фильтр
});
document.querySelectorAll('.fs-cols [data-sort]').forEach((c) => c.addEventListener('click', () => {
  if (fx.sort === c.dataset.sort) fx.dir = -fx.dir; else { fx.sort = c.dataset.sort; fx.dir = c.dataset.sort === 'name' ? 1 : -1; }
  try { localStorage.setItem('nr.fsSort', JSON.stringify({ sort: fx.sort, dir: fx.dir })); } catch { }
  renderFsList();
}));
$('#fsFilter').addEventListener('input', () => { fx.filter = $('#fsFilter').value; renderFsList(); });
$('#fsFilter').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && fx.filter) { e.preventDefault(); $('#fsFilter').value = ''; fx.filter = ''; renderFsList(); $('#fsList').focus(); }
  if (e.key === 'ArrowDown' || e.key === 'Enter') { e.preventDefault(); $('#fsList').focus(); if (!fx.focus) fsMoveFocus(1, false); else if (e.key === 'Enter') { const f = fsItem(fx.focus); if (f) fsOpenItem(f); } }
});
$('#fsHidden').addEventListener('change', () => { fx.hidden = $('#fsHidden').checked; try { localStorage.setItem('nr.fsHidden', fx.hidden ? '1' : '0'); } catch { } renderFsList(); });

// ── превью справа ──
async function renderPreview() {
  const box = $('#fsPrev');
  const tok = ++fx.prevTok;
  const it = fx.focus && fsItem(fx.focus);
  box.replaceChildren();
  if (!it) {
    box.append(el('div', 'pv-hint', 'Выбери файл — тут будет превью.\n\nДвойной клик / Enter — открыть\nПробел — быстрый просмотр\n' + MOD + ' / Shift — выбрать несколько\n«В чат» — пути агенту\nПеретащи файлы сюда — загрузка в эту папку'));
    return;
  }
  const full = fxFull(it.name);
  const head = el('div', 'pv-head');
  head.append(svg(it.dir ? 'i-folder' : isImagePath(it.name) ? 'i-img' : 'i-file'), el('span', 'pv-name', it.name));
  box.append(head);
  const meta = el('div', 'pv-meta');
  const line = (k, v) => { const d = el('div'); d.append(el('span', 'k', k), el('span', 'v', v)); meta.append(d); };
  if (!it.dir) line('размер', fmtSize(it.size));
  line('изменён', fmtDate(it.mtime));
  line('права', it.perm || '');
  if (it.link && it.target) line('ссылка', '→ ' + it.target);
  const pth = el('div', 'pv-path', full); pth.title = 'Клик — скопировать путь';
  pth.addEventListener('click', () => { nr.copy(full); toast('Путь скопирован'); });
  meta.append(pth);
  box.append(meta);
  const acts = el('div', 'pv-acts');
  const act = (label, icon, fn, cls) => { const b = el('button', cls || ''); if (icon) b.append(svg(icon)); b.append(document.createTextNode(label)); b.addEventListener('click', fn); acts.append(b); };
  act(' В чат', 'i-chat', () => fsToChat([it.name]), 'primary');
  act(' Путь', 'i-copy', () => { nr.copy(full); toast('Путь скопирован'); });
  if (it.dir) act('Открыть', null, () => fsEnter(it.name));
  else act(isImagePath(it.name) ? 'Открыть' : 'Читать', null, () => fsOpenItem(it));
  act('Скачать', 'i-dl', () => (it.dir ? fsDownloadDir : fsDownload)(it));
  box.append(acts);
  if (it.dir) return;
  const body = el('div', 'pv-body'); box.append(body);
  const cached = fx.cache.get(full + '|' + it.mtime + '|' + it.size);
  const remember = (v) => { fx.cache.set(full + '|' + it.mtime + '|' + it.size, v); if (fx.cache.size > 60) fx.cache.delete(fx.cache.keys().next().value); };
  if (isImagePath(it.name)) {
    if (it.size > 25 << 20) { body.append(el('div', 'pv-note', 'картинка больше 25 МБ — скачай её')); return; }
    const im = el('img', 'pv-img'); im.alt = it.name; im.title = 'Клик — открыть крупно';
    im.addEventListener('click', () => fsOpenImage(it));
    body.append(el('div', 'pv-note', 'загружаю…'));
    try {
      const url = cached || (await nr.fsImage(fx.sid, full)).url;
      if (tok !== fx.prevTok) return;
      remember(url);
      im.src = url; body.replaceChildren(im);
      im.addEventListener('load', () => { const d = el('div', 'pv-note', im.naturalWidth + ' × ' + im.naturalHeight + ' px'); body.append(d); }, { once: true });
    } catch (e) { if (tok === fx.prevTok) body.replaceChildren(el('div', 'pv-note err', errText(e))); }
    return;
  }
  const auto = it.size <= (TEXT_EXT.test(it.name) ? 512 << 10 : 96 << 10);
  const showText = async () => {
    body.replaceChildren(el('div', 'pv-note', 'читаю…'));
    try {
      const r = cached || await nr.fsRead(fx.sid, full);
      if (tok !== fx.prevTok) return;
      remember(r);
      if (r.binary) return body.replaceChildren(el('div', 'pv-note', 'двоичный файл — превью нет, можно скачать'));
      const pre = el('pre', 'pv-text', r.text.length > 40000 ? r.text.slice(0, 40000) + '\n…' : r.text);
      pre.title = 'Двойной клик — открыть целиком';
      pre.addEventListener('dblclick', () => fsView(it));
      body.replaceChildren(pre);
    } catch (e) { if (tok === fx.prevTok) body.replaceChildren(el('div', 'pv-note err', errText(e))); }
  };
  if (!it.size) body.append(el('div', 'pv-note', 'пустой файл'));
  else if (it.size > 2 << 20) body.append(el('div', 'pv-note', 'файл больше 2 МБ — превью нет, скачай его'));
  else if (auto || cached) showText();
  else { const b = el('button', 'pv-more', 'Показать содержимое (' + fmtSize(it.size) + ')'); b.addEventListener('click', showText); body.append(b); }
}

async function fsGo(dir, keepSel) {
  setMsg('#fsMsg', 'Загружаю…');
  try { const r = await nr.fsList(fx.sid, dir); renderFs(r.path, r.items, keepSel); setMsg('#fsMsg', ''); }
  catch (e) { setMsg('#fsMsg', errText(e), 'err'); }
}
const join = (base, name) => (base.replace(/\/+$/, '') || '') + '/' + name;
function fsEnter(name) { fsGo(join(fx.path, name)); }
$('#fsUp').addEventListener('click', () => {
  const cur = fx.path.replace(/\/+$/, '');
  const parent = cur.replace(/\/[^/]*$/, '') || '/';
  const from = cur.split('/').pop();
  fsGo(parent).then(() => { if (from && fsItem(from)) { fx.focus = from; fx.sel = new Set([from]); fx.anchor = from; fsSyncSel(); renderPreview(); const r = $('#fsList').querySelector('.fs-row.focus'); if (r) r.scrollIntoView({ block: 'nearest' }); } });
});
$('#fsHome').addEventListener('click', () => fsGo(fx.home || '.'));
$('#fsRefresh').addEventListener('click', () => { fx.cache.clear(); fsGo(fx.path, true); });

function fsToChat(names) {
  const paths = (names || [...fx.sel]).map(fxFull);
  if (!paths.length) return;
  if (toChat(fx.sid, paths)) { $('#fsDlg').close(); toast(paths.length > 1 ? 'Пути вставлены в чат' : 'Путь вставлен в чат'); }
}
$('#fsToChat').addEventListener('click', () => fsToChat(fsSelected().map((x) => x.name)));
$('#fsChanges').addEventListener('click', () => openChanges({ server: fx.sid, dir: fx.path }, fx.path));

// ── полный просмотр текста: номера строк, поиск, перенос ──
let fvText = '', fvItem = null;
async function fsView(it) {
  setMsg('#fsMsg', 'Открываю…');
  try {
    const r = await nr.fsRead(fx.sid, fxFull(it.name));
    setMsg('#fsMsg', '');
    if (r.binary) return toast('Это не текстовый файл — скачай его', true);
    fvText = r.text; fvItem = it;
    $('#fvName').textContent = it.name;
    const lines = r.text.split('\n').length;
    $('#fvInfo').textContent = fmtSize(r.size) + ' · ' + lines + ' строк';
    $('#fvNums').textContent = Array.from({ length: lines }, (_, i) => i + 1).join('\n');
    $('#fvBody').textContent = r.text;
    $('#fvFind').value = '';
    try { $('#fvWrap').checked = localStorage.getItem('nr.fvWrap') === '1'; } catch { }
    $('#fsView').classList.toggle('wrap', $('#fvWrap').checked);
    $('#fvDownload').onclick = () => fsDownload(it);
    $('#fsView').showModal();
    $('#fvScroll').scrollTop = 0;
  } catch (e) { setMsg('#fsMsg', errText(e), 'err'); }
}
$('#fvWrap').addEventListener('change', () => { $('#fsView').classList.toggle('wrap', $('#fvWrap').checked); try { localStorage.setItem('nr.fvWrap', $('#fvWrap').checked ? '1' : '0'); } catch { } });
let fvPos = 0;
$('#fvFind').addEventListener('input', () => { fvPos = 0; });
$('#fvFind').addEventListener('keydown', (e) => {
  if (e.key !== 'Enter') return;
  e.preventDefault();
  const q = $('#fvFind').value; if (!q) return;
  const low = fvText.toLowerCase(), ql = q.toLowerCase();
  let i = low.indexOf(ql, fvPos);
  if (i < 0) i = low.indexOf(ql, 0);
  if (i < 0) return toast('Не найдено', true);
  fvPos = i + ql.length;
  const node = $('#fvBody').firstChild; if (!node) return;
  const rng = document.createRange(); rng.setStart(node, i); rng.setEnd(node, i + q.length);
  const sel = getSelection(); sel.removeAllRanges(); sel.addRange(rng);
  const rect = rng.getBoundingClientRect(), box = $('#fvScroll').getBoundingClientRect();
  $('#fvScroll').scrollTop += rect.top - box.top - box.height / 3;
  if ($('#fvWrap').checked === false) $('#fvScroll').scrollLeft += rect.left - box.left - 80;
  $('#fvFind').focus();
});
$('#fsView').addEventListener('keydown', (e) => { if ((e.ctrlKey || e.metaKey) && e.code === 'KeyF') { e.preventDefault(); $('#fvFind').focus(); $('#fvFind').select(); } });
$('#fvCopy').addEventListener('click', () => { nr.copy(fvText); toast('Текст скопирован'); });
$('#fvChat').addEventListener('click', () => { if (fvItem && toChat(fx.sid, [fxFull(fvItem.name)])) { $('#fsView').close(); $('#fsDlg').close(); } });
$('#fvClose').addEventListener('click', () => $('#fsView').close());
$('#fsView').addEventListener('close', () => { fvText = ''; $('#fvBody').textContent = ''; $('#fvNums').textContent = ''; });

// ── картинки папки — в просмотрщике со стрелками ──
function fsOpenImage(it) {
  const imgs = fx.view.filter((x) => !x.dir && isImagePath(x.name));
  const sid = fx.sid;
  const list = imgs.map((x) => {
    const full = fxFull(x.name);
    return { name: x.name, path: full, size: x.size,
      load: async (fresh) => { const k = full + '|' + x.mtime + '|' + x.size; if (!fresh && fx.cache.has(k)) return fx.cache.get(k); const u = (await nr.fsImage(sid, full)).url; fx.cache.set(k, u); return u; },
      chat: () => { if (toChat(sid, [full])) { $('#imgDlg').close(); $('#fsDlg').close(); } } };
  });
  openLightbox(list, Math.max(0, imgs.indexOf(it)));
}

async function fsDownload(it) {
  try { const r = await nr.fsDownload(fx.sid, fxFull(it.name), it.name); if (r.saved) toast('Скачано: ' + shortName(r.saved)); }
  catch (e) { toast(errText(e), true); }
}
async function fsDownloadDir(it) {
  setMsg('#fsMsg', 'Скачиваю папку «' + it.name + '»…');
  try {
    const r = await nr.fsDownloadDir(fx.sid, fxFull(it.name), it.name);
    if (r.canceled) return setMsg('#fsMsg', '');
    setMsg('#fsMsg', '');
    toast('Папка скачана: ' + shortName(r.saved) + ' (' + r.files + ' файлов)');
  } catch (e) { setMsg('#fsMsg', errText(e), 'err'); }
}
async function fsRename(it) {
  const nn = await askSecret('Переименовать', it.name, false, it.name);
  if (!nn || nn === it.name) return;
  if (nn.includes('/')) return toast('Имя без «/»', true);
  try { await nr.fsRename(fx.sid, fxFull(it.name), fxFull(nn)); await fsGo(fx.path); fx.focus = nn; fx.sel = new Set([nn]); fsSyncSel(); renderPreview(); }
  catch (e) { toast(errText(e), true); }
}
async function fsDelete(list) {
  if (!list.length) return;
  const one = list[0], hasDir = list.some((x) => x.dir);
  const what = list.length > 1 ? list.length + ' объектов (' + list.slice(0, 4).map((x) => x.name).join(', ') + (list.length > 4 ? '…' : '') + ')'
    : (one.dir ? 'папку' : 'файл') + ' «' + one.name + '»';
  if (!confirm('Удалить ' + what + (hasDir ? ' со всем содержимым' : '') + ' на сервере? Это необратимо.')) return;
  let n = 0;
  for (const it of list) {
    try { await nr.fsDelete(fx.sid, fxFull(it.name), it.dir, it.dir); n++; }
    catch (e) { toast(it.name + ': ' + errText(e), true); }
  }
  await fsGo(fx.path);
  if (n) toast('Удалено: ' + n);
}
$('#fsNewDir').addEventListener('click', async () => {
  const nn = await askSecret('Новая папка', 'Имя папки в ' + fx.path, false);
  if (!nn) return;
  try { await nr.fsMkdir(fx.sid, fxFull(nn)); await fsGo(fx.path); fx.focus = nn; fx.sel = new Set([nn]); fsSyncSel(); renderPreview(); }
  catch (e) { toast(errText(e), true); }
});
async function fsUploadFiles(files) {
  if (!files.length || !fx.sid) return;
  setMsg('#fsMsg', 'Загружаю ' + files.length + '…');
  try {
    let jobId = null;
    if (CFG.metadata && CFG.metadata.stripOnUpload !== false) {
      setMsg('#fsMsg', 'Чищу метаданные и проверяю…');
      const prep = await nr.uploadPrepare(files); jobId = prep.jobId;
      if (!prep.ready) { await nr.uploadDiscard(jobId); return setMsg('#fsMsg', 'После очистки отправлять нечего', 'err'); }
      if (prep.problems && !confirm('В файлах найдены возможные следы (' + prep.problems + '). Всё равно загрузить?')) { await nr.uploadDiscard(jobId); return setMsg('#fsMsg', 'Отменено', 'err'); }
      setMsg('#fsMsg', 'Загружаю ' + files.length + '…');
    }
    const r = await nr.fsUpload(fx.sid, fx.path, files, jobId);
    fx.cache.clear();
    await fsGo(fx.path);
    // залитое — выделено: сразу можно «В чат»
    const names = (r.paths || []).map((p) => p.split('/').pop()).filter((n) => fsItem(n));
    if (names.length) { fx.sel = new Set(names); fx.focus = names[0]; fx.anchor = names[0]; fsSyncSel(); renderPreview(); }
    toast('Загружено: ' + r.count + ' · «В чат» — отдать агенту'); setMsg('#fsMsg', '');
  } catch (e) { setMsg('#fsMsg', errText(e), 'err'); }
}
$('#fsUpload').addEventListener('click', async () => fsUploadFiles(await nr.pickFiles('Загрузить в ' + fx.path)));
// перетаскивание файлов прямо в проводник
{
  let depth = 0;
  const left = document.querySelector('.fs-left');
  $('#fsDlg').addEventListener('dragenter', (e) => { if (![...e.dataTransfer.types].includes('Files')) return; depth++; left.classList.add('drop'); });
  $('#fsDlg').addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; left.classList.remove('drop'); } });
  $('#fsDlg').addEventListener('dragover', (e) => { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; });
  $('#fsDlg').addEventListener('drop', (e) => {
    e.preventDefault(); depth = 0; left.classList.remove('drop');
    const paths = [...e.dataTransfer.files].map((f) => nr.pathFor(f)).filter(Boolean);
    if (paths.length) fsUploadFiles(paths);
  });
}
$('#fsClose').addEventListener('click', () => $('#fsDlg').close());
$('#fsDlg').addEventListener('close', () => { if (fx.sid) nr.fsClose(fx.sid); fx.sid = null; fx.cache.clear(); if (active) active.term.focus(); });

// ─── просмотрщик картинок (лайтбокс) ────────────────────────────
// list: [{ name, path, size?, url?, load(fresh) → dataURL, chat?() }] — общий для ленты чата и проводника
const lb = { list: [], i: 0, tok: 0, zoom: false };
function openLightbox(list, i) {
  if (!list.length) return;
  lb.list = list; lb.i = Math.max(0, Math.min(i || 0, list.length - 1)); lb.zoom = false;
  if (!$('#imgDlg').open) $('#imgDlg').showModal();
  lbShow();
}
async function lbShow(fresh) {
  const it = lb.list[lb.i]; if (!it) return;
  const tok = ++lb.tok;
  $('#lbName').textContent = it.name || shortName(it.path); $('#lbName').title = it.path;
  $('#lbIdx').textContent = lb.list.length > 1 ? (lb.i + 1) + ' / ' + lb.list.length : '';
  $('#lbPrev').hidden = $('#lbNext').hidden = lb.list.length < 2;
  $('#lbChat').hidden = !it.chat;
  $('#lbStage').classList.toggle('zoom', lb.zoom);
  $('#lbInfo').textContent = it.size ? fmtSize(it.size) : '';
  const img = $('#lbImg');
  if (it.url && !fresh) { img.src = it.url; $('#lbMsg').textContent = ''; return; }
  img.removeAttribute('src'); $('#lbMsg').textContent = 'загружаю…';
  try {
    const url = await it.load(fresh);
    if (tok !== lb.tok) return;
    it.url = url; img.src = url; $('#lbMsg').textContent = '';
  } catch (e) { if (tok === lb.tok) $('#lbMsg').textContent = errText(e); }
}
$('#lbImg').addEventListener('load', () => {
  const im = $('#lbImg'), it = lb.list[lb.i];
  $('#lbInfo').textContent = im.naturalWidth + ' × ' + im.naturalHeight + (it && it.size ? ' · ' + fmtSize(it.size) : '');
});
const lbStep = (d) => { if (lb.list.length < 2) return; lb.i = (lb.i + d + lb.list.length) % lb.list.length; lb.zoom = false; lbShow(); };
$('#lbPrev').addEventListener('click', () => lbStep(-1));
$('#lbNext').addEventListener('click', () => lbStep(1));
$('#lbStage').addEventListener('click', () => { lb.zoom = !lb.zoom; $('#lbStage').classList.toggle('zoom', lb.zoom); });
$('#imgDlg').addEventListener('keydown', (e) => {
  if (e.target.tagName === 'INPUT') return;
  if (e.key === 'ArrowLeft') { e.preventDefault(); lbStep(-1); }
  if (e.key === 'ArrowRight') { e.preventDefault(); lbStep(1); }
});
$('#lbChat').addEventListener('click', () => { const it = lb.list[lb.i]; if (it && it.chat) it.chat(); });
$('#lbCopy').addEventListener('click', () => { const it = lb.list[lb.i]; if (it) { nr.copy(it.path); toast('Путь скопирован'); } });
$('#lbReload').addEventListener('click', () => lbShow(true));
$('#lbSave').addEventListener('click', async () => {
  const it = lb.list[lb.i]; if (!it || !it.url) return;
  try { const r = await nr.saveData(it.name || it.path.split(/[\\/]/).pop(), it.url); if (r.saved) toast('Сохранено: ' + shortName(r.saved)); }
  catch (e) { toast(errText(e), true); }
});
$('#lbClose').addEventListener('click', () => $('#imgDlg').close());
$('#imgDlg').addEventListener('close', () => { lb.list = []; $('#lbImg').removeAttribute('src'); if (active && !document.querySelector('dialog[open]')) active.term.focus(); });

// ─── картинки в чате: агент упомянул файл-картинку → миниатюра в ленте над терминалом ─
// Пути ищутся в том, что реально видно в терминале (а не в сыром потоке с escape-кодами).
// Серверная вкладка: файл читается по SFTP тем же туннелем; локальная — с диска. Всё только в памяти.
const IMG_RX = /((?:[A-Za-z]:[\\/]|~[\\/]|\.{1,2}[\\/]|\/)?(?:[\w.@+%~\-Ѐ-ӿ]+[\\/])*[\w.@+%\-Ѐ-ӿ]*[\wЀ-ӿ]\.(?:png|jpe?g|gif|webp|bmp|svg|avif))(?![\wЀ-ӿ])/gi;
// пути с пробелами: в кавычках ("…/Снимок экрана 2026….png") или с экранированием (…/Screen\ Shot.png — так
// их вставляет Терминал mac). Внутри бывает и узкий неразрывный пробел из имён mac-скриншотов.
const IMG_Q_RX = /(["'`])((?:[A-Za-z]:[\\/]|~[\\/]|\.{0,2}\/)?[^"'`\n]*?\.(?:png|jpe?g|gif|webp|bmp|svg|avif))\1/gi;
const IMG_ESC_RX = /((?:~|\.{1,2})?\/?(?:(?:[\w.@+%~\-\u0400-\u04FF]|\\ )+\/)*(?:[\w.@+%\-\u0400-\u04FF]|\\ )*\\ (?:[\w.@+%\-\u0400-\u04FF]|\\ )*\.(?:png|jpe?g|gif|webp|bmp|svg|avif))(?![\w\u0400-\u04FF])/gi;
function findImgPaths(line) {
  const out = [], taken = [];
  const free = (i, n) => !taken.some(([a, b]) => i < b && i + n > a);
  let q;
  IMG_Q_RX.lastIndex = 0;
  while ((q = IMG_Q_RX.exec(line))) {
    if (!/[\s\u00a0\u202f]/.test(q[2]) || /^[a-z][\w+.-]*:\/\//i.test(q[2])) continue;   // без пробелов — найдёт общий поиск
    out.push({ path: q[2], index: q.index + 1, len: q[2].length }); taken.push([q.index, q.index + q[0].length]);
  }
  IMG_ESC_RX.lastIndex = 0;
  while ((q = IMG_ESC_RX.exec(line))) {
    if (!free(q.index, q[1].length)) continue;
    out.push({ path: q[1].replace(/\\ /g, ' '), index: q.index, len: q[1].length }); taken.push([q.index, q.index + q[1].length]);
  }
  IMG_RX.lastIndex = 0;
  let m;
  while ((m = IMG_RX.exec(line))) {
    const pre = line.slice(0, m.index);
    if (/[a-z][\w+.-]*:\/*$/i.test(pre) && !/file:\/*$/i.test(pre)) continue;     // https://…/x.png — это не файл
    if (/[\wЀ-ӿ@]$/.test(pre)) continue;                                  // кусок слова / email
    if (!free(m.index, m[1].length)) continue;                                       // уже нашли целиком (с пробелами)
    out.push({ path: m[1], index: m.index, len: m[1].length });
  }
  return out;
}
const TRAY_MAX = 40;
let trayFold = false;
try { trayFold = localStorage.getItem('nr.trayFold') === '1'; } catch { }
function tabImgState(tab) {
  if (!tab.img) tab.img = { seen: new Set(), q: [], list: [], busy: false, locked: false, scanT: 0, firstT: 0, fresh: 0 };
  return tab.img;
}
function scheduleScan(tab) {
  const st = tabImgState(tab);
  const now = Date.now();
  if (!st.firstT) st.firstT = now;
  clearTimeout(st.scanT);
  // вывод идёт потоком — сканируем, когда притихнет, но не реже раза в 2 с
  const wait = now - st.firstT > 2000 ? 0 : 500;
  st.scanT = setTimeout(() => { st.firstT = 0; scanImages(tab); }, wait);
}
function scanImages(tab) {
  if (tab.closed) return;
  let b;
  try { b = tab.term.buffer.active; } catch { return; }
  const end = b.length, start = Math.max(0, end - (tab.term.rows + 120));
  const lines = [];
  for (let y = start; y < end; y++) {
    const L = b.getLine(y); if (!L) continue;
    const t = L.translateToString(true);
    if (L.isWrapped && lines.length) lines[lines.length - 1] += t; else lines.push(t);
  }
  for (let ln of lines) {                                                       // сначала — текущая папка агента/шелла
    if (ln.length > 4000) ln = ln.slice(-4000);
    const cw = /\bcwd:\s*((?:~|\/|[A-Za-z]:\\)[^\s│|]*)/.exec(ln)            // Claude Code пишет «cwd: /путь» в шапке
      || /^[\w.-]+@[\w.-]+:((?:~|\/)[^\s#$]*)[#$]\s/.exec(ln);                       // приглашение bash: user@host:/путь$
    if (cw) tab.cwd = cw[1];
  }
  for (const ln of lines) for (const f of findImgPaths(ln.length > 4000 ? ln.slice(-4000) : ln)) addChatImage(tab, f.path);   // папку узнали — теперь картинки
  try { analyzeScreen(tab, b); } catch (e) { console.log('[agent]', e && e.message); }
  try { maskScan(tab, b); } catch (e) { console.log('[mask]', e && e.message); }
  if (tab.kind === 'server') for (const ln of lines) portsIn(tab, ln);
}
function addChatImage(tab, p) {
  const st = tabImgState(tab);
  if (st.seen.has(p)) return;
  st.seen.add(p);
  if (st.seen.size > 600) st.seen.delete(st.seen.values().next().value);
  if (sentPaths.has(p) || /(^|\/)\.netrunner-paste\//.test(p) || /[\\/]netrunner-\d+[\\/]paste-/.test(p)) return;   // наши же вставки
  st.q.push(p);
  pumpImages(tab);
}
const loadTabImage = async (tab, p, auth) => {
  if (tab.kind === 'server') return nr.chatImage(tab.ref, p, tab.cwd || '', auth || {});
  let pc = '';
  if (tab.pty && !/^([A-Za-z]:|[\\/]|~)/.test(p)) { try { pc = await nr.ptyCwd(tab.pty); } catch { } }   // относительный — от папки вкладки
  return nr.localImage(p, tab.ref, tab.cwd || '', pc);
};
async function pumpImages(tab) {
  const st = tabImgState(tab);
  if (st.busy) return;
  st.busy = true;
  while (st.q.length && !tab.closed) {
    const p = st.q.shift();
    if (st.locked) { pushTray(tab, { src: p, path: p, state: 'locked' }); continue; }
    let r = null;
    try { r = await loadTabImage(tab, p); } catch { r = null; }
    if (!r) continue;
    if (r.ok) pushTray(tab, { src: p, path: r.path, size: r.size, url: r.url, state: 'ok' });
    else if (r.needPass || r.hostKeyNew || r.hostKeyChanged) { st.locked = true; pushTray(tab, { src: p, path: p, state: 'locked' }); }
    // файла нет / не картинка — молча: путь мог быть просто текстом
  }
  st.busy = false;
}
function pushTray(tab, item) {
  const st = tabImgState(tab);
  const same = st.list.findIndex((x) => x.path === item.path || x.src === item.src);
  if (same >= 0) st.list.splice(same, 1);
  st.list.push(item);
  if (st.list.length > TRAY_MAX) st.list.shift();
  st.fresh++;
  if (tab === active) renderTray(true);
}
// разблокировать: спросить пароль/ключ и догрузить всё, что ждёт
async function unlockTray(tab) {
  const st = tabImgState(tab);
  const first = st.list.find((x) => x.state === 'locked'); if (!first) return;
  const r = await serverAuth(tab.ref, (auth) => loadTabImage(tab, first.src, auth));
  if (!r) return;
  st.locked = false;
  const pending = st.list.filter((x) => x.state === 'locked').map((x) => x.src);
  st.list = st.list.filter((x) => x.state !== 'locked');
  if (r.ok) pushTray(tab, { src: first.src, path: r.path, size: r.size, url: r.url, state: 'ok' });
  st.q.push(...pending.filter((p) => p !== first.src));
  pumpImages(tab);
  renderTray();
}
function trayItems(tab) {
  const st = tabImgState(tab);
  return st.list.filter((x) => x.state === 'ok').map((x) => ({
    name: x.path.split(/[\\/]/).pop(), path: x.path, size: x.size, url: x.url,
    load: async () => { const r = await loadTabImage(tab, x.path); if (!r.ok) throw new Error(r.error || 'не загрузилось'); x.url = r.url; x.size = r.size; return r.url; },
    chat: () => { if (tab.alive) { pastePaths(tab, [x.path]); $('#imgDlg').close(); } },
  }));
}
function openTabImage(tab, p) {
  const st = tabImgState(tab);
  const items = trayItems(tab);
  const i = items.findIndex((x) => x.path === p || st.list.find((y) => y.src === p && y.path === x.path));
  if (i >= 0) return openLightbox(items, i);
  // ещё не в ленте (кликнули по пути в тексте) — грузим сразу, с вводом пароля при необходимости
  const one = { name: p.split(/[\\/]/).pop(), path: p,
    load: async () => {
      const r = tab.kind === 'server' ? await serverAuth(tab.ref, (auth) => loadTabImage(tab, p, auth)) : await loadTabImage(tab, p);
      if (!r) throw new Error('отменено');
      if (!r.ok) throw new Error(errText(r.error) === 'нет файла' || /No such file/i.test(r.error || '') ? 'файла нет (путь относительный? агент мог работать в другой папке)' : errText(r.error));
      if (tab.kind === 'server') st.locked = false;
      one.path = r.path; one.size = r.size;
      st.seen.add(p); pushTray(tab, { src: p, path: r.path, size: r.size, url: r.url, state: 'ok' });
      return r.url;
    },
    chat: () => { if (tab.alive) { pastePaths(tab, [one.path]); $('#imgDlg').close(); } } };
  openLightbox([one], 0);
}
function renderTray(bump) {
  const tray = $('#imgTray');
  const tab = active;
  const st = tab && tab.img;
  const list = st ? st.list : [];
  const show = !!(tab && list.length);
  const was = !tray.hidden && !tray.classList.contains('fold');
  tray.hidden = !show;
  tray.classList.toggle('fold', trayFold);
  $('#stage').classList.toggle('has-tray', show && !trayFold);
  if ((show && !trayFold) !== was) setTimeout(refit, 30);
  if (!show) return;
  const ok = list.filter((x) => x.state === 'ok').length, locked = list.length - ok;
  $('#itCount').textContent = 'картинки агента · ' + ok + (locked ? ' · 🔒 ' + locked : '');
  $('#itFold').textContent = trayFold ? '+' : '–';
  if (bump) { tray.classList.remove('bump'); void tray.offsetWidth; tray.classList.add('bump'); }
  const box = $('#itList'); box.replaceChildren();
  const items = trayItems(tab);
  for (const x of [...list].reverse()) {
    const b = el('button', 'it-th' + (x.state === 'locked' ? ' locked' : ''));
    const name = x.path.split(/[\\/]/).pop();
    b.title = x.path;
    if (x.state === 'ok') {
      const im = el('img'); im.src = x.url; im.alt = name; im.loading = 'lazy'; b.append(im);
      b.addEventListener('click', () => openLightbox(items, items.findIndex((y) => y.path === x.path)));
    } else {
      b.append(svg('i-lock'), el('span', 'lk', 'нужен вход'));
      b.title = x.path + '\nКлик — ввести пароль/ключ и загрузить';
      b.addEventListener('click', () => unlockTray(tab));
    }
    b.append(el('span', 'nm', name));
    box.append(b);
  }
}
$('#itFold').addEventListener('click', () => { trayFold = !trayFold; try { localStorage.setItem('nr.trayFold', trayFold ? '1' : '0'); } catch { } renderTray(); });
$('#imgTray .it-head').addEventListener('dblclick', (e) => { if (e.target.closest('button')) return; $('#itFold').click(); });
$('#itClear').addEventListener('click', () => { if (active && active.img) { active.img.list = []; } renderTray(); if (active) active.term.focus(); });

// пути к картинкам в тексте терминала — кликабельные (как ссылки)
function imageLinks(tab) {
  return {
    provideLinks(y, cb) {
      let L;
      try { L = tab.term.buffer.active.getLine(y - 1); } catch { return cb(undefined); }
      if (!L) return cb(undefined);
      const text = L.translateToString(true);
      const found = findImgPaths(text);
      if (!found.length) return cb(undefined);
      cb(found.map((f) => ({
        text: f.path,
        range: { start: { x: f.index + 1, y }, end: { x: f.index + f.len, y } },
        decorations: { underline: true, pointerCursor: true },
        activate: (ev) => { if (ev && ev.button !== 0) return; openTabImage(tab, f.path); },
      })));
    },
  };
}

// Длинные ссылки, которые программа (Claude Code / Ink) сама рубит по ширине окна ЖЁСТКИМИ переносами:
// кусок URL упирается в правый край, продолжение — в начале следующей строки (иногда с отступом).
// WebLinksAddon склеивает только мягкие переносы, поэтому такие ссылки у него обрывались. Здесь собираем
// блок строк, ищем в нём URL и отдаём одну ссылку на все строки сразу. Однострочные — по-прежнему WebLinksAddon.
const URL_CH = /[A-Za-z0-9\-._~:/?#[\]@!$&'()*+,;=%]/;
function wrappedUrlLinks(tab) {
  const lineText = (y) => { const L = tab.term.buffer.active.getLine(y); return L ? L.translateToString(true) : null; };
  const contStart = (t) => { if (t == null) return -1; const i = t.length - t.trimStart().length; return i < t.length && URL_CH.test(t[i]) ? i : -1; };
  return {
    provideLinks(y, cb) {
      const cols = tab.term.cols, y0 = y - 1;
      const full = (t) => t != null && t.length >= cols && URL_CH.test(t[t.length - 1]);
      let top = y0, bot = y0;
      for (let k = 0; k < 40 && top > 0 && full(lineText(top - 1)) && contStart(lineText(top)) >= 0; k++) top--;
      for (let k = 0; k < 40 && full(lineText(bot)) && contStart(lineText(bot + 1)) >= 0; k++) bot++;
      if (top === bot) return cb(undefined);
      const segs = []; let joined = '';
      for (let yy = top; yy <= bot; yy++) {
        const t = lineText(yy) || '', s = yy === top ? 0 : contStart(t);
        segs.push({ y: yy, off: joined.length, x: s, len: t.length - s });
        joined += t.slice(s);
      }
      const pos = (i) => {                                   // индекс в склейке → клетка терминала (1-based)
        for (const g of segs) if (i < g.off + g.len) return { x: g.x + (i - g.off) + 1, y: g.y + 1 };
        const g = segs[segs.length - 1]; return { x: g.x + g.len, y: g.y + 1 };
      };
      const links = [], re = /https?:\/\/[^\s<>"'`]+/g; let m;
      while ((m = re.exec(joined))) {
        const url = m[0].replace(/[).,;:!?\]]+$/, '');
        const s = pos(m.index), e = pos(m.index + url.length - 1);
        if (s.y === e.y || y < s.y || y > e.y) continue;
        links.push({ text: url, range: { start: s, end: e }, decorations: { underline: true, pointerCursor: true },
          activate: (ev) => { if (ev && ev.button !== 0) return; nr.openLink(url); } });
      }
      cb(links.length ? links : undefined);
    },
  };
}

// ─── агент в вкладке: думает / спрашивает / готово ──────────────
// Читаем то, что Claude Code рисует на экране: «esc to interrupt» — работает, «Do you want…» + варианты
// «1. Yes / 2. … / 3. No» — ждёт разрешения. Отсюда точка на вкладке, панель с кнопками и уведомления.
const AGENT_TXT = { busy: 'агент работает', ask: 'агент ждёт разрешения', done: 'агент закончил', idle: 'агент ждёт задачу' };
const stripBox = (l) => l.replace(/^[\s│┃|╭╰╮╯─]+|[\s│┃|╭╰╮╯─]+$/g, '');
function screenLines(tab, b) {
  const out = [];
  const top = b.baseY, rows = tab.term.rows;
  for (let y = top; y < top + rows; y++) { const L = b.getLine(y); out.push(L ? L.translateToString(true) : ''); }
  return out;
}
function analyzeScreen(tab, b) {
  if (b !== tab.term.buffer.active) b = tab.term.buffer.active;
  const lines = screenLines(tab, b);
  const text = lines.join('\n');
  if (!tab.agent && /esc to interrupt|\? for shortcuts|bypass permissions|auto-accept edits|Welcome to Claude Code|claude code/i.test(text)) tab.agent = true;
  if (!tab.agent) return;
  // вопрос с вариантами
  let opts = [], q = '';
  const qi = lines.findIndex((l) => /Do you want to|Would you like to|Хотите ли|Allow .*\?|Approve/i.test(l));
  if (qi >= 0) {
    q = stripBox(lines[qi]);
    for (let i = qi + 1; i < Math.min(lines.length, qi + 14); i++) {
      const m = /^\s*(?:[❯>›▶]\s*)?(\d)[.)]\s+(.+)$/.exec(stripBox(lines[i]).replace(/^[❯>›▶]\s*/, (x) => x));
      if (m && +m[1] === opts.length + 1) opts.push({ key: m[1], label: m[2].replace(/\s{2,}.*$/, '').trim() });
      else if (opts.length && !stripBox(lines[i])) break;
    }
    // что именно просит: заголовок блока над вопросом («Bash command», «Edit file» …) + первая строка команды
    const ctx = [];
    for (let i = qi - 1; i >= Math.max(0, qi - 8); i--) {       // вверх до рамки блока / пустой строки
      if (/^\s*[╭┌]/.test(lines[i])) break;
      const t = stripBox(lines[i]); if (!t) { if (ctx.length) break; continue; }
      ctx.unshift(t);
    }
    tab.askCtx = ctx.slice(0, 3).join(' · ').slice(0, 160);
  }
  const busy = /esc to interrupt/i.test(text);
  const prev = tab.agentState;
  let next = opts.length >= 2 ? 'ask' : busy ? 'busy' : (prev === 'busy' || prev === 'ask' ? 'done' : (prev === 'done' ? 'done' : 'idle'));
  if (next === 'done' && prev === 'ask') next = 'idle';                     // ответили на вопрос — не «готово»
  tab.askOpts = next === 'ask' ? opts : null;
  tab.askQ = q;
  // строка с ходом работы: «(12s · ↓ 1.2k tokens · esc to interrupt)»
  const run = /\(([^()]*esc to interrupt[^()]*)\)/i.exec(text);
  tab.runInfo = run ? run[1].replace(/·?\s*esc to interrupt/i, '').replace(/\s*·\s*$/, '').trim() : '';
  const cx = /Context left until auto-compact:\s*(\d+)%/i.exec(text) || /(\d+)%\s*context left/i.exec(text);
  if (cx) tab.ctxLeft = +cx[1];
  const lim = lines.map(stripBox).find((l) => /usage limit|limit reached|limit will reset|resets? at \d|лимит/i.test(l));
  tab.limitMsg = lim ? lim.slice(0, 90) : '';
  if (busy && prev !== 'busy') tab.busySince = Date.now();
  setAgentState(tab, next, text);
}
function setAgentState(tab, next, text) {
  const prev = tab.agentState;
  if (prev === next) { if (tab === active) { renderAgentStatus(); renderAskBar(); } return; }
  tab.agentState = next;
  const focused = document.hasFocus() && tab === active;
  if (next === 'ask') {
    if (!focused) { markAttn(tab, true); nr.notify('NETRUNNER · ' + tab.name, 'Агент просит разрешение' + (tab.askCtx ? ': ' + tab.askCtx : ''), tab.tid); }
  }
  if (next === 'done') {
    const took = tab.busySince ? Date.now() - tab.busySince : 0;
    if (focused) tab.agentState = 'idle';
    else if (took > 2500) { markAttn(tab, true); nr.notify('NETRUNNER · ' + tab.name, 'Агент закончил' + (took > 60000 ? ' (' + Math.round(took / 60000) + ' мин)' : ''), tab.tid); }
  }
  renderTabs();
  if (tab === active) { renderAgentStatus(); renderAskBar(); }
}
function renderAgentStatus() {
  const box = $('#stAgent'); const t = active;
  box.replaceChildren(); box.className = '';
  if (!t || !t.agent) return;
  const st = t.agentState || 'idle';
  box.className = 'st-' + st;
  const parts = [AGENT_TXT[st]];
  if (st === 'busy' && t.runInfo) parts.push(t.runInfo.replace(/tokens?/i, 'токенов'));
  if (t.ctxLeft != null) parts.push('контекст ' + t.ctxLeft + '%');
  box.textContent = '● ' + parts.join(' · ');
  if (t.limitMsg) { const w = el('b', 'lim', ' ⚠ ' + t.limitMsg); box.append(w); }
}
function renderAskBar() {
  const bar = $('#askBar'), t = active;
  const show = !!(t && t.agentState === 'ask' && t.askOpts && t.askOpts.length && t.alive);
  bar.hidden = !show;
  if (!show) return;
  $('#abText').textContent = (t.askCtx ? t.askCtx + ' — ' : '') + (t.askQ || '');
  const box = $('#abBtns'); box.replaceChildren();
  for (const o of t.askOpts) {
    const no = /^no\b|^нет|tell claude|что-то другое/i.test(o.label);
    const b = el('button', no ? 'no' : o.key === '1' ? 'yes' : '');
    b.append(el('kbd', '', (MAC ? '⌥' : 'Alt+') + o.key), document.createTextNode(' ' + o.label));
    b.title = o.label;
    b.addEventListener('click', () => answerAsk(t, o.key));
    box.append(b);
  }
  const esc = el('button', 'no'); esc.append(el('kbd', '', 'Esc'), document.createTextNode(' отменить'));
  esc.addEventListener('click', () => { if (t.alive) nr.write(t.pty, '\x1b'); bar.hidden = true; t.term.focus(); });
  box.append(esc);
}
function answerAsk(tab, key) {
  if (!tab.alive) return;
  nr.write(tab.pty, key);
  tab.askOpts = null; tab.agentState = 'busy'; tab.busySince = Date.now();
  $('#askBar').hidden = true; markAttn(tab, false); renderTabs(); renderAgentStatus();
  tab.term.focus();
}

// ─── два терминала рядом ────────────────────────────────────────
let split = null;
function toggleSplit() {
  if (split) { split = null; activate(active); setTimeout(refit, 30); return; }
  if (!active) return;
  const other = tabs.filter((t) => t !== active).sort((a, b) => (b.lastActive || 0) - (a.lastActive || 0))[0];
  if (!other) {                              // одна вкладка — вторую открываем тем же профилем
    const cur = active;
    openTab('profile', CFG.defaultProfile).then((t) => { if (t) { split = [cur, t]; activate(t); setTimeout(refit, 30); } });
    return;
  }
  split = [active, other];
  activate(active);
  setTimeout(refit, 30);
  toast('Два терминала рядом · клик — выбрать половину · ' + (MAC ? '⌘D' : 'Ctrl+Shift+D') + ' — убрать');
}

// ─── поиск в выводе ─────────────────────────────────────────────
let findOpen = false;
const fnd = { q: '', hits: [], i: -1, tab: null };
function openFind() {
  if (!active) return;
  findOpen = true; $('#findBar').hidden = false;
  const sel = active.term.getSelection();
  if (sel && sel.length < 80 && !sel.includes('\n')) $('#findIn').value = sel;
  $('#findIn').focus(); $('#findIn').select();
  findRun();
}
function closeFind() { findOpen = false; $('#findBar').hidden = true; if (active) { active.term.clearSelection(); active.term.focus(); } }
function findReset() { fnd.tab = null; findRun(); }
function findRun() {
  const t = active; fnd.q = $('#findIn').value; fnd.hits = []; fnd.i = -1; fnd.tab = t;
  if (!t || !fnd.q) { $('#findCount').textContent = ''; return; }
  const b = t.term.buffer.active, ql = fnd.q.toLowerCase();
  for (let y = 0; y < b.length; y++) {
    const L = b.getLine(y); if (!L) continue;
    const line = L.translateToString(true).toLowerCase();
    let i = line.indexOf(ql);
    while (i >= 0) { fnd.hits.push({ y, x: i }); if (fnd.hits.length > 5000) break; i = line.indexOf(ql, i + 1); }
  }
  fnd.i = fnd.hits.length;                  // начинаем снизу — самое свежее
  findStep(-1);
}
function findStep(d) {
  const t = active;
  if (!t || !fnd.hits.length) { $('#findCount').textContent = fnd.q ? 'нет' : ''; $('#findIn').classList.toggle('miss', !!fnd.q); return; }
  $('#findIn').classList.remove('miss');
  fnd.i = (fnd.i + d + fnd.hits.length) % fnd.hits.length;
  const h = fnd.hits[fnd.i];
  t.term.select(h.x, h.y, fnd.q.length);
  t.term.scrollToLine(Math.max(0, h.y - Math.floor(t.term.rows / 2)));
  $('#findCount').textContent = (fnd.i + 1) + ' / ' + fnd.hits.length;
}
$('#findIn').addEventListener('input', findRun);
$('#findIn').addEventListener('keydown', (e) => {
  if (e.key === 'Enter') { e.preventDefault(); findStep(e.shiftKey ? 1 : -1); }
  if (e.key === 'Escape') { e.preventDefault(); closeFind(); }
});
$('#findPrev').addEventListener('click', () => findStep(-1));
$('#findNext').addEventListener('click', () => findStep(1));
$('#findClose').addEventListener('click', closeFind);

// ─── промпты ────────────────────────────────────────────────────
async function runPrompt(q) {
  const tab = active;
  if (!tab || !tab.alive) return toast('Нет активной вкладки', true);
  let text = q.text;
  if (text.includes('{sel}')) {
    const sel = tab.term.getSelection();
    if (!sel) toast('Выдели текст в терминале — {sel} пуст', true);
    text = text.split('{sel}').join(sel || '');
  }
  if (text.includes('{clip}')) { const r = await nr.pasteText(); text = text.split('{clip}').join(r.text || ''); }
  for (const m of [...text.matchAll(/\{ask:([^}]*)\}/g)]) {
    const v = await askSecret(q.label, m[1] || 'Что подставить?', false);
    if (v == null) return;
    text = text.replace(m[0], v);
  }
  if (text.includes('{file}')) {
    const files = await nr.pickFiles('Файлы для агента');
    if (!files.length) return;
    let paths = files;
    if (tab.kind === 'server') {
      toast('Заливаю на сервер…');
      const r = await serverAuth(tab.ref, (auth) => nr.chatPut(tab.ref, files, '.netrunner-paste', null, auth, 0));
      if (!r) return toast('Отменено', true);
      if (!r.ok) return toast(errText(r.error), true);
      paths = r.paths;
    }
    for (const p of paths) sentPaths.add(p);
    text = text.split('{file}').join(paths.map(quotePath).join(' '));
  }
  tab.term.paste(text);
  tab.term.focus();
}

// ─── изменения агента: git status + diff ────────────────────────
const gx = { target: null, files: [], cur: null, root: '', sid: null, tab: null };
async function openChanges(target, label) {
  let tab = active;
  if (!target) {
    if (!tab) return toast('Нет активной вкладки', true);
    target = tab.kind === 'server' ? { server: tab.ref, dir: tab.cwd || '' } : { pty: tab.pty, hint: tab.cwd || '' };   // локально — реальная папка процесса
  } else tab = target.server ? serverTab(target.server) : tab;
  gx.target = target; gx.tab = tab; gx.cur = null; gx.sid = target.server || null;
  $('#gitFiles').replaceChildren(); $('#gitDiff').textContent = ''; setMsg('#gitMsg', 'Смотрю git…');
  $('#gitWhere').textContent = label || '';
  if (!$('#gitDlg').open) $('#gitDlg').showModal();
  const r = target.server ? await serverAuth(target.server, (auth) => nr.gitStatus({ ...target, auth })) : await nr.gitStatus(target).catch((e) => ({ ok: false, error: errText(e) }));
  if (!r) return setMsg('#gitMsg', 'Отменено', 'err');
  if (!r.ok) return setMsg('#gitMsg', errText(r.error) + (target.server && !target.dir ? ' · папка агента неизвестна — открой «Изменения» из проводника в нужной папке' : ''), 'err');
  gx.root = r.root; gx.files = r.files;
  $('#gitWhere').textContent = (r.branch ? '⎇ ' + r.branch + ' · ' : '') + r.root;
  renderGitFiles();
  setMsg('#gitMsg', r.files.length ? '' : 'Чисто: изменений нет', r.files.length ? '' : 'ok');
  if (r.files.length) gitShow(r.files[0]);
}
const GIT_ST = { M: 'изменён', A: 'добавлен', D: 'удалён', R: 'переименован', '?': 'новый', U: 'конфликт' };
function renderGitFiles() {
  const box = $('#gitFiles'); box.replaceChildren();
  for (const f of gx.files) {
    const k = f.st.trim()[0] || 'M';
    const row = el('div', 'gf' + (gx.cur === f ? ' sel' : ''));
    const b = el('span', 'gst g-' + (k === '?' ? 'n' : k), k === '?' ? 'N' : k); b.title = GIT_ST[k] || f.st;
    const nm = el('span', 'gnm', f.path); nm.title = f.path;
    row.append(b, nm);
    row.addEventListener('click', () => gitShow(f));
    box.append(row);
  }
}
async function gitShow(f) {
  gx.cur = f; renderGitFiles();
  const pre = $('#gitDiff'); pre.replaceChildren(el('span', 'dim', 'загружаю…'));
  const untracked = f.st.trim() === '??';
  const target = { ...gx.target, dir: gx.root };
  let r;
  try { r = target.server ? await serverAuth(target.server, (auth) => nr.gitDiff({ ...target, auth }, f.path, untracked)) : await nr.gitDiff(target, f.path, untracked); }
  catch (e) { r = { ok: false, error: errText(e) }; }
  if (gx.cur !== f) return;
  if (!r || !r.ok) { pre.replaceChildren(el('span', 'del', errText(r && r.error) || 'не вышло')); return; }
  pre.replaceChildren();
  const lines = (r.diff || '(пусто — например, изменились только права)').split('\n');
  const frag = document.createDocumentFragment();
  for (const l of lines.slice(0, 20000)) {
    const cls = /^(\+\+\+|---|diff |index |new file|deleted file)/.test(l) ? 'meta' : l[0] === '+' ? 'add' : l[0] === '-' ? 'del' : l.startsWith('@@') ? 'hunk' : '';
    frag.append(el('span', cls, l + '\n'));
  }
  pre.append(frag);
  if (r.truncated) pre.append(el('span', 'dim', '\n…diff обрезан (больше 1 МБ)'));
  pre.scrollTop = 0;
}
const gitFull = (f) => (gx.root.replace(/[\\/]+$/, '') + '/' + f.path);
$('#gitChat').addEventListener('click', () => {
  if (!gx.cur) return;
  const p = gitFull(gx.cur);
  if (gx.sid) { if (toChat(gx.sid, [p])) $('#gitDlg').close(); }
  else if (gx.tab && gx.tab.alive) { pastePaths(gx.tab, [p]); $('#gitDlg').close(); }
});
$('#gitAsk').addEventListener('click', () => {
  const t = gx.sid ? serverTab(gx.sid) : gx.tab;
  if (!t || !t.alive) return toast('Нет вкладки с агентом', true);
  t.term.paste('Объясни свои изменения' + (gx.cur ? ' в ' + quotePath(gitFull(gx.cur)) : ' (git diff)') + ': что и зачем поменял, есть ли риски.');
  $('#gitDlg').close(); t.term.focus();
});
$('#gitRefresh').addEventListener('click', () => openChanges(gx.target, $('#gitWhere').textContent));
$('#gitClose').addEventListener('click', () => $('#gitDlg').close());
$('#gitDlg').addEventListener('close', () => { $('#gitDiff').textContent = ''; if (active && !document.querySelector('dialog[open]')) active.term.focus(); });
$('#gitFiles').addEventListener('keydown', (e) => {
  const i = gx.files.indexOf(gx.cur);
  if (e.key === 'ArrowDown' && i < gx.files.length - 1) { e.preventDefault(); gitShow(gx.files[i + 1]); }
  if (e.key === 'ArrowUp' && i > 0) { e.preventDefault(); gitShow(gx.files[i - 1]); }
});
$('#changesBtn').addEventListener('click', () => openChanges());

// ─── проброс портов ─────────────────────────────────────────────
let fwdList = [];
async function refreshPorts() {
  try { fwdList = await nr.portList(); } catch { fwdList = []; }
  const st = $('#stPorts');
  st.hidden = !fwdList.length;
  st.textContent = '⇄ ' + fwdList.map((f) => ':' + f.remote + (f.local !== f.remote ? '→' + f.local : '')).join(' ');
  st.title = 'Проброшенные порты — клик, чтобы управлять';
  if ($('#portDlg').open) renderPortList();
  renderPortHint();
}
function portsIn(tab, line) {
  const rx = /(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{2,5})\b/g;
  let m;
  while ((m = rx.exec(line))) {
    const p = +m[1];
    if (p < 80 || p === 22 || p > 65535) continue;
    if (!tab.ports) tab.ports = new Set();
    if (!tab.ports.has(p)) { tab.ports.add(p); if (tab === active) renderPortHint(); }
  }
}
function renderPortHint() {
  const box = $('#portHint'), t = active;
  const open = new Set(fwdList.filter((f) => t && f.id === t.ref).map((f) => f.remote));
  const ps = t && t.kind === 'server' && t.ports ? [...t.ports].filter((p) => !open.has(p) && !(t.portsHidden && t.portsHidden.has(p))) : [];
  box.hidden = !ps.length;
  box.replaceChildren();
  if (!ps.length) return;
  box.append(el('span', 'ph-t', 'на сервере слушает'));
  for (const p of ps.slice(-4)) {
    const b = el('button', 'ph-b'); b.append(svg('i-port'), document.createTextNode(' :' + p + ' → открыть у себя'));
    b.addEventListener('click', () => forwardPort(t.ref, p));
    box.append(b);
  }
  const x = el('button', 'ph-x', '×'); x.title = 'Скрыть';
  x.addEventListener('click', () => { t.portsHidden = new Set([...(t.portsHidden || []), ...ps]); renderPortHint(); });
  box.append(x);
}
async function forwardPort(sid, remote, local) {
  let lp = local || remote;
  if (lp < 1024) lp = 8000 + (remote % 1000);
  for (let tries = 0; tries < 8; tries++) {
    const r = await serverAuth(sid, (auth) => nr.portOpen(sid, remote, lp, auth));
    if (!r) return null;
    if (r.ok) { await refreshPorts(); nr.openLink('http://127.0.0.1:' + r.local + '/'); toast('Порт :' + remote + ' открыт у тебя на 127.0.0.1:' + r.local); return r; }
    if (!local && /занят/.test(r.error || '')) { lp++; continue; }
    toast(errText(r.error), true); setMsg('#portMsg', errText(r.error), 'err');
    return null;
  }
  return null;
}
let portSid = null;
function openPorts(sid) {
  portSid = sid || (active && active.kind === 'server' ? active.ref : (CFG.servers[0] || {}).id);
  const s = CFG.servers.find((x) => x.id === portSid);
  if (!s) return toast('Нет сервера', true);
  maskInto($('#portSrv'), s.name);
  setMsg('#portMsg', '');
  $('#portRemote').value = ''; $('#portLocal').value = '';
  const t = serverTab(portSid);
  if (t && t.ports && t.ports.size) $('#portRemote').value = [...t.ports].pop();
  renderPortList();
  if (!$('#portDlg').open) $('#portDlg').showModal();
  $('#portRemote').focus();
}
function renderPortList() {
  const ul = $('#portList'); ul.replaceChildren();
  const mine = fwdList.filter((f) => f.id === portSid);
  for (const f of mine) {
    const li = el('li');
    li.append(el('span', 'pp', ':' + f.remote + ' на сервере → 127.0.0.1:' + f.local));
    const o = el('button', '', 'открыть'); o.addEventListener('click', () => nr.openLink('http://127.0.0.1:' + f.local + '/'));
    const c = el('button', 'danger', 'закрыть'); c.addEventListener('click', async () => { await nr.portClose(f.local); refreshPorts(); });
    li.append(o, c); ul.append(li);
  }
  if (!mine.length) ul.append(el('li', 'empty', 'пробросов нет'));
}
$('#portAdd').addEventListener('click', async () => {
  const rp = parseInt($('#portRemote').value, 10), lp = parseInt($('#portLocal').value, 10);
  if (!(rp >= 1 && rp <= 65535)) return setMsg('#portMsg', 'Укажи порт на сервере', 'err');
  setMsg('#portMsg', 'Пробрасываю…');
  const r = await forwardPort(portSid, rp, lp >= 1024 ? lp : undefined);
  if (r) setMsg('#portMsg', 'Готово', 'ok');
});
$('#portRemote').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('#portAdd').click(); });
$('#portClose').addEventListener('click', () => $('#portDlg').close());
$('#stPorts').addEventListener('click', () => openPorts(fwdList[0] && fwdList[0].id));

// ─── секреты на экране: размываем токены/ключи/пароли (и IP в режиме трансляции) ─
// Поверх текста кладётся размывающая «заплатка» (декорация xterm), сам вывод не меняется.
const SECRET_RXS = [
  /\bsk-ant-[A-Za-z0-9_\-]{16,}/g, /\bsk-[A-Za-z0-9_\-]{20,}/g, /\bgh[pousr]_[A-Za-z0-9]{20,}/g, /\bgithub_pat_[A-Za-z0-9_]{20,}/g,
  /\bglpat-[A-Za-z0-9_\-]{16,}/g, /\bxox[abprs]-[A-Za-z0-9\-]{10,}/g, /\bAKIA[0-9A-Z]{16}\b/g, /\bAIza[0-9A-Za-z_\-]{30,}/g,
  /\beyJ[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}\.[A-Za-z0-9_\-]{8,}/g, /\b[0-9]{8,10}:AA[A-Za-z0-9_\-]{30,}/g,
  /(?<=\b(?:pass(?:word|wd)?|secret|token|api[_-]?key|access[_-]?key|private[_-]?key|auth|bearer|пароль)["']?\s*[:=]\s*["']?)[^\s"',;]{6,}/gi,
  /(?<=Bearer\s+)[A-Za-z0-9._\-]{12,}/g, /(?<=:\/\/[^\s:@\/]+:)[^\s@\/]{3,}(?=@)/g,
];
function secretsIn(line) {
  const out = [];
  const rxs = MASK ? [...SECRET_RXS, IP_RX] : SECRET_RXS;
  for (const rx of rxs) { rx.lastIndex = 0; let m; while ((m = rx.exec(line))) { if (!m[0]) { rx.lastIndex++; continue; } out.push({ x: m.index, len: m[0].length, t: m[0] }); } }
  return out;
}
const scrubSecrets = (text) => SECRET_RXS.reduce((t, rx) => t.replace(rx, '•••'), text);
function maskOn() { return !!(MASK || (CFG && CFG.privacy && CFG.privacy.maskSecrets)); }
function maskScan(tab, b) {
  if (!tab.masks) tab.masks = new Map();
  if (!maskOn()) { if (tab.masks.size) { for (const d of tab.masks.values()) try { d.dispose(); } catch { } tab.masks.clear(); } return; }
  if (b !== tab.term.buffer.active) b = tab.term.buffer.active;
  const top = b.baseY, rows = tab.term.rows, cols = tab.term.cols, cur = b.baseY + b.cursorY;
  // логические строки: перенесённая строка склеивается, чтобы секрет, разорванный переносом, тоже нашёлся
  const logical = [];
  for (let y = Math.max(0, top - 4); y < top + rows; y++) {
    const L = b.getLine(y); if (!L) continue;
    const t = L.translateToString(false).slice(0, cols);
    if (L.isWrapped && logical.length) { const g = logical[logical.length - 1]; g.rows.push({ y, off: g.text.length }); g.text += t; }
    else logical.push({ text: t, rows: [{ y, off: 0 }] });
  }
  const seen = new Set();
  const put = (y, x, w, t) => {
    if (y < top || y >= top + rows || w <= 0) return;
    const key = y + ':' + x + ':' + w + ':' + t;
    seen.add(key);
    if (tab.masks.has(key)) return;
    const marker = tab.term.registerMarker(y - cur);
    if (!marker) return;
    const deco = tab.term.registerDecoration({ marker, x, width: Math.min(w, cols - x), layer: 'top' });
    if (!deco) { marker.dispose(); return; }
    deco.onRender((e) => e.classList.add('nr-mask'));
    deco.onDispose(() => marker.dispose());
    deco.nrX = x; deco.nrW = w; deco.nrT = t;
    tab.masks.set(key, deco);
  };
  for (const g of logical) {
    for (const h of secretsIn(g.text.replace(/\s+$/, ''))) {
      let from = h.x; const to = h.x + h.len;
      for (let i = 0; i < g.rows.length && from < to; i++) {         // секрет может идти через несколько строк экрана
        const r = g.rows[i], end = i + 1 < g.rows.length ? g.rows[i + 1].off : Infinity;
        if (from >= end) continue;
        const a = Math.max(from, r.off), z = Math.min(to, end);
        if (z > a) put(r.y, a - r.off, z - a, h.t);
        from = z;
      }
    }
  }
  // текст на экране поменялся (перерисовка, перенос после ресайза) — снять старые заплатки в видимой области
  for (const [key, d] of tab.masks) {
    const y = d.marker.line;
    if (d.marker.isDisposed || y < 0) { tab.masks.delete(key); continue; }
    if (y >= top && y < top + rows && !seen.has(y + ':' + d.nrX + ':' + d.nrW + ':' + d.nrT)) { try { d.dispose(); } catch { } tab.masks.delete(key); }
  }
}
function rescanMasks() { for (const t of tabs) if (!t.closed) try { maskScan(t, t.term.buffer.active); } catch { } }

// ─── вкладки прошлого раза ──────────────────────────────────────
let sessT = 0, sessReady = false;
function saveSessionSoon() {
  if (!sessReady || !CFG.session || CFG.session.restore === false) return;
  clearTimeout(sessT);
  sessT = setTimeout(() => nr.saveSession(tabs.filter((t) => !t.private && !t.closed).map((t) => ({ kind: t.kind, ref: t.ref, active: t === active }))).catch(() => { }), 800);
}

// ─── палитра: всё приложение с клавиатуры ───────────────────────
function paletteItems() {
  const it = [];
  const add = (group, label, run, hint) => it.push({ group, label, run, hint: hint || '' });
  for (const t of tabs) add('вкладка', t.name + (t.agentState ? ' · ' + AGENT_TXT[t.agentState] : ''), () => activate(t));
  for (const p of CFG.profiles) add('открыть', p.name, () => openTab('profile', p.id));
  for (const s of CFG.servers) {
    add('сервер', 'ssh ' + s.name, () => openTab('server', s.id));
    add('сервер', 'Файлы: ' + s.name, () => openExplorer(s.id));
    add('сервер', 'Загрузить на: ' + s.name, () => openUpload(s.id, []));
    add('сервер', 'Порты: ' + s.name, () => openPorts(s.id));
    add('сервер', 'Проверка приватности: ' + s.name, () => privacyCheck(s.id));
  }
  for (const q of CFG.prompts || []) add('промпт', q.label, () => runPrompt(q), q.text.slice(0, 60));
  for (const q of CFG.quick) add('команда', q.label, async () => { if (active && active.alive) { nr.write(active.pty, await nr.quick(q.i)); active.term.focus(); } });
  add('действие', 'Поиск в выводе', openFind, K('search'));
  add('действие', split ? 'Убрать второй терминал' : 'Два терминала рядом', toggleSplit, K('split'));
  add('действие', 'Изменения агента (git diff)', () => openChanges(), K('changes'));
  if (active && !active.alive) add('действие', active.kind === 'server' ? 'Переподключиться' : 'Перезапустить вкладку', () => reconnect(active));
  add('действие', 'Приватная вкладка', () => openTab('profile', CFG.defaultProfile, { private: true }), K('privateTab'));
  add('действие', 'Добавить файл', attach, K('attach'));
  add('действие', 'Очистить экран', () => active && active.term.clear());
  add('действие', MASK ? 'Показать IP' : 'Скрыть IP (режим трансляции)', toggleMask);
  add('действие', 'Голос', toggleVoice, K('voice'));
  add('действие', 'Зачистка', wipe, K('wipe'));
  add('действие', 'Настройки', openCfgDialog);
  add('действие', 'Добавить сервер', () => editServer(null));
  return it;
}
const K = (k) => (CFG.keys && CFG.keys[k]) || '';
function fuzzy(q, s) {                       // все буквы запроса по порядку; выше — подряд и с начала слова
  if (!q) return 1;
  s = s.toLowerCase(); let score = 0, j = 0, last = -2;
  for (const ch of q.toLowerCase()) {
    if (ch === ' ') continue;
    const k = s.indexOf(ch, j); if (k < 0) return 0;
    score += k === last + 1 ? 3 : (k === 0 || /[\s:·/-]/.test(s[k - 1]) ? 2 : 1);
    last = k; j = k + 1;
  }
  return score;
}
const pal = { items: [], view: [], i: 0 };
function openPalette() {
  pal.items = paletteItems();
  $('#palIn').value = '';
  renderPalette();
  if (!$('#palDlg').open) $('#palDlg').showModal();
  $('#palIn').focus();
}
function renderPalette() {
  const q = $('#palIn').value.trim();
  pal.view = pal.items.map((x) => ({ x, sc: fuzzy(q, x.group + ' ' + x.label) })).filter((y) => y.sc > 0)
    .sort((a, b) => b.sc - a.sc).slice(0, 60).map((y) => y.x);
  pal.i = 0;
  const box = $('#palList'); box.replaceChildren();
  pal.view.forEach((x, i) => {
    const row = el('div', 'pal-row' + (i === 0 ? ' on' : ''));
    row.append(el('span', 'pg', x.group), el('span', 'pl', x.label), el('span', 'ph', x.hint));
    row.addEventListener('mousemove', () => { if (pal.i !== i) { pal.i = i; palSync(); } });
    row.addEventListener('click', () => palRun(i));
    box.append(row);
  });
  if (!pal.view.length) box.append(el('div', 'pal-row empty', 'ничего не нашлось'));
}
function palSync() { [...$('#palList').children].forEach((r, i) => r.classList.toggle('on', i === pal.i)); const r = $('#palList').children[pal.i]; if (r) r.scrollIntoView({ block: 'nearest' }); }
function palRun(i) { const x = pal.view[i]; $('#palDlg').close(); if (x) setTimeout(() => x.run(), 0); }
$('#palIn').addEventListener('input', renderPalette);
$('#palIn').addEventListener('keydown', (e) => {
  if (e.key === 'ArrowDown') { e.preventDefault(); pal.i = Math.min(pal.view.length - 1, pal.i + 1); palSync(); }
  if (e.key === 'ArrowUp') { e.preventDefault(); pal.i = Math.max(0, pal.i - 1); palSync(); }
  if (e.key === 'Enter') { e.preventDefault(); palRun(pal.i); }
});
$('#palDlg').addEventListener('click', (e) => { if (e.target === $('#palDlg')) $('#palDlg').close(); });
$('#palDlg').addEventListener('close', () => { if (active && !document.querySelector('dialog[open]')) active.term.focus(); });

// ─── визуальный конфиг ──────────────────────────────────────────
const SETT = { profiles: [], quick: [], keys: {} };
function openCfgDialog() {
  SETT.profiles = CFG.profiles.map((p) => ({ ...p }));
  SETT.quick = CFG.quick.map((q) => ({ ...q }));
  SETT.keys = { ...CFG.keys };
  renderProfRows(); renderQuickRows(); renderKeyRows();
  $('#setFontSize').value = CFG.font.size; $('#setFontFamily').value = CFG.font.family; $('#setLineH').value = CFG.font.lineHeight;
  $('#setBgOpacity').value = CFG.background.opacity; $('#setScrollback').value = CFG.scrollback;
  $('#setWipeExit').checked = CFG.privacy.wipeOnExit; $('#setClipExit').checked = CFG.privacy.clearClipboardOnExit;
  $('#setMaskIp').checked = CFG.privacy.maskIp; $('#setAutoMask').checked = !!CFG.privacy.autoMask;
  $('#setHideCap').checked = !!CFG.privacy.hideFromCapture; $('#setHideCapStream').checked = CFG.privacy.hideCaptureOnStream !== false;
  $('#setStrip').checked = !CFG.metadata || CFG.metadata.stripOnUpload !== false;
  $('#setMaskSecrets').checked = !!CFG.privacy.maskSecrets; $('#setRestore').checked = CFG.session.restore !== false;
  SETT.prompts = (CFG.prompts || []).map((q) => ({ ...q })); renderPromptRows();
  $('#setIdle').value = CFG.notify.idleSeconds; $('#setNotifyPriv').checked = CFG.notify.private;
  setMsg('#cfgMsg', '');
  $('#cfgDlg').showModal();
}
const KEY_LABELS = { palette: 'Все команды', search: 'Поиск в выводе', split: 'Два терминала рядом', changes: 'Изменения (git)', newTab: 'Новая вкладка', privateTab: 'Приватная вкладка', closeTab: 'Закрыть вкладку', nextTab: 'Следующая', prevTab: 'Предыдущая', sidebar: 'Панель', voice: 'Голос', wipe: 'Зачистка', upload: 'Загрузка на сервер', attach: 'Добавить файл', fontUp: 'Шрифт +', fontDown: 'Шрифт −', fontReset: 'Шрифт сброс' };
const SW_COLORS = ['#5CE1E6', '#F3E600', '#B38CFF', '#FF4655', '#2EE6A6', '#5A9CFF', '#C8303F'];
function profInput(v, ph, oninput, cls) { const i = el('input'); i.value = v || ''; i.placeholder = ph || ''; i.spellcheck = false; if (cls) i.className = cls; i.addEventListener('input', () => oninput(i.value)); return i; }
function renderProfRows() {
  const box = $('#profRows'); box.replaceChildren();
  SETT.profiles.forEach((p, idx) => {
    const row = el('div', 'prow');
    const sw = el('button', 'sw'); sw.style.setProperty('--c', p.color); sw.title = 'Цвет'; sw.addEventListener('click', () => { p.color = SW_COLORS[(SW_COLORS.indexOf(p.color) + 1) % SW_COLORS.length]; sw.style.setProperty('--c', p.color); });
    row.append(sw);
    row.append(profInput(p.name, 'Название', (v) => p.name = v));
    row.append(profInput(p.shell, 'cmd.exe', (v) => p.shell = v));
    row.append(profInput((p.args || []).join(' '), '/k claude', (v) => p.args = v.length ? splitArgs(v) : []));
    row.append(profInput(p.cwd, '~ или путь', (v) => p.cwd = v));
    const del = el('button', 'del', '×'); del.addEventListener('click', () => { SETT.profiles.splice(idx, 1); renderProfRows(); }); row.append(del);
    box.append(row);
  });
  const sel = $('#profDefault'); sel.replaceChildren();
  for (const p of SETT.profiles) { const o = el('option', '', p.name); o.value = p.id; if (p.id === (SETT.def || CFG.defaultProfile)) o.selected = true; sel.append(o); }
  sel.onchange = () => SETT.def = sel.value;
}
const splitArgs = (s) => s.match(/"[^"]*"|\S+/g).map((x) => x.replace(/^"|"$/g, ''));
$('#profAdd').addEventListener('click', () => { SETT.profiles.push({ id: 'p' + Date.now().toString(36), name: 'Проект', shell: 'cmd.exe', args: ['/k', 'claude'], cwd: '~', color: '#5CE1E6' }); renderProfRows(); });
function renderQuickRows() {
  const box = $('#quickRows'); box.replaceChildren();
  SETT.quick.forEach((q, idx) => {
    const row = el('div', 'qrow');
    row.append(profInput(q.label, 'Подпись', (v) => q.label = v));
    row.append(profInput(q.send.replace(/\r/g, '\\r').replace(/\x1b/g, '\\u001b'), 'что печатать', (v) => q.send = v.replace(/\\r/g, '\r').replace(/\\u001b/g, '\x1b').replace(/\\t/g, '\t')));
    const del = el('button', 'del', '×'); del.addEventListener('click', () => { SETT.quick.splice(idx, 1); renderQuickRows(); }); row.append(del);
    box.append(row);
  });
}
function renderPromptRows() {
  const box = $('#promptRows'); box.replaceChildren();
  SETT.prompts.forEach((q, idx) => {
    const row = el('div', 'prrow');
    row.append(profInput(q.label, 'Подпись', (v) => q.label = v));
    const ta = el('textarea'); ta.value = q.text; ta.rows = 2; ta.spellcheck = false; ta.placeholder = 'текст для агента, можно {sel} {clip} {file} {ask:вопрос}';
    ta.addEventListener('input', () => { q.text = ta.value; }); row.append(ta);
    const del = el('button', 'del', '×'); del.addEventListener('click', () => { SETT.prompts.splice(idx, 1); renderPromptRows(); }); row.append(del);
    box.append(row);
  });
}
$('#promptAdd').addEventListener('click', () => { SETT.prompts.push({ label: 'промпт', text: '' }); renderPromptRows(); });
$('#editPrompts').addEventListener('click', () => { openCfgDialog(); document.querySelector('.cfg-tab[data-pane="pPrompts"]').click(); });
$('#quickAdd').addEventListener('click', () => { SETT.quick.push({ label: 'команда', send: '' }); renderQuickRows(); });
function renderKeyRows() {
  const box = $('#keyRows'); box.replaceChildren();
  for (const k of Object.keys(KEY_LABELS)) {
    const row = el('div', 'kr');
    row.append(el('span', 'lb', KEY_LABELS[k]));
    const kb = el('div', 'kbd', SETT.keys[k] || '—'); kb.tabIndex = 0;
    kb.addEventListener('click', () => {
      kb.classList.add('rec'); kb.textContent = 'нажми…';
      const h = (e) => {
        e.preventDefault();
        if (e.key === 'Escape') { kb.textContent = SETT.keys[k] || '—'; }
        else if (!['Control', 'Shift', 'Alt', 'Meta'].includes(e.key)) {
          const parts = []; if (e.ctrlKey) parts.push('Ctrl'); if (e.shiftKey) parts.push('Shift'); if (e.altKey) parts.push('Alt');
          let key = e.code.replace(/^Key|^Digit/, ''); if (e.code === 'Equal') key = '='; if (e.code === 'Minus') key = '-'; if (e.code === 'Delete') key = 'Delete';
          parts.push(key); SETT.keys[k] = parts.join('+'); kb.textContent = SETT.keys[k];
        } else return;
        kb.classList.remove('rec'); window.removeEventListener('keydown', h, true);
      };
      window.addEventListener('keydown', h, true);
    });
    row.append(kb); box.append(row);
  }
}
document.querySelectorAll('.cfg-tab').forEach((t) => t.addEventListener('click', () => {
  document.querySelectorAll('.cfg-tab').forEach((x) => x.classList.remove('active'));
  document.querySelectorAll('.cfg-pane').forEach((x) => x.classList.remove('active'));
  t.classList.add('active'); $('#' + t.dataset.pane).classList.add('active');
}));
$('#cfgRaw').addEventListener('click', () => nr.openCfg());
$('#cfgCancel').addEventListener('click', () => $('#cfgDlg').close());
$('#cfgSave').addEventListener('click', async () => {
  try {
    setMsg('#cfgMsg', 'Сохраняю…');
    CFG = await nr.saveProfiles(SETT.profiles, SETT.def);
    CFG = await nr.saveQuick(SETT.quick);
    CFG = await nr.savePrompts(SETT.prompts);
    CFG = await nr.saveSettings({
      font: { size: +$('#setFontSize').value, family: $('#setFontFamily').value, lineHeight: +$('#setLineH').value },
      background: { opacity: +$('#setBgOpacity').value }, scrollback: +$('#setScrollback').value,
      notify: { idleSeconds: +$('#setIdle').value, private: $('#setNotifyPriv').checked },
      privacy: { wipeOnExit: $('#setWipeExit').checked, clearClipboardOnExit: $('#setClipExit').checked, maskIp: $('#setMaskIp').checked, autoMask: $('#setAutoMask').checked, hideFromCapture: $('#setHideCap').checked, hideCaptureOnStream: $('#setHideCapStream').checked, maskSecrets: $('#setMaskSecrets').checked },
      metadata: { stripOnUpload: $('#setStrip').checked }, keys: SETT.keys, session: { restore: $('#setRestore').checked },
    });
    maskUser = CFG.privacy.maskIp;
    applyMaskSettings();
    $('#cfgDlg').close(); toast('Настройки сохранены');
  } catch (e) { setMsg('#cfgMsg', errText(e), 'err'); }
});
function applyMaskSettings() {
  const bg = $('#bg'); if (CFG.background.url) bg.style.opacity = CFG.background.opacity;
  for (const t of tabs) { t.term.options.fontSize = CFG.font.size; t.term.options.lineHeight = CFG.font.lineHeight; try { t.fit.fit(); } catch { } }
  renderSide(); applyMask(); rescanMasks();
}
$('#cfgDlg').addEventListener('close', () => { if (active) active.term.focus(); });

// ─── старт ──────────────────────────────────────────────────────
(async () => {
  CFG = await nr.cfg();
  maskUser = !!(CFG.privacy && CFG.privacy.maskIp);
  maskForced = !!CFG.streaming;
  if (CFG.background.url) {
    const bg = $('#bg');
    bg.style.backgroundImage = 'url("' + CFG.background.url + '")';
    bg.style.opacity = CFG.background.opacity;
  }
  try { await document.fonts.load(CFG.font.size + 'px "' + CFG.font.family + '"'); } catch { }
  renderSide();
  applyMask();
  $('#newTab').addEventListener('click', (e) => showMenu(e.currentTarget));
  $('#sideBtn').addEventListener('click', toggleSide);
  $('#addServer').addEventListener('click', () => editServer(null));
  $('#micBtn').addEventListener('click', toggleVoice);
  $('#micBtn').addEventListener('contextmenu', (e) => { e.preventDefault(); micMenu($('#micBtn')); });
  $('#maskBtn').addEventListener('click', toggleMask);
  $('#wipeBtn').addEventListener('click', wipe);
  $('#cfgBtn').addEventListener('click', openCfgDialog);
  $('#app').classList.add('notabs');
  $('#splitBtn').addEventListener('click', toggleSplit);
  $('#palBtn').addEventListener('click', openPalette);
  refreshPorts();
  const prev = CFG.session && CFG.session.restore !== false ? (CFG.session.tabs || []).filter((t) => (t.kind === 'profile' ? CFG.profiles : CFG.servers).some((x) => x.id === t.ref)) : [];
  if (prev.length) {
    let act = null;
    for (const t of prev) { const tab = await openTab(t.kind, t.ref); if (t.active) act = tab; }
    if (act) activate(act);
  } else await openTab('profile', CFG.defaultProfile);
  sessReady = true; saveSessionSoon();
})();

// ─── Агенты: флот Claude Code на этом компьютере ─────────────────────────
// Панель (Rust) сама запускает claude для каждого агента; ответ приходит событиями nr.onAgentsEvent.
(() => {
  if (!nr || typeof nr.agentsCfg !== 'function') return;
  const sec = $('#agentsSec'), list = $('#agentsList'), panel = $('#agentsPanel');
  const nameEl = $('#apName'), roleEl = $('#apRole'), log = $('#apLog');
  const form = $('#apForm'), msg = $('#apMsg');
  if (!sec || !panel) return;

  let BOTS = [], CUR = null, FOUND = true;
  const busy = new Set();            // id агентов, которым сейчас шлём (локальный гейт)
  const live = {};                   // id → { bubble, partial } — активный стрим в открытом чате

  const addMsg = (role, text) => { const m = el('div', 'ag-m ' + role, text == null ? '' : text); log.appendChild(m); log.scrollTop = log.scrollHeight; return m; };
  const nearBottom = () => log.scrollHeight - log.scrollTop - log.clientHeight < 60;

  function render() {
    list.innerHTML = '';
    if (!BOTS.length) list.appendChild(el('div', 'ag-meta', FOUND ? 'нажми +, чтобы создать' : 'Claude Code не найден: установи его и войди командой claude'));
    const cur = BOTS.find((x) => x.id === CUR); $('#apStop').hidden = !(cur && (busy.has(cur.id) || cur.status === 'working'));
    for (const b of BOTS) {
      const it = el('div', 'ag-item' + (b.id === CUR ? ' active' : ''));
      const n = el('div', 'ag-n');
      const working = busy.has(b.id) || b.status === 'working';
      n.appendChild(el('span', 'ag-s ' + (working ? 'working' : (b.status || 'idle'))));
      n.appendChild(el('span', null, b.name));
      const meta = el('div', 'ag-meta', (b.role || '').slice(0, 40) + '  ·  $' + (Number(b.cost) || 0).toFixed(3));
      it.appendChild(n); it.appendChild(meta);
      it.onclick = () => open(b.id);
      list.appendChild(it);
    }
  }

  async function refresh() { try { BOTS = await nr.agentsList(); render(); } catch (e) {} }

  async function open(id) {
    CUR = id; const b = BOTS.find((x) => x.id === id) || {};
    nameEl.textContent = b.name || '—'; roleEl.textContent = b.role || ''; roleEl.title = b.cwd || '';
    log.innerHTML = ''; panel.hidden = false; render();
    let h = []; try { h = await nr.agentsHistory(id); } catch (e) {}
    if (CUR !== id) return;                      // пока грузилась история, открыли другого
    h.forEach((m) => addMsg(m.role, m.text));
    if (live[id]) { const L = live[id]; L.bubble = addMsg('assistant', L.partial || '…'); }   // агент ещё отвечает — продолжаем в новом пузыре
    log.scrollTop = log.scrollHeight; msg.focus();
  }

  function close() { panel.hidden = true; CUR = null; render(); }

  async function send(text) {
    if (!CUR || !text.trim()) return;
    if (busy.has(CUR)) { toast('агент сейчас занят', true); return; }
    const id = CUR;
    busy.add(id); addMsg('user', text);
    const bubble = addMsg('assistant', '…');
    live[id] = { bubble, partial: '' };          // куски ответа польются сюда
    render();
    try {
      const r = await nr.agentsChat(id, text);   // блокирует до конца; финальный ответ — авторитетный
      if (live[id]) live[id].bubble.textContent = (r && r.reply) || live[id].partial || '(пусто)';
    } catch (e) {
      if (live[id]) live[id].bubble.textContent = (live[id].partial ? live[id].partial + '\n\n' : '') + '⚠ ' + errText(e);
    } finally {
      busy.delete(id); delete live[id];
      if (nearBottom()) log.scrollTop = log.scrollHeight;
      refresh();
    }
  }

  form.addEventListener('submit', (e) => { e.preventDefault(); const t = msg.value; msg.value = ''; msg.style.height = 'auto'; send(t); });
  msg.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); } });
  msg.addEventListener('input', () => { msg.style.height = 'auto'; msg.style.height = Math.min(msg.scrollHeight, 140) + 'px'; });
  $('#apClose').onclick = close;

  $('#apDel').onclick = async () => {
    if (!CUR) return; const b = BOTS.find((x) => x.id === CUR);
    if (!confirm('Удалить агента «' + (b ? b.name : CUR) + '»?')) return;
    try { await nr.agentsDelete(CUR); toast('агент удалён'); close(); refresh(); } catch (e) { toast(e.message || String(e), true); }
  };
  $('#apStop').onclick = () => { if (CUR) nr.agentsStop(CUR).catch(() => { }); };
  $('#apBcast').onclick = async () => {
    const t = await askSecret('Задача всем', 'Её получат все агенты сразу', false); if (!t || !t.trim()) return;
    try { const n = await nr.agentsBroadcast(t); toast('отправлено агентам: ' + n); } catch (e) { toast(errText(e), true); }
  };
  const modeEl = $('#apMode');
  let mode = 'acceptEdits';
  modeEl.onchange = async () => {
    if (modeEl.value === 'bypassPermissions' && !confirm('Агенты смогут выполнять любые команды на этом компьютере без вопросов. Включить?')) { modeEl.value = mode; return; }
    try { await nr.agentsMode(modeEl.value); mode = modeEl.value; } catch (e) { modeEl.value = mode; toast(errText(e), true); }
  };
  async function createAgent() {
    const name = await askSecret('Новый агент', 'Имя, например Builder', false); if (!name || !name.trim()) return;
    const role = await askSecret('Роль', 'За что отвечает (можно оставить пустым)', false); if (role == null) return;
    const cwd = await askSecret('Папка проекта', 'Полный путь. Пусто = отдельная новая папка', false); if (cwd == null) return;
    const model = await askSecret('Модель', 'sonnet / opus / haiku. Пусто = как настроено в Claude Code', false); if (model == null) return;
    try { const b = await nr.agentsCreate(name, role, model, cwd); await refresh(); if (b && b.id) open(b.id); }
    catch (e) { toast(errText(e), true); }
  }
  $('#agentNew').onclick = createAgent;

  // живые события: куски ответа, смена статуса, список
  function onEvent(ev) {
    if (!ev || !ev.type) return;
    if (ev.type === 'bots') { refresh(); return; }
    if (ev.type === 'status') {
      const b = BOTS.find((x) => x.id === ev.bot); if (b) { b.status = ev.status; render(); } else refresh();
      return;
    }
    if (ev.type === 'chunk') {
      let L = live[ev.bot];
      if (!L) { L = live[ev.bot] = { bubble: ev.bot === CUR ? addMsg('assistant', '') : el('div'), partial: '' }; }   // задача пришла через «всем»
      L.partial += ev.text; L.bubble.textContent = L.partial;
      if (ev.bot !== CUR) return;
      if (nearBottom()) log.scrollTop = log.scrollHeight;
      return;
    }
    if (ev.type === 'done' && live[ev.bot] && !busy.has(ev.bot)) {
      live[ev.bot].bubble.textContent = ev.text || live[ev.bot].partial || '(пусто)'; delete live[ev.bot]; refresh();
      return;
    }
    if (ev.type === 'error' && live[ev.bot] && !busy.has(ev.bot)) {
      live[ev.bot].bubble.textContent = '⚠ ' + (ev.error || 'ошибка'); delete live[ev.bot];
      return;
    }
  }

  (async () => {
    let cfg; try { cfg = await nr.agentsCfg(); } catch (e) { return; }
    FOUND = !!cfg.claude; mode = cfg.mode; modeEl.value = mode;
    nr.onAgentsEvent(onEvent);
    sec.hidden = false;
    await refresh();
  })();
})();
