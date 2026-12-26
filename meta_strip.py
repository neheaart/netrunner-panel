# -*- coding: utf-8 -*-
"""Очистка метаданных перед загрузкой на сервер (NETRUNNER).

stdin:  JSON [{"src": "...", "dst": "..."}, ...]
stdout: JSON [{"src": "...", "kind": "jpeg", "removed": ["EXIF", "XMP"], "error": null}, ...]

Где можно — без пережатия: из JPEG/PNG/WebP вырезаются блоки метаданных, пиксели не трогаются.
Неизвестные форматы просто копируются (в них нет стандартных метаданных).
"""
import io
import json
import os
import re
import shutil
import struct
import subprocess
import sys
import zipfile

FFMPEG = shutil.which("ffmpeg")
ZIP_TIME = (1980, 1, 1, 0, 0, 0)          # время правки внутри архивов тоже метаданные — обнуляем


# ─── JPEG: вырезать APP1 (EXIF/XMP), APP3..APP13 (IPTC и пр.), APP15, COM ───────────
def strip_jpeg(data):
    if data[:2] != b"\xff\xd8":
        raise ValueError("не JPEG")
    out = io.BytesIO()
    out.write(b"\xff\xd8")
    i, removed = 2, set()
    names = {0xE1: "EXIF/XMP", 0xED: "IPTC", 0xFE: "комментарий"}
    while i < len(data):
        if data[i] != 0xFF:
            raise ValueError("битый JPEG")
        marker = data[i + 1]
        if marker == 0xDA:                                   # дальше сами пиксели — копируем как есть
            out.write(data[i:])
            break
        if marker in (0xD8, 0x01) or 0xD0 <= marker <= 0xD7:
            out.write(data[i:i + 2]); i += 2; continue
        seglen = struct.unpack(">H", data[i + 2:i + 4])[0]
        seg = data[i:i + 2 + seglen]
        drop = marker == 0xE1 or 0xE3 <= marker <= 0xED or marker == 0xEF or marker == 0xFE
        if drop:
            removed.add(names.get(marker, "APP%d" % (marker - 0xE0)))
        else:
            out.write(seg)
        i += 2 + seglen
    return out.getvalue(), sorted(removed)


def jpeg_orientation(data):
    try:
        from PIL import Image
        return Image.open(io.BytesIO(data)).getexif().get(0x0112, 1)
    except Exception:
        return 1


def clean_jpeg(src, dst):
    data = open(src, "rb").read()
    orient = jpeg_orientation(data)
    if orient not in (1, None):
        # поворот хранится в EXIF: без него фото ляжет боком — поворачиваем пиксели и пересохраняем
        from PIL import Image, ImageOps
        im = ImageOps.exif_transpose(Image.open(io.BytesIO(data)))
        kw = {"quality": 95, "subsampling": "keep"} if im.mode in ("RGB", "L", "CMYK") else {"quality": 95}
        icc = im.info.get("icc_profile")
        if icc:
            kw["icc_profile"] = icc
        try:
            im.save(dst, "JPEG", **kw)
        except ValueError:
            kw.pop("subsampling", None); im.save(dst, "JPEG", **kw)
        return ["EXIF (поворот применён к картинке)", "XMP", "GPS"]
    clean, removed = strip_jpeg(data)
    open(dst, "wb").write(clean)
    return removed


# ─── PNG: выкинуть текстовые чанки, EXIF и время ────────────────────────────────────
def clean_png(src, dst):
    data = open(src, "rb").read()
    if data[:8] != b"\x89PNG\r\n\x1a\n":
        raise ValueError("не PNG")
    out, i, removed = [data[:8]], 8, set()
    drop = {b"tEXt": "текст", b"zTXt": "текст", b"iTXt": "текст/XMP", b"eXIf": "EXIF", b"tIME": "время"}
    while i < len(data):
        ln = struct.unpack(">I", data[i:i + 4])[0]
        typ = data[i + 4:i + 8]
        chunk = data[i:i + 12 + ln]
        if typ in drop:
            removed.add(drop[typ])
        else:
            out.append(chunk)
        i += 12 + ln
        if typ == b"IEND":
            break
    open(dst, "wb").write(b"".join(out))
    return sorted(removed)


# ─── WebP: выкинуть чанки EXIF/XMP и снять их флаги ─────────────────────────────────
def clean_webp(src, dst):
    data = open(src, "rb").read()
    if data[:4] != b"RIFF" or data[8:12] != b"WEBP":
        raise ValueError("не WebP")
    chunks, i, removed = [], 12, []
    while i + 8 <= len(data):
        typ = data[i:i + 4]
        ln = struct.unpack("<I", data[i + 4:i + 8])[0]
        body = data[i + 8:i + 8 + ln]
        pad = ln & 1
        if typ in (b"EXIF", b"XMP "):
            removed.append(typ.decode().strip())
        else:
            if typ == b"VP8X":
                body = bytes([body[0] & ~0x0C]) + body[1:]   # флаги EXIF (0x08) и XMP (0x04)
            chunks.append(typ + struct.pack("<I", ln) + body + (b"\0" if pad else b""))
        i += 8 + ln + pad
    payload = b"WEBP" + b"".join(chunks)
    open(dst, "wb").write(b"RIFF" + struct.pack("<I", len(payload)) + payload)
    return removed


# ─── прочие картинки: пересохранение без метаданных ─────────────────────────────────
def clean_pillow(src, dst, fmt):
    from PIL import Image, ImageOps
    im = Image.open(src)
    if fmt == "GIF":
        frames = []
        try:
            while True:
                frames.append(im.copy()); im.seek(im.tell() + 1)
        except EOFError:
            pass
        frames[0].save(dst, "GIF", save_all=len(frames) > 1, append_images=frames[1:], loop=im.info.get("loop", 0),
                       duration=im.info.get("duration", 100))
        return ["комментарии"]
    im = ImageOps.exif_transpose(im)
    im.save(dst, fmt)
    return ["EXIF/теги"]


# ─── Office (docx/xlsx/pptx) и ODF: свойства документа, авторы правок/комментариев ──
CORE = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<cp:coreProperties '
        'xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" '
        'xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" '
        'xmlns:dcmitype="http://purl.org/dc/dcmitype/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"/>')
APP = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties '
       'xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties" '
       'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"/>')
CUSTOM = ('<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n<Properties '
          'xmlns="http://schemas.openxmlformats.org/officeDocument/2006/custom-properties" '
          'xmlns:vt="http://schemas.openxmlformats.org/officeDocument/2006/docPropsVTypes"/>')
ODF_META = ('<?xml version="1.0" encoding="UTF-8"?>\n<office:document-meta '
            'xmlns:office="urn:oasis:names:tc:opendocument:xmlns:office:1.0" office:version="1.2"><office:meta/></office:document-meta>')

AUTHOR_RE = [
    (re.compile(rb'(w:author|w15:userId|w15:providerId|w:initials|dc:creator|meta:initial-creator)="[^"]*"'), rb'\1=""'),
    (re.compile(rb'<author>[^<]*</author>'), b"<author></author>"),                       # xlsx комментарии
    (re.compile(rb'(<p:cmAuthor\b[^>]*?\bname=")[^"]*(")'), rb"\1\2"),                    # pptx
    (re.compile(rb'(<p:cmAuthor\b[^>]*?\binitials=")[^"]*(")'), rb"\1\2"),
    (re.compile(rb'<dc:creator>[^<]*</dc:creator>'), b"<dc:creator></dc:creator>"),       # ODF комментарии
    (re.compile(rb'<dc:date>[^<]*</dc:date>'), b"<dc:date></dc:date>"),
    (re.compile(rb'\sw:rsid\w*="[^"]*"'), b""),                                           # «отпечатки» сеансов правки Word
]


def clean_zipdoc(src, dst, odf):
    removed = set()
    with zipfile.ZipFile(src) as zin, zipfile.ZipFile(dst, "w") as zout:
        for info in zin.infolist():
            data = zin.read(info.filename)
            name = info.filename
            if not odf and name == "docProps/core.xml":
                data = CORE.encode(); removed.add("автор/даты/название")
            elif not odf and name == "docProps/app.xml":
                data = APP.encode(); removed.add("компания/программа/время правки")
            elif not odf and name == "docProps/custom.xml":
                data = CUSTOM.encode(); removed.add("свои свойства")
            elif odf and name == "meta.xml":
                data = ODF_META.encode(); removed.add("автор/даты/программа")
            elif name == "word/people.xml":
                data = re.sub(rb"<w15:person\b.*?</w15:person>", b"", data, flags=re.S); removed.add("список рецензентов")
            elif name.endswith(".xml") or name.endswith(".rels"):
                before = data
                for rx, rep in AUTHOR_RE:
                    data = rx.sub(rep, data)
                if data != before:
                    removed.add("авторы правок/комментариев")
            zi = zipfile.ZipInfo(name, date_time=ZIP_TIME)
            zi.compress_type = info.compress_type
            zi.external_attr = info.external_attr
            zout.writestr(zi, data)
    return sorted(removed)


# ─── PDF ────────────────────────────────────────────────────────────────────────────
def clean_pdf(src, dst):
    import pikepdf
    removed = []
    with pikepdf.open(src) as pdf:
        if "/Info" in pdf.trailer:
            del pdf.trailer["/Info"]; removed.append("автор/программа/даты")
        if "/Metadata" in pdf.Root:
            del pdf.Root["/Metadata"]; removed.append("XMP")
        for page in pdf.pages:
            if "/Metadata" in page.obj:
                del page.obj["/Metadata"]
        pdf.save(dst, deterministic_id=True)
    return removed


# ─── видео/аудио ────────────────────────────────────────────────────────────────────
def clean_media(src, dst):
    if not FFMPEG:
        raise RuntimeError("нет ffmpeg")
    r = subprocess.run([FFMPEG, "-v", "error", "-y", "-i", src, "-map", "0", "-map_metadata", "-1", "-map_chapters", "-1",
                        "-c", "copy", "-fflags", "+bitexact", "-flags:v", "+bitexact", "-flags:a", "+bitexact", dst],
                       capture_output=True, text=True, creationflags=0x08000000)
    if r.returncode != 0:
        raise RuntimeError(r.stderr.strip()[:150] or "ffmpeg не справился")
    return ["теги/дата съёмки/GPS/устройство"]


EXT = {
    ".jpg": "jpeg", ".jpeg": "jpeg", ".jfif": "jpeg", ".png": "png", ".webp": "webp",
    ".tif": "tiff", ".tiff": "tiff", ".gif": "gif",
    ".docx": "ooxml", ".docm": "ooxml", ".xlsx": "ooxml", ".xlsm": "ooxml", ".pptx": "ooxml", ".pptm": "ooxml",
    ".odt": "odf", ".ods": "odf", ".odp": "odf",
    ".pdf": "pdf",
    ".mp4": "media", ".mov": "media", ".m4v": "media", ".mkv": "media", ".webm": "media", ".avi": "media",
    ".mp3": "media", ".m4a": "media", ".flac": "media", ".ogg": "media", ".opus": "media", ".wav": "media",
}
UNSUPPORTED = {".heic": "HEIC не чистится — сконвертируй в JPEG", ".heif": "HEIF не чистится — сконвертируй в JPEG",
               ".doc": "старый .doc не чистится — сохрани как .docx", ".xls": "старый .xls не чистится — сохрани как .xlsx",
               ".ppt": "старый .ppt не чистится — сохрани как .pptx"}


# ─── код и текст: метаданных нет, но следы бывают ВНУТРИ — ищем и показываем, файл не правим ─
JUNK = {"thumbs.db", "desktop.ini", ".ds_store", "ehthumbs.db"}            # мусор Windows/macOS — не отправляем
JUNK_EXT = {".pyc", ".pyo"}                                               # байткод Python хранит полные пути к исходникам
TEXT_EXT = {".py", ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx", ".html", ".htm", ".css", ".scss", ".json", ".md", ".txt",
            ".yml", ".yaml", ".toml", ".ini", ".cfg", ".conf", ".env", ".sh", ".bat", ".cmd", ".ps1", ".map", ".xml",
            ".php", ".go", ".rs", ".java", ".kt", ".rb", ".sql", ".vue", ".svelte", ".lock", ".gitconfig", ""}
USER = os.environ.get("USERNAME", "") or os.environ.get("USER", "")
LEAKS = [
    ("приватный ключ", re.compile(r"-----BEGIN [A-Z ]*PRIVATE KEY-----")),
    ("токен Telegram-бота", re.compile(r"\b\d{8,10}:AA[0-9A-Za-z_-]{30,}")),
    ("ключ API (sk-/ghp_/xox/AKIA/AIza)", re.compile(r"\b(sk-[A-Za-z0-9_-]{20,}|sk-ant-[A-Za-z0-9_-]{20,}|gh[pousr]_[A-Za-z0-9]{30,}|xox[abpr]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{35})")),
    ("путь с именем пользователя", re.compile(r"(?i)([a-z]:[\\/]+users[\\/]+[^\\/\s\"']+|/[a-z]/users/[^/\s\"']+|/home/[^/\s\"']+)")),
    ("email", re.compile(r"\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b")),
    ("пароль в открытом виде", re.compile(r"(?i)\b(pass(word)?|passwd|secret|api_?key|token)\s*[:=]\s*['\"][^'\"\s]{6,}['\"]")),
]
if USER and len(USER) >= 3:
    LEAKS.append(("имя пользователя «%s»" % USER, re.compile(r"(?i)(?<![A-Za-z0-9])" + re.escape(USER) + r"(?![A-Za-z0-9])")))
SAFE_EMAIL = re.compile(r"(?i)(noreply|no-reply|example\.(com|org)|users\.noreply\.github\.com|@anthropic\.com$)")


def scan_text(path):
    """Найти в тексте то, что выдаёт владельца: пути, имя, email, токены, ключи. До 30 находок."""
    try:
        if os.path.getsize(path) > 3 << 20:
            return []
        text = open(path, "rb").read().decode("utf-8", errors="ignore")
    except OSError:
        return []
    found = []
    for n, line in enumerate(text.splitlines(), 1):
        for what, rx in LEAKS:
            for m in rx.finditer(line):
                frag = m.group(0)
                if what == "email" and SAFE_EMAIL.search(frag):
                    continue
                secret = what.startswith(("приват", "токен", "ключ", "пароль"))
                shown = frag[:6] + "…" if secret else frag            # секрет в отчёт целиком не выводим
                found.append({"line": n, "what": what, "frag": shown[:80]})
                if len(found) >= 30:
                    return found
    return found


def clean(src, dst):
    ext = os.path.splitext(src)[1].lower()
    base = os.path.basename(src).lower()
    if base in JUNK or ext in JUNK_EXT:
        return {"src": src, "kind": "junk", "removed": [], "skip": "служебный файл с путями/миниатюрами — не отправляю"}
    kind = EXT.get(ext)
    os.makedirs(os.path.dirname(dst), exist_ok=True)
    if ext in TEXT_EXT or base in (".env", ".npmrc", ".pypirc", ".netrc", ".git-credentials"):
        shutil.copyfile(src, dst)
        r = {"src": src, "kind": "text", "removed": [], "leaks": scan_text(src)}
        if base == ".env" or base.startswith(".env.") or base in (".npmrc", ".pypirc", ".netrc", ".git-credentials"):
            r["warn"] = "файл с секретами (%s)" % base
        return r
    if ext in UNSUPPORTED:
        shutil.copyfile(src, dst)
        return {"src": src, "kind": ext[1:], "removed": [], "warn": UNSUPPORTED[ext]}
    if not kind:
        shutil.copyfile(src, dst)
        return {"src": src, "kind": "copy", "removed": []}
    try:
        if kind == "jpeg":
            removed = clean_jpeg(src, dst)
        elif kind == "png":
            removed = clean_png(src, dst)
        elif kind == "webp":
            removed = clean_webp(src, dst)
        elif kind == "tiff":
            removed = clean_pillow(src, dst, "TIFF")
        elif kind == "gif":
            removed = clean_pillow(src, dst, "GIF")
        elif kind in ("ooxml", "odf"):
            removed = clean_zipdoc(src, dst, kind == "odf")
        elif kind == "pdf":
            removed = clean_pdf(src, dst)
        else:
            removed = clean_media(src, dst)
        return {"src": src, "kind": kind, "removed": removed}
    except Exception as e:  # noqa: BLE001
        # не смогли почистить — НЕ отправляем оригинал молча: dst удаляется, решает пользователь
        try:
            os.remove(dst)
        except OSError:
            pass
        return {"src": src, "kind": kind, "removed": [], "error": str(e)[:200]}


if __name__ == "__main__":
    sys.stdout.reconfigure(encoding="utf-8")
    jobs = json.loads(sys.stdin.buffer.read().decode("utf-8"))
    print(json.dumps([clean(j["src"], j["dst"]) for j in jobs], ensure_ascii=False))
