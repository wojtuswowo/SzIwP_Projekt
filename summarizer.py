"""Logika streszczania: wyciąganie tekstu z plików/linków + rozmowa z Gemini."""
from __future__ import annotations

import io
import mimetypes
import posixpath
import re
import time
import zipfile
from concurrent.futures import ThreadPoolExecutor, as_completed
from dataclasses import dataclass
from typing import Callable, Iterator
from xml.etree import ElementTree

import requests
from bs4 import BeautifulSoup
from google import genai
from google.genai import errors, types
from pypdf import PdfReader

MODEL = "gemini-3.6-flash"
CHUNK_CHARS = 12_000          # ok. 3 tys. tokenów na fragment
DIRECT_LIMIT = 60_000         # krótsze teksty idą do modelu w całości
MAX_INLINE_BYTES = 19 * 1024 * 1024  # limit Gemini dla danych w zapytaniu (~20 MB)
QA_CONTEXT_CHARS = 400_000    # ile tekstu źródłowego dostaje czat

LENGTHS = {
    "short": ("Krótkie", "w 2–3 zdaniach (lub 3–4 punktach)"),
    "medium": ("Średnie", "w 5–8 zdaniach (lub 5–8 punktach)"),
    "long": ("Długie", "szczegółowo, w około 12–15 zdaniach (lub 10–15 punktach), z podziałem na sekcje"),
}
STYLES = {
    "paragraph": ("Zwięzły akapit", "Napisz spójny tekst ciągły, bez nagłówków."),
    "bullets": ("Punkty kluczowe", "Zapisz wynik jako listę punktów. Najważniejsze pojęcia pogrub."),
    "study": ("Notatka do nauki", "Zapisz jako notatkę do nauki: najpierw główna teza, potem sekcje "
              "z nagłówkami (##), najważniejsze pojęcia z definicjami i wnioski. Pojęcia pogrub."),
    "tldr": ("TL;DR", "Zacznij od jednego zdania 'TL;DR' (pogrubionego), a potem krótko rozwiń."),
    "eli5": ("Wyjaśnij prosto", "Wyjaśnij treść tak, jakbyś mówił do 12-latka: prostym językiem, "
             "z jednym trafnym porównaniem z życia codziennego."),
    "exec": ("Dla szefa", "Napisz executive summary: ## Kontekst, ## Kluczowe ustalenia, "
             "## Rekomendacje / dalsze kroki. Konkretnie, bez lania wody."),
}
LANGUAGES = ["polski", "angielski", "niemiecki", "hiszpański", "francuski", "ukraiński"]
EXTRAS = {
    "keywords": "## Słowa kluczowe\n5–10 najważniejszych pojęć, oddzielonych przecinkami.",
    "quiz": "## Pytania sprawdzające\n5 pytań sprawdzających zrozumienie tekstu; pod każdym "
            "odpowiedź w formie: `> Odpowiedź: ...`.",
    "flashcards": "## Fiszki\nTabela markdown z kolumnami | Pojęcie | Wyjaśnienie | (6–10 wierszy).",
    "actions": "## Do zrobienia\nLista zadań / wniosków praktycznych wynikających z tekstu "
               "(jeśli brak – napisz to jednym zdaniem).",
}

TEXT_EXT = {".txt", ".md", ".markdown", ".csv", ".json", ".srt", ".vtt", ".log", ".xml", ".rtf", ".tex"}
IMAGE_EXT = {".png", ".jpg", ".jpeg", ".webp", ".heic", ".heif", ".gif"}
AUDIO_EXT = {".mp3", ".wav", ".m4a", ".ogg", ".flac", ".aac", ".opus"}
VIDEO_EXT = {".mp4", ".webm", ".mov", ".mpeg", ".avi"}
SUPPORTED_EXT = TEXT_EXT | IMAGE_EXT | AUDIO_EXT | VIDEO_EXT | {
    ".pdf", ".docx", ".pptx", ".html", ".htm", ".epub"}


class UserError(Exception):
    """Błąd, którego treść można pokazać użytkownikowi."""


@dataclass
class Source:
    name: str
    kind: str   # tekst / pdf / docx / obraz / audio / link ...
    text: str


# ---------------------------------------------------------------- Gemini

def get_client(api_key: str) -> genai.Client:
    # własne ponawianie SDK ograniczamy – przy przeciążeniu szybciej przechodzimy na model zapasowy
    return genai.Client(api_key=api_key, http_options=types.HttpOptions(
        retry_options=types.HttpRetryOptions(attempts=2)))


def _config(system: str, max_tokens: int) -> types.GenerateContentConfig:
    # Nowe modele Gemini zawsze "myślą" i nie przyjmują thinking_budget=0 (błąd 400/503),
    # więc dajemy zapas tokenów, żeby myślenie nie ucięło odpowiedzi.
    return types.GenerateContentConfig(
        system_instruction=system,
        max_output_tokens=max_tokens + 8192,
    )


# Gdy główny model jest przeciążony (503) lub trafimy na limit (429), próbujemy ponownie,
# a potem przełączamy się na modele zapasowe.
FALLBACK_MODELS = ["gemini-3.8-flash", "gemini-3.7-flash", "gemini-3.5-flash", "gemini-3.5-flash-lite"]
ATTEMPTS = [(MODEL, 0), (MODEL, 2)] + [(m, 1) for m in FALLBACK_MODELS]  # (model, opóźnienie w s)


def _retryable(e: Exception) -> bool:
    return isinstance(e, errors.ServerError) or (isinstance(e, errors.ClientError) and e.code in (429, 404))


def ask(client, system: str, contents, max_tokens: int = 2048) -> str:
    for n, (model, delay) in enumerate(ATTEMPTS):
        time.sleep(delay)
        try:
            resp = client.models.generate_content(model=model, contents=contents, config=_config(system, max_tokens))
            return (resp.text or "").strip()
        except errors.APIError as e:
            if n == len(ATTEMPTS) - 1 or not _retryable(e):
                raise
    return ""


def ask_stream(client, system: str, contents, max_tokens: int = 4096) -> Iterator[str]:
    for n, (model, delay) in enumerate(ATTEMPTS):
        time.sleep(delay)
        started = False
        try:
            for chunk in client.models.generate_content_stream(
                model=model, contents=contents, config=_config(system, max_tokens)
            ):
                if chunk.text:
                    started = True
                    yield chunk.text
            return
        except errors.APIError as e:
            # ponawiamy tylko, jeśli nic jeszcze nie trafiło do użytkownika
            if started or n == len(ATTEMPTS) - 1 or not _retryable(e):
                raise


# ---------------------------------------------------------------- ekstrakcja

def _decode(data: bytes) -> str:
    for enc in ("utf-8-sig", "cp1250", "latin-1"):
        try:
            return data.decode(enc)
        except UnicodeDecodeError:
            continue
    return data.decode("utf-8", errors="ignore")


def _html_to_text(html: str) -> tuple[str, str]:
    soup = BeautifulSoup(html, "html.parser")
    title = (soup.title.string or "").strip() if soup.title and soup.title.string else ""
    for tag in soup(["script", "style", "noscript", "nav", "footer", "header", "aside", "form", "svg"]):
        tag.decompose()
    root = soup.find("article") or soup.find("main") or soup.body or soup
    lines = [ln.strip() for ln in root.get_text("\n").splitlines()]
    text = "\n".join(ln for ln in lines if ln)
    return title, text


def _media_to_text(client, data: bytes, mime: str, kind: str) -> str:
    if len(data) > MAX_INLINE_BYTES:
        raise UserError(f"Plik jest za duży do analizy przez AI (max ok. 19 MB dla typu: {kind}).")
    prompts = {
        "obraz": "Wypisz dokładnie cały tekst widoczny na obrazie (zachowaj kolejność). Jeśli tekstu "
                 "jest mało lub wcale, opisz szczegółowo, co przedstawia obraz.",
        "audio": "Zrób dokładną transkrypcję tego nagrania w oryginalnym języku. Jeśli mówi kilka osób, "
                 "oznaczaj je (Osoba 1:, Osoba 2:).",
        "wideo": "Zrób transkrypcję wypowiedzi z tego nagrania wideo, a pod nią opisz krótko najważniejsze "
                 "rzeczy widoczne na ekranie (slajdy, napisy, sceny).",
        "pdf (skan)": "To jest zeskanowany dokument. Wypisz dokładnie cały jego tekst, strona po stronie.",
    }
    part = types.Part.from_bytes(data=data, mime_type=mime)
    text = ask(client, "Jesteś precyzyjnym narzędziem OCR i transkrypcji. Nie dodajesz komentarzy.",
               [part, prompts[kind]], max_tokens=32_000)
    if not text:
        raise UserError("AI nie odczytało żadnej treści z pliku.")
    return text


def _epub_to_text(data: bytes) -> str:
    with zipfile.ZipFile(io.BytesIO(data)) as z:
        container = ElementTree.fromstring(z.read("META-INF/container.xml"))
        opf_path = next(el.get("full-path") for el in container.iter() if el.tag.endswith("rootfile"))
        opf = ElementTree.fromstring(z.read(opf_path))
        base = posixpath.dirname(opf_path)
        manifest = {el.get("id"): el.get("href") for el in opf.iter() if el.tag.endswith("}item")}
        spine = [el.get("idref") for el in opf.iter() if el.tag.endswith("itemref")]
        parts = []
        for idref in spine:
            href = manifest.get(idref)
            if not href:
                continue
            try:
                html = _decode(z.read(posixpath.normpath(posixpath.join(base, href))))
            except KeyError:
                continue
            parts.append(_html_to_text(html)[1])
        return "\n\n".join(p for p in parts if p)


def extract_file(client, name: str, data: bytes) -> Source:
    ext = ("." + name.rsplit(".", 1)[-1].lower()) if "." in name else ""
    if ext not in SUPPORTED_EXT:
        raise UserError(f"Nieobsługiwany typ pliku: {name}")
    mime = mimetypes.guess_type(name)[0] or "application/octet-stream"

    if ext == ".pdf":
        reader = PdfReader(io.BytesIO(data))
        text = "\n".join(page.extract_text() or "" for page in reader.pages).strip()
        if len(text) < 100 * max(1, min(len(reader.pages), 3)):
            return Source(name, "pdf (skan)", _media_to_text(client, data, "application/pdf", "pdf (skan)"))
        return Source(name, "pdf", text)
    if ext == ".docx":
        import docx
        doc = docx.Document(io.BytesIO(data))
        parts = [p.text for p in doc.paragraphs if p.text.strip()]
        for table in doc.tables:
            for row in table.rows:
                parts.append(" | ".join(c.text.strip() for c in row.cells))
        return Source(name, "docx", "\n".join(parts))
    if ext == ".pptx":
        import pptx
        prs = pptx.Presentation(io.BytesIO(data))
        slides = []
        for i, slide in enumerate(prs.slides, 1):
            texts = [sh.text_frame.text for sh in slide.shapes if sh.has_text_frame and sh.text_frame.text.strip()]
            if slide.has_notes_slide and slide.notes_slide.notes_text_frame.text.strip():
                texts.append("Notatki: " + slide.notes_slide.notes_text_frame.text)
            slides.append(f"[Slajd {i}]\n" + "\n".join(texts))
        return Source(name, "pptx", "\n\n".join(slides))
    if ext in (".html", ".htm"):
        return Source(name, "html", _html_to_text(_decode(data))[1])
    if ext == ".epub":
        return Source(name, "epub", _epub_to_text(data))
    if ext in IMAGE_EXT:
        return Source(name, "obraz", _media_to_text(client, data, mime, "obraz"))
    if ext in AUDIO_EXT:
        return Source(name, "audio", _media_to_text(client, data, mime, "audio"))
    if ext in VIDEO_EXT:
        return Source(name, "wideo", _media_to_text(client, data, mime, "wideo"))
    return Source(name, "tekst", _decode(data))


def extract_url(url: str) -> Source:
    url = url.strip()
    if not re.match(r"^https?://", url, re.I):
        url = "https://" + url
    try:
        resp = requests.get(url, timeout=20, headers={
            "User-Agent": "Mozilla/5.0 (compatible; AI-Streszczenia/1.0)",
            "Accept-Language": "pl,en;q=0.8",
        })
        resp.raise_for_status()
    except requests.RequestException as e:
        raise UserError(f"Nie udało się pobrać strony: {e}") from e
    ctype = resp.headers.get("content-type", "")
    if "pdf" in ctype:
        reader = PdfReader(io.BytesIO(resp.content))
        return Source(url, "pdf", "\n".join(p.extract_text() or "" for p in reader.pages))
    title, text = _html_to_text(resp.text)
    return Source(title or url, "link", text)


# ---------------------------------------------------------------- streszczanie

def split_text(text: str, size: int = CHUNK_CHARS) -> list[str]:
    """Dzieli tekst na fragmenty na granicach akapitów."""
    chunks, current = [], ""
    for para in text.split("\n"):
        if len(current) + len(para) > size and current:
            chunks.append(current)
            current = ""
        while len(para) > size:  # bardzo długi akapit tnij na sztywno
            chunks.append(para[:size])
            para = para[size:]
        current += para + "\n"
    if current.strip():
        chunks.append(current)
    return chunks


def _system(language: str) -> str:
    return (
        "Jesteś ekspertem od streszczania tekstów. Streszczasz wiernie i konkretnie, nie dodajesz "
        "informacji spoza tekstu i nie piszesz wstępów typu 'Oto streszczenie'. Używasz formatowania "
        f"Markdown. Odpowiadasz wyłącznie w języku: {language}."
    )


def summarize_stream(
    client, text: str, length: str, style: str, language: str, extras: list[str],
    focus: str = "", progress: Callable[[float, str], None] | None = None,
) -> Iterator[str]:
    """Generator kawałków streszczenia. Długie teksty: map-reduce z równoległym 'map'."""
    system = _system(language)
    if len(text) > DIRECT_LIMIT:
        chunks = split_text(text)
        partials: list[str | None] = [None] * len(chunks)
        done = 0
        with ThreadPoolExecutor(max_workers=4) as pool:
            futures = {
                pool.submit(ask, client, system,
                            f"To fragment {i + 1}/{len(chunks)} dłuższego tekstu. Streść go, zachowując "
                            f"kluczowe fakty, liczby, nazwy i argumenty:\n\n{ch}"): i
                for i, ch in enumerate(chunks)
            }
            for fut in as_completed(futures):
                partials[futures[fut]] = fut.result()
                done += 1
                if progress:
                    progress(done / (len(chunks) + 1), f"Streszczono fragment {done}/{len(chunks)}")
        text = "\n\n".join(f"[Część {i + 1}]\n{p}" for i, p in enumerate(partials))
        if progress:
            progress(len(chunks) / (len(chunks) + 1), "Łączę w końcowe streszczenie…")

    extra_txt = ""
    chosen = [EXTRAS[e] for e in extras if e in EXTRAS]
    if chosen:
        extra_txt = ("\n\nPo streszczeniu dodaj kolejno następujące sekcje:\n" + "\n\n".join(chosen))
    focus_txt = f"\nSkup się szczególnie na: {focus.strip()}." if focus.strip() else ""
    prompt = (
        f"Streść poniższy tekst {LENGTHS[length][1]}. {STYLES[style][1]}{focus_txt}{extra_txt}"
        f"\n\nTEKST:\n{text}"
    )
    yield from ask_stream(client, system, prompt, max_tokens=8192)


def answer_stream(client, source: str, summary: str, history: list[dict], question: str,
                  language: str) -> Iterator[str]:
    system = (
        "Odpowiadasz na pytania o dokument podany przez użytkownika. Opieraj się wyłącznie na jego "
        "treści; jeśli odpowiedzi w nim nie ma, powiedz to wprost. Odpowiadaj zwięźle, w Markdown, "
        f"w języku: {language}."
    )
    contents = [types.Content(role="user", parts=[types.Part.from_text(
        text=f"DOKUMENT:\n{source[:QA_CONTEXT_CHARS]}\n\nSTRESZCZENIE (dla kontekstu):\n{summary}")]),
        types.Content(role="model", parts=[types.Part.from_text(text="Rozumiem. Zadaj pytanie o dokument.")])]
    for msg in history[-10:]:
        role = "model" if msg.get("role") == "assistant" else "user"
        contents.append(types.Content(role=role, parts=[types.Part.from_text(text=str(msg.get("text", "")))]))
    contents.append(types.Content(role="user", parts=[types.Part.from_text(text=question)]))
    yield from ask_stream(client, system, contents, max_tokens=4096)
