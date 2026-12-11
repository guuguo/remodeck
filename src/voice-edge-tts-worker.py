#!/usr/bin/env python3
import asyncio
import base64
import json
import sys
import threading

MAX_CONCURRENCY = 4


async def synthesize_bytes(text: str, voice: str, rate: str) -> bytes:
    import edge_tts

    communicate = edge_tts.Communicate(text, voice=voice, rate=rate)
    chunks = []
    async for chunk in communicate.stream():
        if chunk.get("type") == "audio":
            data = chunk.get("data")
            if data:
                chunks.append(data)
    return b"".join(chunks)


def write_line(payload: dict):
    sys.stdout.write(json.dumps(payload, ensure_ascii=False) + "\n")
    sys.stdout.flush()


async def handle_request(req: dict, sem: asyncio.Semaphore):
    req_id = str(req.get("id") or "")
    text = str(req.get("text") or "").strip()
    voice = str(req.get("voice") or "zh-CN-XiaoxiaoNeural").strip()
    rate = str(req.get("rate") or "+8%").strip()
    if not text:
        write_line({"id": req_id, "ok": False, "error": "empty text"})
        return
    try:
        async with sem:
            mp3_bytes = await asyncio.wait_for(synthesize_bytes(text, voice, rate), timeout=25.0)
        if not mp3_bytes:
            raise RuntimeError("empty audio stream")
        b64 = base64.b64encode(mp3_bytes).decode("ascii")
        write_line({
            "id": req_id,
            "ok": True,
            "audioBase64": b64,
            "mimeType": "audio/mpeg",
        })
    except Exception as exc:
        write_line({
            "id": req_id,
            "ok": False,
            "error": str(exc),
        })


async def run_worker():
    loop = asyncio.get_running_loop()
    queue: asyncio.Queue = asyncio.Queue()

    def stdin_reader():
        try:
            for raw in sys.stdin:
                line = raw.strip()
                if line:
                    loop.call_soon_threadsafe(queue.put_nowait, line)
        finally:
            loop.call_soon_threadsafe(queue.put_nowait, None)

    threading.Thread(target=stdin_reader, daemon=True).start()
    sem = asyncio.Semaphore(MAX_CONCURRENCY)
    tasks = set()

    while True:
        line = await queue.get()
        if line is None:
            break
        try:
            req = json.loads(line)
        except Exception:
            continue
        task = asyncio.create_task(handle_request(req, sem))
        tasks.add(task)
        task.add_done_callback(tasks.discard)

    if tasks:
        await asyncio.gather(*tasks, return_exceptions=True)


def main():
    if hasattr(sys.stdin, "reconfigure"):
        sys.stdin.reconfigure(encoding="utf-8", errors="replace")
    if hasattr(sys.stdout, "reconfigure"):
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    try:
        import edge_tts  # noqa: F401
    except Exception as exc:
        write_line({"ready": False, "error": f"edge_tts import failed: {exc}"})
        return

    write_line({"ready": True})
    asyncio.run(run_worker())


if __name__ == "__main__":
    main()
