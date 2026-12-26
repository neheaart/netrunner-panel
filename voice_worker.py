# -*- coding: utf-8 -*-
# Локальное распознавание речи для NETRUNNER (faster-whisper на CPU). Ничего не отправляет в интернет.
# Протокол: stdin — строки JSON {"id":1,"file":"...webm"}, stdout — {"id":1,"text":"..."} или {"id":1,"error":"..."}.
import json
import sys

from faster_whisper import WhisperModel

model_name = sys.argv[1] if len(sys.argv) > 1 else "small"
lang = sys.argv[2] if len(sys.argv) > 2 else "auto"
model = WhisperModel(model_name, device="cpu", compute_type="int8")
print(json.dumps({"ready": True}), flush=True)

for line in sys.stdin:
    try:
        req = json.loads(line)
    except ValueError:
        continue
    try:
        segs, _ = model.transcribe(req["file"], language=None if lang == "auto" else lang,
                                   vad_filter=True, beam_size=5)
        out = {"id": req["id"], "text": " ".join(s.text.strip() for s in segs).strip()}
    except Exception as e:  # noqa: BLE001 — любую ошибку отдаём в интерфейс
        out = {"id": req.get("id"), "error": str(e)[:200]}
    print(json.dumps(out, ensure_ascii=False), flush=True)
