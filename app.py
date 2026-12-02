"""Serwis do streszczeń tekstu – Streamlit + Gemini API."""
import os
from pathlib import Path

import streamlit as st
from dotenv import load_dotenv
from google import genai
from google.genai import errors, types
from pypdf import PdfReader

MODEL = "gemini-3.6-flash"
CHUNK_CHARS = 12_000  # ok. 3 tys. tokenów na fragment

LENGTHS = {
    "Krótkie (2–3 zdania)": "w 2–3 zdaniach",
    "Średnie (4–6 zdań)": "w 4–6 zdaniach",
    "Długie (ok. 10 zdań)": "w około 10 zdaniach",
}
STYLES = {
    "Zwięzły akapit": "Napisz jeden spójny akapit.",
    "Punkty kluczowe": "Zapisz wynik jako listę punktów (wypunktowanie).",
    "Notatka do nauki": "Zapisz jako notatkę do nauki: najpierw główna teza, potem najważniejsze pojęcia i wnioski.",
}


def get_client(api_key: str) -> genai.Client:
    return genai.Client(api_key=api_key)


def ask(client, system: str, user: str, max_tokens: int = 2048) -> str:
    resp = client.models.generate_content(
        model=MODEL,
        contents=user,
        config=types.GenerateContentConfig(
            system_instruction=system,
            max_output_tokens=max_tokens,
            # bez "myślenia" – inaczej zjada limit tokenów odpowiedzi
            thinking_config=types.ThinkingConfig(thinking_budget=0),
        ),
    )
    return (resp.text or "").strip()


def split_text(text: str, size: int = CHUNK_CHARS) -> list[str]:
    """Dzieli tekst na fragmenty na granicach akapitów."""
    chunks, current = [], ""
    for para in text.split("\n"):
        if len(current) + len(para) > size and current:
            chunks.append(current)
            current = ""
        # bardzo długi akapit tnij na sztywno
        while len(para) > size:
            chunks.append(para[:size])
            para = para[size:]
        current += para + "\n"
    if current.strip():
        chunks.append(current)
    return chunks


def summarize(client, text: str, length: str, style: str, language: str, progress=None) -> str:
    system = (
        "Jesteś asystentem, który streszcza teksty. Streszczaj wiernie, "
        "nie dodawaj informacji spoza tekstu. "
        f"Odpowiadaj w języku: {language}."
    )
    chunks = split_text(text)
    if len(chunks) > 1:
        # Map: streszczenie każdego fragmentu
        partials = []
        for i, ch in enumerate(chunks, 1):
            if progress:
                progress(i / (len(chunks) + 1), f"Streszczam fragment {i}/{len(chunks)}…")
            partials.append(ask(client, system, f"Streść poniższy fragment, zachowując kluczowe fakty:\n\n{ch}"))
        text = "\n\n".join(partials)
        if progress:
            progress(len(chunks) / (len(chunks) + 1), "Łączę w końcowe streszczenie…")
    prompt = (
        f"Streść poniższy tekst {LENGTHS[length]}. {STYLES[style]}\n\nTEKST:\n{text}"
    )
    return ask(client, system, prompt)


def read_upload(file) -> str:
    if file.name.lower().endswith(".pdf"):
        reader = PdfReader(file)
        return "\n".join(page.extract_text() or "" for page in reader.pages)
    return file.read().decode("utf-8", errors="ignore")


# ---------------- UI ----------------
st.set_page_config(page_title="AI Streszczenia", page_icon="📝", layout="centered")

header = Path(__file__).parent / "header.webp"
if header.exists():
    st.image(str(header), use_container_width=True)
st.title("📝 Serwis do streszczeń")
st.caption("Wklej artykuł lub notatki z zajęć albo wgraj plik PDF/TXT – dostaniesz zwięzłe streszczenie.")

with st.sidebar:
    st.header("Ustawienia")
    api_key = st.text_input(
        "Klucz API Gemini",
        value=os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY", ""),
        type="password",
        help="Klucz z https://aistudio.google.com/apikey. Możesz też ustawić zmienną środowiskową GEMINI_API_KEY.",
    )
    length = st.selectbox("Długość", list(LENGTHS))
    style = st.selectbox("Styl", list(STYLES))
    language = st.selectbox("Język streszczenia", ["polski", "angielski"])

tab_text, tab_file = st.tabs(["Wklej tekst", "Wgraj plik"])
with tab_text:
    pasted = st.text_area("Tekst do streszczenia", height=250)
with tab_file:
    uploaded = st.file_uploader("PDF lub TXT", type=["pdf", "txt"])

if st.button("Streść", type="primary"):
    text = pasted.strip()
    if uploaded is not None and not text:
        text = read_upload(uploaded).strip()

    api_key = api_key.strip().strip('"\'„”“')
    if not api_key:
        st.error("Podaj klucz API w panelu bocznym.")
    elif not api_key.isascii():
        st.error("Klucz API zawiera niedozwolone znaki (np. polskie litery, cudzysłowy). "
                 "Skopiuj go ponownie z https://aistudio.google.com/apikey.")
    elif len(text) < 200:
        st.warning("Tekst jest zbyt krótki do streszczenia (min. ok. 200 znaków).")
    else:
        bar = st.progress(0.0)
        try:
            result = summarize(
                get_client(api_key), text, length, style, language,
                progress=lambda p, msg: bar.progress(p, text=msg),
            )
            bar.empty()
            st.subheader("Streszczenie")
            st.write(result)
            st.caption(
                f"Tekst źródłowy: {len(text.split())} słów → streszczenie: {len(result.split())} słów"
            )
            st.download_button("Pobierz jako .txt", result, file_name="streszczenie.txt")
        except errors.ClientError as e:
            bar.empty()
            if "API key" in str(e) or e.code in (401, 403):
                st.error("Nieprawidłowy klucz API.")
            else:
                st.error(f"Błąd API: {e}")
        except errors.APIError as e:
            bar.empty()
            st.error(f"Błąd API: {e}")
