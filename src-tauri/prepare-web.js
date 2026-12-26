'use strict';
// Собирает страницу панели в dist-web/: renderer/ + assets/ + xterm из node_modules,
// подключает мост nr-shim.js (window.nr → Rust). CSP задаётся в tauri.conf.json.
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const OUT = path.join(ROOT, 'dist-web');
fs.rmSync(OUT, { recursive: true, force: true });
const copy = (rel) => fs.cpSync(path.join(ROOT, rel), path.join(OUT, rel), { recursive: true });
copy('renderer');
copy('assets');
// xterm кладём в xterm/ (Tauri не пускает в сборку папку с именем node_modules), пути в index.html правим ниже
for (const p of ['xterm/lib', 'xterm/css', 'addon-fit/lib', 'addon-web-links/lib'])
  fs.cpSync(path.join(ROOT, 'node_modules', '@xterm', p), path.join(OUT, 'xterm', p), { recursive: true });
fs.copyFileSync(path.join(__dirname, 'web', 'nr-shim.js'), path.join(OUT, 'renderer', 'nr-shim.js'));
// монохромная тема поверх style.css
fs.copyFileSync(path.join(__dirname, 'web', 'theme-mono.css'), path.join(OUT, 'renderer', 'theme-mono.css'));
// цвета терминала под монохром: белый текст и курсор, белое выделение
const appJs = path.join(OUT, 'renderer', 'app.js');
let js = fs.readFileSync(appJs, 'utf8');
const swaps = [
  ["foreground: '#5CE1E6', cursor: '#5CE1E6'", "foreground: '#E4E4E7', cursor: '#F2F2F2'"],
  ["selectionBackground: 'rgba(224,58,74,0.45)'", "selectionBackground: 'rgba(255,255,255,0.22)'"],
  ["selectionInactiveBackground: 'rgba(224,58,74,0.28)'", "selectionInactiveBackground: 'rgba(255,255,255,0.12)'"],
];
for (const [a, b] of swaps) { if (!js.includes(a)) throw new Error('app.js: не нашёл ' + a); js = js.split(a).join(b); }
js = js.replace(/cursorAccent: '#[0-9A-Fa-f]{6}'/, "cursorAccent: '#08080A'").replace(/black: '#[0-9A-Fa-f]{6}'/, "black: '#08080A'");
// ANSI-палитра под монохром: красный остаётся акцентом, остальное — оттенки белого/серого с лёгким холодом
const PAL = "black: '#08080A', red: '#FF4D5E', green: '#C9EBD9', yellow: '#E2E2E2', blue: '#A6ADBA', magenta: '#C9C3D6', cyan: '#E8E8EA', white: '#CFCFD4',\n  " +
  "brightBlack: '#5A5A63', brightRed: '#FF7A87', brightGreen: '#E3F7EC', brightYellow: '#F4F4F4', brightBlue: '#C4CAD4', brightMagenta: '#DEDAE8', brightCyan: '#F6F6F7', brightWhite: '#FFFFFF',";
const before = js;
js = js.replace(/black: '#[0-9A-Fa-f]{6}', red:[\s\S]*?brightWhite: '#[0-9A-Fa-f]{6}',/, PAL);
if (js === before) throw new Error('app.js: не нашёл ANSI-палитру');
fs.writeFileSync(appJs, js);
const idx = path.join(OUT, 'renderer', 'index.html');
let html = fs.readFileSync(idx, 'utf8');
html = html.split('../node_modules/@xterm/').join('../xterm/');
html = html.replace(/<meta http-equiv="Content-Security-Policy"[\s\S]*?>/, '');
if (!html.includes('<script src="app.js"></script>')) throw new Error('index.html: не нашёл <script src="app.js">');
html = html.replace('<link rel="stylesheet" href="style.css">', '<link rel="stylesheet" href="style.css">\n<link rel="stylesheet" href="theme-mono.css">');
html = html.replace('<script src="app.js"></script>', '<script src="nr-shim.js"></script>\n<script src="app.js"></script>');
fs.writeFileSync(idx, html);
console.log('dist-web готов');
