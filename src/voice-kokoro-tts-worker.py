#!/opt/homebrew/bin/python3.12
import base64
import contextlib
import io
import json
import os
import sys
import wave
from pathlib import Path

os.environ.setdefault("HF_HUB_OFFLINE", "1")
os.environ.setdefault("TRANSFORMERS_OFFLINE", "1")
os.environ.setdefault("TOKENIZERS_PARALLELISM", "false")

import re

_CN_DIGITS = "零一二三四五六七八九"


def _int_to_cn(num_str: str) -> str:
    s = num_str.lstrip("0")
    if not s:
        return "零"
    if len(s) > 8:
        return "".join(_CN_DIGITS[int(ch)] for ch in num_str)
    n = int(s)
    if n < 10:
        return _CN_DIGITS[n]
    if n < 100:
        tens, ones = divmod(n, 10)
        return ("十" if tens == 1 else _CN_DIGITS[tens] + "十") + (_CN_DIGITS[ones] if ones else "")
    if n < 1000:
        hundreds, rem = divmod(n, 100)
        if rem == 0:
            return _CN_DIGITS[hundreds] + "百"
        if rem < 10:
            return _CN_DIGITS[hundreds] + "百零" + _CN_DIGITS[rem]
        tens, ones = divmod(rem, 10)
        return _CN_DIGITS[hundreds] + "百" + _CN_DIGITS[tens] + "十" + (_CN_DIGITS[ones] if ones else "")
    if n < 10000:
        thousands, rem = divmod(n, 1000)
        if rem == 0:
            return _CN_DIGITS[thousands] + "千"
        if rem < 100:
            return _CN_DIGITS[thousands] + "千零" + _int_to_cn(str(rem))
        return _CN_DIGITS[thousands] + "千" + _int_to_cn(str(rem))
    wan, rem = divmod(n, 10000)
    if rem == 0:
        return _int_to_cn(str(wan)) + "万"
    if rem < 1000:
        return _int_to_cn(str(wan)) + "万零" + _int_to_cn(str(rem))
    return _int_to_cn(str(wan)) + "万" + _int_to_cn(str(rem))


def _num_to_cn(num_str: str) -> str:
    clean = num_str.replace(",", "")
    if "." in clean:
        left, right = clean.split(".", 1)
        left_cn = _int_to_cn(left) if left else "零"
        right_cn = "".join(_CN_DIGITS[int(c)] for c in right if c.isdigit())
        return f"{left_cn}点{right_cn}" if right_cn else left_cn
    return _int_to_cn(clean)


def normalize_chinese_speech_text(raw: str) -> str:
    s = str(raw or "").strip()
    if not s:
        return ""
    # Version strings like v0.2.11 -> 零点二点一一版本
    s = re.sub(
        r"\bv?(\d+)\.(\d+)\.(\d+)\b",
        lambda m: "点".join("".join(_CN_DIGITS[int(c)] for c in g) for g in m.groups()),
        s,
        flags=re.IGNORECASE,
    )
    # Years like 2026年 -> 二零二六年
    s = re.sub(r"\b(19\d{2}|20\d{2})(?=年)", lambda m: "".join(_CN_DIGITS[int(c)] for c in m.group(1)), s)
    # Percentages like 51.4% -> 百分之五十一点四
    s = re.sub(r"(\d[\d,]*(?:\.\d+)?)\s*%", lambda m: "百分之" + _num_to_cn(m.group(1)), s)
    # Plain numbers / thousand-separated numbers / decimals
    s = re.sub(r"\d[\d,]*(?:\.\d+)?", lambda m: _num_to_cn(m.group(0)), s)
    # Friendly brand & acronym spacing so Chinese G2P doesn't swallow tokens
    replacements = [
        (r"\bRemoDeck\b", "RemoDeck"),
        (r"\bMCP\b", "M C P"),
        (r"\bSVG\b", "S V G"),
        (r"\bTTS\b", "T T S"),
        (r"\bASR\b", "语音识别"),
        (r"\bAPI\b", "A P I"),
        (r"\bCLI\b", "C L I"),
    ]
    for pat, rep in replacements:
        s = re.sub(pat, rep, s, flags=re.IGNORECASE)
    return s


DEFAULT_KOKORO_REPO_ID = "mlx-community/Kokoro-82M-bf16"


def resolve_local_kokoro_target():
    explicit = os.environ.get("VOICE_KOKORO_MODEL_DIR", "").strip()
    if explicit and Path(explicit).is_dir():
        return explicit, explicit
    hub_dir = Path.home() / ".cache" / "huggingface" / "hub" / "models--mlx-community--Kokoro-82M-bf16" / "snapshots"
    if not hub_dir.is_dir():
        return "", ""
    for snap in sorted(hub_dir.iterdir(), reverse=True):
        if snap.is_dir() and (snap / "kokoro-v1_0.safetensors").exists():
            # mlx_audio infers model_type='kokoro' from repo id when config.json omits model_type
            return DEFAULT_KOKORO_REPO_ID, str(snap)
    return "", ""


def float_audio_to_wav_bytes(samples, sample_rate=24000) -> bytes:
    import numpy as np

    arr = np.asarray(samples, dtype=np.float32).reshape(-1)
    if arr.size == 0:
        return b""
    arr = np.clip(arr, -1.0, 1.0)
    pcm16 = (arr * 32767.0).astype("<i2")
    buf = io.BytesIO()
    with wave.open(buf, "wb") as wf:
        wf.setnchannels(1)
        wf.setsampwidth(2)
        wf.setframerate(int(sample_rate))
        wf.writeframes(pcm16.tobytes())
    return buf.getvalue()


def main():
    load_target, model_dir = resolve_local_kokoro_target()
    if not load_target:
        sys.stdout.write(json.dumps({"ready": False, "error": "no local Kokoro-82M snapshot found"}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return

    try:
        import numpy as np
        from mlx_audio.tts.utils import load_model

        with contextlib.redirect_stdout(sys.stderr):
            try:
                model = load_model(load_target)
            except Exception:
                if load_target != DEFAULT_KOKORO_REPO_ID:
                    model = load_model(DEFAULT_KOKORO_REPO_ID)
                else:
                    raise
            # Warm jieba dictionary + Metal graph once so Turn 1 synthesizes in ~110ms.
            for _ in model.generate(text="就绪", voice="zf_xiaoxiao", speed=1.05, lang_code="z"):
                break
    except Exception as exc:
        sys.stdout.write(json.dumps({"ready": False, "error": f"Kokoro init failed: {exc}"}, ensure_ascii=False) + "\n")
        sys.stdout.flush()
        return

    sys.stdout.write(json.dumps({"ready": True, "modelDir": model_dir}, ensure_ascii=False) + "\n")
    sys.stdout.flush()

    for raw in sys.stdin:
        line = raw.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
        except Exception:
            continue
        if req.get("type") == "ping":
            continue
        req_id = str(req.get("id") or "")
        text = str(req.get("text") or "").strip()
        voice = str(req.get("voice") or "zf_xiaoxiao").strip()
        speed = float(req.get("speed") or 1.06)
        if not text:
            sys.stdout.write(json.dumps({"id": req_id, "ok": False, "error": "empty text"}, ensure_ascii=False) + "\n")
            sys.stdout.flush()
            continue
        try:
            chunks = []
            sample_rate = 24000
            with contextlib.redirect_stdout(sys.stderr):
                spoken_norm = normalize_chinese_speech_text(text) or text
                for res in model.generate(text=spoken_norm, voice=voice, speed=speed, lang_code="z"):
                    if getattr(res, "audio", None) is not None:
                        chunks.append(np.asarray(res.audio, dtype=np.float32).reshape(-1))
                    if getattr(res, "sample_rate", None):
                        sample_rate = int(res.sample_rate)
            if not chunks:
                raise RuntimeError("empty Kokoro audio")
            merged = np.concatenate(chunks)
            wav_bytes = float_audio_to_wav_bytes(merged, sample_rate=sample_rate)
            if not wav_bytes:
                raise RuntimeError("empty WAV bytes")
            b64 = base64.b64encode(wav_bytes).decode("ascii")
            sys.stdout.write(json.dumps({
                "id": req_id,
                "ok": True,
                "audioBase64": b64,
                "mimeType": "audio/wav",
            }, ensure_ascii=False) + "\n")
            sys.stdout.flush()
        except Exception as exc:
            sys.stdout.write(json.dumps({
                "id": req_id,
                "ok": False,
                "error": str(exc),
            }, ensure_ascii=False) + "\n")
            sys.stdout.flush()


if __name__ == "__main__":
    main()
