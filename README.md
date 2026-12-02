# Streszczacz AI

Aplikacja webowa do streszczania tekstów, plików i stron WWW z pomocą modeli **Gemini** (Google).
Backend w FastAPI, frontend w czystym HTML/CSS/JS, wynik strumieniowany na żywo.

![Streszczacz AI](static/header.webp)

## Spis treści
- [Funkcje](#funkcje)
- [Wymagania](#wymagania)
- [Instalacja](#instalacja)
- [Uruchomienie](#uruchomienie)
- [Konfiguracja](#konfiguracja)
- [Jak to działa](#jak-to-działa)
- [API](#api)
- [Struktura projektu](#struktura-projektu)
- [Bezpieczeństwo](#bezpieczeństwo)

## Funkcje
- **Źródła:** wklejony tekst, link do strony (albo PDF-a w sieci), pliki – można wrzucić kilka naraz
  (do 10, maks. 25 MB każdy) i dostać jedno wspólne streszczenie.
- **Formaty plików:** PDF (także skany – AI robi OCR), DOCX, PPTX (z notatkami prelegenta), EPUB,
  TXT/MD/CSV/SRT/HTML, zdjęcia (np. notatek z tablicy), audio (transkrypcja wykładu) i wideo.
- **Długość:** krótkie / średnie / długie.
- **Style:** zwięzły akapit, punkty kluczowe, notatka do nauki, TL;DR, „wyjaśnij prosto”, executive summary.
- **Dodatki:** słowa kluczowe, quiz (odpowiedzi ukryte pod „Pokaż odpowiedź”), fiszki, lista zadań.
- **„Skup się na…”** – np. „wnioski”, „liczby”, „metodologia”.
- **6 języków** streszczenia.
- **Streaming** – wynik pojawia się na bieżąco (Server-Sent Events).
- **Czat z dokumentem** – po streszczeniu możesz zadawać pytania o treść.
- **Historia** (zapisywana w przeglądarce), eksport do .md / .txt / .html, druk do PDF, jasny/ciemny motyw.
- Przeciąganie plików w dowolne miejsce strony, wklejanie obrazka ze schowka (Ctrl+V),
  **Ctrl+Enter** uruchamia streszczanie.

## Wymagania
- Python **3.10+** (testowane na 3.14)
- Klucz API Gemini – darmowy do wygenerowania na <https://aistudio.google.com/apikey>

## Instalacja
```powershell
git clone <adres-repozytorium> streszczenia
cd streszczenia

python -m venv .venv
.venv\Scripts\activate          # Linux/macOS: source .venv/bin/activate
pip install -r requirements.txt

copy .env.example .env          # Linux/macOS: cp .env.example .env
# następnie wpisz swój klucz w pliku .env
```

## Uruchomienie
```powershell
python server.py
```
Otwórz <http://localhost:8000>.

Na Windowsie wystarczy dwuklik na **`start.bat`** – uruchamia serwer z `.venv` i otwiera przeglądarkę.

> Klucz API nie musi być w `.env` – można go też wpisać bezpośrednio na stronie (ikona ⚙).
> Wtedy jest przechowywany tylko w przeglądarce i wysyłany w nagłówku zapytania.

## Konfiguracja
| Zmienna            | Opis                                              | Domyślnie |
|--------------------|---------------------------------------------------|-----------|
| `GEMINI_API_KEY`   | Klucz API Gemini (alternatywnie `GOOGLE_API_KEY`) | –         |
| `PORT`             | Port serwera                                      | `8000`    |

Modele ustawia się w `summarizer.py`:
- `MODEL` – model główny (`gemini-3.6-flash`),
- `FALLBACK_MODELS` – modele zapasowe używane przy przeciążeniu (503) lub limicie (429),
- `CHUNK_CHARS` – rozmiar fragmentu przy długich tekstach.

Limity plików (`MAX_FILE_MB`, `MAX_FILES`) są w `server.py`.

## Jak to działa
```
tekst / plik / link
   └─> wyciągnięcie tekstu (pypdf, python-docx, python-pptx, BeautifulSoup;
       skany, zdjęcia, audio i wideo -> Gemini robi OCR/transkrypcję)
         └─> krótki tekst  -> jedno zapytanie (streaming)
             długi tekst   -> podział na fragmenty ~12 tys. znaków, równoległe streszczenia
                              częściowe, potem streszczenie końcowe (map-reduce)
```
Jeśli główny model jest przeciążony albo trafimy na limit, aplikacja ponawia próbę,
a potem automatycznie przełącza się na kolejne modele z `FALLBACK_MODELS`.

## API
| Metoda | Ścieżka          | Opis                                                    |
|--------|------------------|---------------------------------------------------------|
| GET    | `/`              | Strona aplikacji                                        |
| GET    | `/api/config`    | Konfiguracja dla frontendu (opcje, limity, stan klucza) |
| POST   | `/api/summarize` | Streszczenie (multipart: tekst / link / pliki), SSE     |
| POST   | `/api/ask`       | Pytanie do streszczonego dokumentu (czat)               |

Interaktywna dokumentacja FastAPI: <http://localhost:8000/docs>.

## Struktura projektu
```
streszczenia/
├── server.py          # serwer FastAPI (API + strona), streaming przez SSE
├── summarizer.py      # logika: ekstrakcja tekstu, prompty, map-reduce, czat
├── static/
│   ├── index.html     # interfejs
│   ├── app.css
│   ├── app.js
│   └── header.webp
├── app.py             # stara wersja w Streamlit (niewymagana)
├── start.bat          # szybkie uruchomienie na Windowsie
├── requirements.txt
├── .env.example       # wzór pliku konfiguracyjnego
└── .gitignore
```

## Bezpieczeństwo
- Plik `.env` z kluczem jest w `.gitignore` – **nie commituj go**. Do repozytorium trafia tylko `.env.example`.
- Serwer domyślnie nasłuchuje wyłącznie na `127.0.0.1`, więc nie jest dostępny z sieci.
- Treść plików i stron jest wysyłana do API Google Gemini – nie streszczaj danych poufnych,
  jeśli nie akceptujesz [warunków korzystania z API](https://ai.google.dev/gemini-api/terms).
