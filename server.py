"""AI Streszczenia – serwer WWW (FastAPI). Uruchom: python server.py"""
from __future__ import annotations

import json
import os
import queue
import threading
from pathlib import Path

from dotenv import load_dotenv
from fastapi import FastAPI, File, Form, Header, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from google.genai import errors

import summarizer as S

BASE = Path(__file__).parent
load_dotenv(BASE / ".env")

MAX_FILE_MB = 25
MAX_FILES = 10

app = FastAPI(title="AI Streszczenia")
app.mount("/static", StaticFiles(directory=BASE / "static"), name="static")


def _server_key() -> str:
    return (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()


def _resolve_key(header_key: str | None) -> str:
    key = (header_key or "").strip().strip('"\'„”“') or _server_key()
    if not key:
        raise S.UserError("Brak klucza API. Wpisz go w ustawieniach (ikona ⚙) albo dodaj GEMINI_API_KEY do pliku .env.")
    if not key.isascii():
        raise S.UserError("Klucz API zawiera niedozwolone znaki (np. polskie litery, cudzysłowy). "
                          "Skopiuj go ponownie z https://aistudio.google.com/apikey.")
    return key


def _friendly(e: Exception) -> str:
    if isinstance(e, S.UserError):
        return str(e)
    if isinstance(e, errors.ClientError):
        msg = str(e)
        if "API key" in msg or e.code in (401, 403):
            return "Nieprawidłowy klucz API Gemini."
        if e.code == 429:
            return "Przekroczono limit zapytań do Gemini. Odczekaj chwilę i spróbuj ponownie."
        if e.code == 404:
            return f"Model {S.MODEL} jest niedostępny dla tego klucza."
        return f"Błąd API: {msg}"
    if isinstance(e, errors.ServerError):
        return "Serwery Gemini są chwilowo przeciążone. Spróbuj ponownie za moment."
    if isinstance(e, errors.APIError):
        return f"Błąd API: {e}"
    return f"Nieoczekiwany błąd: {type(e).__name__}: {e}"


def _sse(event: str, data) -> str:
    return f"event: {event}\ndata: {json.dumps(data, ensure_ascii=False)}\n\n"


def _run_in_thread(work) -> StreamingResponse:
    """Uruchamia `work(emit)` w wątku i strumieniuje zdarzenia jako Server-Sent Events."""
    q: queue.Queue = queue.Queue()
    end = object()

    def emit(event: str, data) -> None:
        q.put(_sse(event, data))

    def runner():
        try:
            work(emit)
            emit("done", {})
        except Exception as e:  # noqa: BLE001 – każdy błąd ma trafić do UI
            emit("error", {"message": _friendly(e)})
        finally:
            q.put(end)

    threading.Thread(target=runner, daemon=True).start()

    def stream():
        while (item := q.get()) is not end:
            yield item

    return StreamingResponse(stream(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/")
def index():
    return FileResponse(BASE / "static" / "index.html")


@app.get("/api/config")
def config():
    return {
        "model": S.MODEL,
        "hasServerKey": bool(_server_key()),
        "lengths": {k: v[0] for k, v in S.LENGTHS.items()},
        "styles": {k: v[0] for k, v in S.STYLES.items()},
        "languages": S.LANGUAGES,
        "extensions": sorted(S.SUPPORTED_EXT),
        "maxFileMb": MAX_FILE_MB,
        "maxFiles": MAX_FILES,
    }


@app.post("/api/summarize")
async def summarize(
    text: str = Form(""),
    url: str = Form(""),
    length: str = Form("medium"),
    style: str = Form("bullets"),
    language: str = Form("polski"),
    extras: str = Form(""),
    focus: str = Form(""),
    files: list[UploadFile] = File(default_factory=list),
    x_api_key: str | None = Header(default=None),
):
    try:
        key = _resolve_key(x_api_key)
        if length not in S.LENGTHS or style not in S.STYLES or language not in S.LANGUAGES:
            raise S.UserError("Nieprawidłowe ustawienia streszczenia.")
        if len(files) > MAX_FILES:
            raise S.UserError(f"Możesz wgrać maksymalnie {MAX_FILES} plików naraz.")
        uploads = []
        for f in files:
            data = await f.read()
            if len(data) > MAX_FILE_MB * 1024 * 1024:
                raise S.UserError(f"Plik {f.filename} jest większy niż {MAX_FILE_MB} MB.")
            if data:
                uploads.append((f.filename or "plik", data))
        if not (text.strip() or url.strip() or uploads):
            raise S.UserError("Wklej tekst, podaj link albo dodaj plik.")
    except S.UserError as e:
        return JSONResponse({"error": str(e)}, status_code=400)

    extras_list = [e for e in extras.split(",") if e]

    def work(emit):
        client = S.get_client(key)
        sources: list[S.Source] = []
        if text.strip():
            sources.append(S.Source("Wklejony tekst", "tekst", text.strip()))
        if url.strip():
            emit("status", {"progress": 0.02, "message": "Pobieram stronę…"})
            sources.append(S.extract_url(url))
        for i, (name, data) in enumerate(uploads, 1):
            emit("status", {"progress": 0.02 + 0.08 * i / len(uploads),
                            "message": f"Odczytuję plik {i}/{len(uploads)}: {name}"})
            sources.append(S.extract_file(client, name, data))

        sources = [s for s in sources if s.text.strip()]
        if not sources:
            raise S.UserError("Nie udało się wyciągnąć żadnego tekstu ze źródeł.")
        if len(sources) == 1:
            full = sources[0].text
        else:
            full = "\n\n".join(f"===== Źródło: {s.name} =====\n{s.text}" for s in sources)
        if len(full) < 150:
            raise S.UserError("Tekst jest zbyt krótki do streszczenia (min. ok. 150 znaków).")

        title = sources[0].name if len(sources) == 1 else f"{len(sources)} źródła: " + ", ".join(
            s.name for s in sources[:3])
        emit("source", {
            "title": title,
            "sources": [{"name": s.name, "kind": s.kind, "words": len(s.text.split())} for s in sources],
            "words": len(full.split()),
            "chars": len(full),
            "text": full,
        })
        emit("status", {"progress": 0.1, "message": "AI czyta tekst…"})
        stream = S.summarize_stream(
            client, full, length, style, language, extras_list, focus,
            progress=lambda p, m: emit("status", {"progress": 0.1 + 0.85 * p, "message": m}),
        )
        first = True
        for piece in stream:
            if first:
                emit("status", {"progress": 0.97, "message": "Piszę streszczenie…"})
                first = False
            emit("delta", {"text": piece})

    return _run_in_thread(work)


@app.post("/api/ask")
async def ask(request: Request, x_api_key: str | None = Header(default=None)):
    try:
        body = json.loads((await request.body()).decode("utf-8", errors="replace"))
        if not isinstance(body, dict):
            raise ValueError
    except ValueError:
        return JSONResponse({"error": "Nieprawidłowe zapytanie."}, status_code=400)
    question = str(body.get("question", "")).strip()
    try:
        key = _resolve_key(x_api_key)
        if not question:
            raise S.UserError("Wpisz pytanie.")
        language = body.get("language") if body.get("language") in S.LANGUAGES else "polski"
    except S.UserError as e:
        return JSONResponse({"error": str(e)}, status_code=400)

    def work(emit):
        client = S.get_client(key)
        for piece in S.answer_stream(client, str(body.get("source", "")), str(body.get("summary", "")),
                                     body.get("history") or [], question, language):
            emit("delta", {"text": piece})

    return _run_in_thread(work)


if __name__ == "__main__":
    import uvicorn

    port = int(os.environ.get("PORT", 8000))
    print(f"\n  AI Streszczenia  ->  http://localhost:{port}\n")
    uvicorn.run(app, host="127.0.0.1", port=port)
