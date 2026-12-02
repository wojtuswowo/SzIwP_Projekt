"use strict";

/* ============================================================ pomocnicze */
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const words = (s) => (s.trim().match(/\S+/g) || []).length;
const fmtNum = (n) => n.toLocaleString("pl-PL");
const fmtSize = (b) => (b < 1024 * 1024 ? `${Math.max(1, Math.round(b / 1024))} KB` : `${(b / 1024 / 1024).toFixed(1)} MB`);
const pluralSlow = (n) => (n === 1 ? "słowo" : n % 10 >= 2 && n % 10 <= 4 && (n % 100 < 10 || n % 100 >= 20) ? "słowa" : "słów");

function toast(msg, ms = 2400) {
  const t = $("#toast");
  t.textContent = msg;
  t.hidden = false;
  clearTimeout(toast._t);
  toast._t = setTimeout(() => (t.hidden = true), ms);
}

/* ============================================================ mini-markdown */
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, "<code>$1</code>")
    .replace(/\*\*(.+?)\*\*|__(.+?)__/g, (_, a, b) => `<strong>${a ?? b}</strong>`)
    .replace(/(^|[^*\w])\*(?!\s)(.+?)\*(?!\w)/g, "$1<em>$2</em>")
    .replace(/(^|[^_\w])_(?!\s)(.+?)_(?!\w)/g, "$1<em>$2</em>")
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
}

function markdown(src) {
  const lines = esc(src.replace(/\r/g, "")).split("\n");
  let out = "", i = 0;
  let para = [];
  const stack = [];
  const flushPara = () => { if (para.length) { out += `<p>${inline(para.join(" "))}</p>`; para = []; } };
  const closeLists = () => { while (stack.length) out += `</li></${stack.pop().type}>`; };
  const isTableSep = (l) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)*\|?\s*$/.test(l || "");
  const cells = (l) => l.trim().replace(/^\||\|$/g, "").split("|").map((c) => inline(c.trim()));

  while (i < lines.length) {
    const line = lines[i];

    if (/^\s*```/.test(line)) {               // blok kodu
      flushPara(); closeLists();
      const buf = [];
      i++;
      while (i < lines.length && !/^\s*```/.test(lines[i])) buf.push(lines[i++]);
      out += `<pre><code>${buf.join("\n")}</code></pre>`;
      i++; continue;
    }
    if (!line.trim()) { flushPara(); i++; continue; }

    let m;
    if ((m = line.match(/^(#{1,6})\s+(.*)$/))) {
      flushPara(); closeLists();
      const lvl = Math.min(m[1].length + 1, 4);  // h1 w treści -> h2
      out += `<h${lvl}>${inline(m[2])}</h${lvl}>`;
      i++; continue;
    }
    if (/^\s*([-*_])(\s*\1){2,}\s*$/.test(line)) { flushPara(); closeLists(); out += "<hr>"; i++; continue; }

    if (line.trim().startsWith("|") && isTableSep(lines[i + 1])) {   // tabela
      flushPara(); closeLists();
      const head = cells(line);
      i += 2;
      let body = "";
      while (i < lines.length && lines[i].trim().startsWith("|")) {
        body += "<tr>" + cells(lines[i]).map((c) => `<td>${c}</td>`).join("") + "</tr>";
        i++;
      }
      out += `<table><thead><tr>${head.map((c) => `<th>${c}</th>`).join("")}</tr></thead><tbody>${body}</tbody></table>`;
      continue;
    }

    if (/^\s*&gt;\s?/.test(line)) {           // cytat (odpowiedzi z quizu chowamy)
      flushPara();                            // w liście cytat trafia do bieżącego punktu

      const buf = [];
      while (i < lines.length && /^\s*&gt;\s?/.test(lines[i])) buf.push(lines[i++].replace(/^\s*&gt;\s?/, ""));
      const txt = buf.join(" ").trim();
      const ans = txt.match(/^\**(Odpowied[źz]|Answer|Antwort|Respuesta|Réponse|Відповідь)\**\s*:\**\s*(.*)$/i);
      out += ans
        ? `<details class="answer"><summary>Pokaż odpowiedź</summary><blockquote><p>${inline(ans[2])}</p></blockquote></details>`
        : `<blockquote><p>${inline(txt)}</p></blockquote>`;
      continue;
    }

    if ((m = line.match(/^(\s*)([-*+•]|\d+[.)])\s+(.*)$/))) {   // listy (z zagnieżdżeniem)
      flushPara();
      const indent = m[1].length;
      const type = /\d/.test(m[2]) ? "ol" : "ul";
      while (stack.length && indent < stack[stack.length - 1].indent) out += `</li></${stack.pop().type}>`;
      const top = stack[stack.length - 1];
      if (!top || indent > top.indent) {
        out += `<${type}>`;
        stack.push({ type, indent });
      } else if (top.type !== type) {
        out += `</li></${top.type}><${type}>`;
        top.type = type;
      } else out += "</li>";
      out += `<li>${inline(m[3])}`;
      i++; continue;
    }

    if (stack.length && /^\s+\S/.test(line)) { out += " " + inline(line.trim()); i++; continue; }  // ciąg punktu
    closeLists();
    para.push(line.trim());
    i++;
  }
  flushPara(); closeLists();
  return out;
}

const plain = (md) => md
  .replace(/^#{1,6}\s+/gm, "")
  .replace(/\*\*(.+?)\*\*/g, "$1")
  .replace(/(^|\W)\*(.+?)\*/g, "$1$2")
  .replace(/`([^`]+)`/g, "$1")
  .replace(/^\s*>\s?/gm, "");

/* ============================================================ SSE przez fetch */
async function streamPost(url, body, handlers, signal) {
  const headers = {};
  const key = localStorage.getItem("apiKey");
  if (key) headers["X-Api-Key"] = key;
  if (!(body instanceof FormData)) { headers["Content-Type"] = "application/json"; body = JSON.stringify(body); }

  const res = await fetch(url, { method: "POST", body, headers, signal });
  if (!res.ok) {
    let msg = `Błąd serwera (${res.status})`;
    try { const j = await res.json(); msg = j.error || (j.detail && JSON.stringify(j.detail)) || msg; } catch {}
    throw new Error(msg);
  }
  const reader = res.body.getReader();
  const dec = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buf += dec.decode(value, { stream: true });
    let idx;
    while ((idx = buf.indexOf("\n\n")) >= 0) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 2);
      let ev = "message", data = "";
      for (const l of raw.split("\n")) {
        if (l.startsWith("event:")) ev = l.slice(6).trim();
        else if (l.startsWith("data:")) data += l.slice(5).trim();
      }
      const payload = data ? JSON.parse(data) : {};
      if (ev === "error") throw new Error(payload.message);
      handlers[ev]?.(payload);
    }
  }
}

/* ============================================================ stan */
const STYLE_META = {
  paragraph: ["📄", "Spójny tekst ciągły"],
  bullets: ["📌", "Lista najważniejszych faktów"],
  study: ["🎓", "Teza, pojęcia, wnioski"],
  tldr: ["⚡", "Jedno zdanie + rozwinięcie"],
  eli5: ["🧸", "Prosto, jak dla dziecka"],
  exec: ["💼", "Ustalenia i rekomendacje"],
};
const FILE_COLORS = {
  pdf: "#ef4444", docx: "#2563eb", pptx: "#ea580c", epub: "#16a34a", txt: "#64748b", md: "#64748b",
  html: "#f59e0b", htm: "#f59e0b", png: "#a855f7", jpg: "#a855f7", jpeg: "#a855f7", webp: "#a855f7",
  mp3: "#ec4899", wav: "#ec4899", m4a: "#ec4899", ogg: "#ec4899", mp4: "#0ea5e9", webm: "#0ea5e9", mov: "#0ea5e9",
};

const state = {
  config: null,
  files: [],
  length: "medium",
  style: "bullets",
  busy: false,
  abort: null,
  current: null,      // { id, date, title, sources, sourceText, summary, options, chat, words }
};

/* ============================================================ init */
async function init() {
  try {
    state.config = await (await fetch("/api/config")).json();
  } catch {
    toast("Nie mogę połączyć się z serwerem aplikacji.");
    return;
  }
  const c = state.config;
  $("#model-name").textContent = c.model;
  $("#max-files").textContent = c.maxFiles;
  $("#max-mb").textContent = c.maxFileMb;
  $("#file-input").accept = c.extensions.join(",");

  const saved = JSON.parse(localStorage.getItem("prefs") || "{}");
  state.length = c.lengths[saved.length] ? saved.length : "medium";
  state.style = c.styles[saved.style] ? saved.style : "bullets";

  $("#opt-length").innerHTML = Object.entries(c.lengths)
    .map(([k, v]) => `<button type="button" data-v="${k}">${esc(v)}</button>`).join("");
  $("#opt-style").innerHTML = Object.entries(c.styles).map(([k, v]) => {
    const [emo, desc] = STYLE_META[k] || ["✦", ""];
    return `<button type="button" class="style-opt" data-v="${k}"><span class="emoji">${emo}</span><b>${esc(v)}</b><span class="d">${desc}</span></button>`;
  }).join("");
  $("#opt-language").innerHTML = c.languages
    .map((l) => `<option value="${l}">${l[0].toUpperCase() + l.slice(1)}</option>`).join("");
  if (saved.language && c.languages.includes(saved.language)) $("#opt-language").value = saved.language;
  (saved.extras || []).forEach((e) => { const cb = $(`#opt-extras input[value="${e}"]`); if (cb) cb.checked = true; });
  syncOptions();

  if (!c.hasServerKey && !localStorage.getItem("apiKey")) {
    setTimeout(() => { openSettings(); toast("Najpierw podaj klucz API Gemini 🔑", 3500); }, 400);
  }
  renderHistory();
}

function syncOptions() {
  $$("#opt-length button").forEach((b) => b.classList.toggle("active", b.dataset.v === state.length));
  $$("#opt-style .style-opt").forEach((b) => b.classList.toggle("active", b.dataset.v === state.style));
}
function currentOptions() {
  return {
    length: state.length,
    style: state.style,
    language: $("#opt-language").value,
    extras: $$("#opt-extras input:checked").map((x) => x.value),
    focus: $("#opt-focus").value.trim(),
  };
}
function savePrefs() {
  const { length, style, language, extras } = currentOptions();
  localStorage.setItem("prefs", JSON.stringify({ length, style, language, extras }));
}

/* ============================================================ wejście */
$$(".tab").forEach((t) => t.addEventListener("click", () => {
  $$(".tab").forEach((x) => x.classList.toggle("active", x === t));
  $$(".tab-panel").forEach((p) => p.classList.toggle("active", p.dataset.panel === t.dataset.tab));
}));
function activeTab() { return $(".tab.active").dataset.tab; }
function switchTab(name) { $(`.tab[data-tab="${name}"]`).click(); }

const textarea = $("#input-text");
function updateTextStats() {
  const w = words(textarea.value);
  $("#text-stats").textContent = `${fmtNum(w)} ${pluralSlow(w)} · ${fmtNum(textarea.value.length)} znaków · ~${Math.max(1, Math.round(w / 200))} min czytania`;
}
textarea.addEventListener("input", updateTextStats);
$("#btn-clear").addEventListener("click", () => { textarea.value = ""; updateTextStats(); textarea.focus(); });
$("#btn-sample").addEventListener("click", () => { textarea.value = SAMPLE; updateTextStats(); });

$("#opt-length").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { state.length = b.dataset.v; syncOptions(); savePrefs(); } });
$("#opt-style").addEventListener("click", (e) => { const b = e.target.closest("button"); if (b) { state.style = b.dataset.v; syncOptions(); savePrefs(); } });
$("#opt-language").addEventListener("change", savePrefs);
$("#opt-extras").addEventListener("change", savePrefs);

/* pliki */
const dz = $("#dropzone");
function addFiles(list) {
  const c = state.config;
  for (const f of list) {
    const ext = "." + f.name.split(".").pop().toLowerCase();
    if (!c.extensions.includes(ext)) { toast(`Nieobsługiwany format: ${f.name}`); continue; }
    if (f.size > c.maxFileMb * 1024 * 1024) { toast(`${f.name} – plik większy niż ${c.maxFileMb} MB`); continue; }
    if (state.files.length >= c.maxFiles) { toast(`Maksymalnie ${c.maxFiles} plików`); break; }
    if (state.files.some((x) => x.name === f.name && x.size === f.size)) continue;
    state.files.push(f);
  }
  renderFiles();
  if (state.files.length) switchTab("files");
}
function renderFiles() {
  $("#file-list").innerHTML = state.files.map((f, i) => {
    const ext = f.name.split(".").pop().toLowerCase();
    return `<li><span class="file-ico" style="background:${FILE_COLORS[ext] || "#64748b"}">${esc(ext.slice(0, 4).toUpperCase())}</span>
      <span class="file-meta"><b title="${esc(f.name)}">${esc(f.name)}</b><span>${fmtSize(f.size)}</span></span>
      <button class="file-remove" data-i="${i}" title="Usuń">×</button></li>`;
  }).join("");
  const n = $("#files-count");
  n.hidden = !state.files.length;
  n.textContent = state.files.length;
}
$("#file-input").addEventListener("change", (e) => { addFiles(e.target.files); e.target.value = ""; });
$("#file-list").addEventListener("click", (e) => {
  const b = e.target.closest(".file-remove");
  if (b) { state.files.splice(+b.dataset.i, 1); renderFiles(); }
});
["dragenter", "dragover"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.add("drag"); }));
["dragleave", "drop"].forEach((ev) => dz.addEventListener(ev, (e) => { e.preventDefault(); dz.classList.remove("drag"); }));
dz.addEventListener("drop", (e) => addFiles(e.dataTransfer.files));
// upuszczenie pliku gdziekolwiek na stronie też działa
window.addEventListener("dragover", (e) => e.preventDefault());
window.addEventListener("drop", (e) => { e.preventDefault(); if (e.dataTransfer.files.length && !dz.contains(e.target)) addFiles(e.dataTransfer.files); });
// wklejenie obrazka ze schowka
window.addEventListener("paste", (e) => {
  const imgs = [...(e.clipboardData?.files || [])];
  if (imgs.length) { addFiles(imgs); toast("Dodano plik ze schowka"); }
});

/* ============================================================ streszczanie */
const btn = $("#btn-summarize");
const summaryEl = $("#summary");

function setBusy(b) {
  state.busy = b;
  btn.disabled = b;
  btn.classList.toggle("loading", b);
  $(".btn-label", btn).textContent = b ? "Streszczam…" : "✦ Streść";
}
function setProgress(p, msg) {
  $("#progress").hidden = false;
  $("#progress-fill").style.width = `${Math.round(p * 100)}%`;
  $("#progress-text").textContent = msg;
}

function buildRequest(regen) {
  const fd = new FormData();
  const o = currentOptions();
  fd.append("length", o.length);
  fd.append("style", o.style);
  fd.append("language", o.language);
  fd.append("extras", o.extras.join(","));
  fd.append("focus", o.focus);
  if (regen) {
    fd.append("text", state.current.sourceText);
    return { fd, o };
  }
  const tab = activeTab();
  const text = textarea.value.trim(), url = $("#input-url").value.trim();
  // bierzemy aktywną zakładkę; jeśli pusta – wszystko, co użytkownik podał
  if (tab === "text" && text) fd.append("text", text);
  else if (tab === "url" && url) fd.append("url", url);
  else if (tab === "files" && state.files.length) state.files.forEach((f) => fd.append("files", f));
  else {
    if (text) fd.append("text", text);
    if (url) fd.append("url", url);
    state.files.forEach((f) => fd.append("files", f));
  }
  if (![...fd.keys()].some((k) => ["text", "url", "files"].includes(k))) return null;
  return { fd, o };
}

async function runSummary(regen = false) {
  if (state.busy) return;
  const req = buildRequest(regen);
  if (!req) { toast("Wklej tekst, dodaj plik albo podaj link ✍️"); return; }

  const prevTitle = regen ? state.current.title : null;
  const prevSources = regen ? state.current.sources : null;
  setBusy(true);
  $("#empty-state").hidden = true;
  $("#result").hidden = false;
  $("#stats").hidden = true;
  $("#source-preview").hidden = true;
  $("#chat-card").hidden = true;
  $("#result-title").textContent = prevTitle || "Przygotowuję…";
  $("#source-tags").innerHTML = "";
  summaryEl.innerHTML = "";
  summaryEl.classList.add("cursor");
  setProgress(0.01, "Wysyłam…");
  if (window.innerWidth < 1040) $("#result-card").scrollIntoView({ behavior: "smooth", block: "start" });

  const cur = {
    id: Date.now().toString(36),
    date: new Date().toISOString(),
    title: prevTitle || "",
    sources: prevSources || [],
    sourceText: regen ? state.current.sourceText : "",
    summary: "",
    options: req.o,
    chat: [],
    words: regen ? state.current.words : 0,
  };
  state.current = cur;

  let raf = 0;
  const paint = () => { raf = 0; summaryEl.innerHTML = markdown(cur.summary); };
  state.abort = new AbortController();
  try {
    await streamPost("/api/summarize", req.fd, {
      status: (d) => setProgress(d.progress, d.message),
      source: (d) => {
        if (!regen) {
          cur.title = d.title; cur.sources = d.sources; cur.sourceText = d.text; cur.words = d.words;
        }
        renderSourceInfo(cur);
      },
      delta: (d) => { cur.summary += d.text; if (!raf) raf = requestAnimationFrame(paint); },
    }, state.abort.signal);
    paint();
    $("#progress").hidden = true;
    finishResult(cur);
    saveToHistory(cur);
  } catch (err) {
    $("#progress").hidden = true;
    if (err.name === "AbortError") return;
    summaryEl.innerHTML = `<div class="error-box">⚠️ ${esc(err.message)}</div>`;
    if (/klucz/i.test(err.message)) setTimeout(openSettings, 600);
  } finally {
    summaryEl.classList.remove("cursor");
    setBusy(false);
  }
}

function renderSourceInfo(cur) {
  $("#result-title").textContent = cur.title;
  $("#source-tags").innerHTML = cur.sources.map((s) =>
    `<span>${esc(s.kind)} · ${fmtNum(s.words)} ${pluralSlow(s.words)}</span>`).join("");
  $("#result-eyebrow").textContent = `Streszczenie · ${state.config.styles[cur.options.style] || ""}`;
}

function finishResult(cur) {
  renderSourceInfo(cur);
  const sw = words(cur.summary);
  const ratio = cur.words ? Math.max(0, Math.round((1 - sw / cur.words) * 100)) : 0;
  const saved = Math.max(0, Math.round((cur.words - sw) / 200));
  $("#stats").innerHTML = `
    <div class="stat"><b>${fmtNum(cur.words)}</b><span>słów w źródle</span></div>
    <div class="stat"><b>${fmtNum(sw)}</b><span>słów w streszczeniu</span></div>
    <div class="stat hl"><b>${ratio}%</b><span>krócej</span></div>
    <div class="stat hl"><b>${saved < 1 ? "<1" : saved} min</b><span>zaoszczędzone</span></div>`;
  $("#stats").hidden = false;
  $("#source-text").textContent = cur.sourceText.length > 200000
    ? cur.sourceText.slice(0, 200000) + "\n\n[…obcięto podgląd…]" : cur.sourceText;
  $("#source-preview").hidden = !cur.sourceText;
  $("#chat-card").hidden = !cur.sourceText;
  renderChat();
}

btn.addEventListener("click", () => runSummary(false));
$("#btn-regen").addEventListener("click", () => {
  if (state.current?.sourceText) runSummary(true);
  else toast("Brak tekstu źródłowego do ponownego streszczenia");
});
document.addEventListener("keydown", (e) => {
  if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.target.closest("#chat-form")) { e.preventDefault(); runSummary(false); }
  if (e.key === "Escape") closeDrawer();
});

/* ============================================================ akcje wyniku */
$("#btn-copy").addEventListener("click", async () => {
  if (!state.current?.summary) return;
  await navigator.clipboard.writeText(state.current.summary);
  toast("Skopiowano do schowka ✓");
});
$("#btn-download").addEventListener("click", (e) => { e.stopPropagation(); $("#download-menu").hidden = !$("#download-menu").hidden; });
document.addEventListener("click", () => ($("#download-menu").hidden = true));
$("#download-menu").addEventListener("click", (e) => {
  const fmt = e.target.dataset.fmt;
  const cur = state.current;
  if (!fmt || !cur?.summary) return;
  if (fmt === "print") return window.print();
  const name = (cur.title || "streszczenie").replace(/[\\/:*?"<>|]+/g, "").slice(0, 60).trim() || "streszczenie";
  let blob;
  if (fmt === "md") blob = new Blob([`# ${cur.title}\n\n${cur.summary}\n`], { type: "text/markdown" });
  else if (fmt === "txt") blob = new Blob([`${cur.title}\n\n${plain(cur.summary)}\n`], { type: "text/plain" });
  else blob = new Blob([`<!doctype html><html lang="pl"><meta charset="utf-8"><title>${esc(cur.title)}</title>
<style>body{font:16px/1.7 system-ui,sans-serif;max-width:760px;margin:40px auto;padding:0 20px;color:#1e293b}
h1{letter-spacing:-.02em}blockquote{border-left:3px solid #6366f1;margin:0;padding:4px 14px;background:#eef2ff}
table{border-collapse:collapse}td,th{border:1px solid #cbd5e1;padding:6px 10px}code{background:#f1f5f9;padding:1px 5px;border-radius:4px}</style>
<h1>${esc(cur.title)}</h1>${markdown(cur.summary).replace(/<details class="answer"><summary>.*?<\/summary>|<\/details>/g, "")}</html>`], { type: "text/html" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = `${name}.${fmt}`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
});

/* ============================================================ czat */
function renderChat() {
  const cur = state.current;
  $("#chat-log").innerHTML = (cur?.chat || []).map((m) =>
    m.role === "user" ? `<div class="msg user">${esc(m.text)}</div>` : `<div class="msg assistant markdown">${markdown(m.text)}</div>`).join("");
  $("#suggestions").hidden = !!cur?.chat?.length;
  $("#chat-log").scrollTop = 1e9;
}
async function sendQuestion(q) {
  const cur = state.current;
  if (!q || !cur || state.chatBusy) return;
  state.chatBusy = true;
  $(".send-btn").disabled = true;
  const history = cur.chat.slice();
  cur.chat.push({ role: "user", text: q });
  renderChat();
  const bubble = document.createElement("div");
  bubble.className = "msg assistant markdown cursor";
  $("#chat-log").appendChild(bubble);
  let answer = "";
  try {
    await streamPost("/api/ask", {
      question: q, source: cur.sourceText, summary: cur.summary, history, language: cur.options.language,
    }, {
      delta: (d) => { answer += d.text; bubble.innerHTML = markdown(answer); $("#chat-log").scrollTop = 1e9; },
    });
    cur.chat.push({ role: "assistant", text: answer });
    saveToHistory(cur);
  } catch (err) {
    cur.chat.pop();
    bubble.innerHTML = `<div class="error-box">⚠️ ${esc(err.message)}</div>`;
    bubble.classList.remove("cursor");
    state.chatBusy = false;
    $(".send-btn").disabled = false;
    return;
  }
  state.chatBusy = false;
  $(".send-btn").disabled = false;
  renderChat();
}
$("#chat-form").addEventListener("submit", (e) => {
  e.preventDefault();
  const q = $("#chat-input").value.trim();
  $("#chat-input").value = "";
  sendQuestion(q);
});
$("#suggestions").addEventListener("click", (e) => { if (e.target.tagName === "BUTTON") sendQuestion(e.target.textContent); });
$("#btn-chat-clear").addEventListener("click", () => { if (state.current) { state.current.chat = []; renderChat(); saveToHistory(state.current); } });

/* ============================================================ historia */
const HKEY = "history";
const loadHistory = () => { try { return JSON.parse(localStorage.getItem(HKEY) || "[]"); } catch { return []; } };
function saveToHistory(cur) {
  let list = loadHistory().filter((h) => h.id !== cur.id);
  list.unshift({ ...cur, sourceText: cur.sourceText.slice(0, 150000) });
  list = list.slice(0, 30);
  for (;;) {
    try { localStorage.setItem(HKEY, JSON.stringify(list)); break; }
    catch {
      if (list.length > 1) list.pop();                     // brak miejsca – usuń najstarsze
      else { list[0].sourceText = ""; try { localStorage.setItem(HKEY, JSON.stringify(list)); } catch {} break; }
    }
  }
  renderHistory();
}
function renderHistory() {
  const q = $("#history-search").value.trim().toLowerCase();
  const list = loadHistory().filter((h) => !q || (h.title + h.summary).toLowerCase().includes(q));
  $("#history-list").innerHTML = list.length ? list.map((h) => `
    <li data-id="${h.id}">
      <b>${esc(h.title)}</b>
      <p>${esc(plain(h.summary).slice(0, 180))}</p>
      <div class="meta">${new Date(h.date).toLocaleString("pl-PL", { dateStyle: "medium", timeStyle: "short" })} · ${esc(state.config?.styles[h.options?.style] || "")}${h.chat?.length ? ` · 💬 ${h.chat.length / 2 | 0}` : ""}</div>
      <button class="del" data-del="${h.id}" title="Usuń">×</button>
    </li>`).join("") : `<li class="history-empty">${q ? "Brak wyników" : "Tu pojawią się Twoje streszczenia"}</li>`;
}
$("#history-search").addEventListener("input", renderHistory);
$("#history-list").addEventListener("click", (e) => {
  const del = e.target.closest("[data-del]");
  if (del) {
    localStorage.setItem(HKEY, JSON.stringify(loadHistory().filter((h) => h.id !== del.dataset.del)));
    renderHistory();
    return;
  }
  const li = e.target.closest("li[data-id]");
  if (!li) return;
  const h = loadHistory().find((x) => x.id === li.dataset.id);
  if (!h || state.busy) return;
  state.current = h;
  $("#empty-state").hidden = true;
  $("#result").hidden = false;
  $("#progress").hidden = true;
  summaryEl.innerHTML = markdown(h.summary);
  finishResult(h);
  closeDrawer();
  $("#result-card").scrollIntoView({ behavior: "smooth", block: "start" });
});
$("#btn-history-clear").addEventListener("click", () => {
  if (confirm("Usunąć całą historię streszczeń?")) { localStorage.removeItem(HKEY); renderHistory(); }
});
function openDrawer() { renderHistory(); $("#drawer").classList.add("open"); $("#scrim").hidden = false; $("#history-search").focus(); }
function closeDrawer() { $("#drawer").classList.remove("open"); $("#scrim").hidden = true; }
$("#btn-history").addEventListener("click", openDrawer);
$("#btn-drawer-close").addEventListener("click", closeDrawer);
$("#scrim").addEventListener("click", closeDrawer);

/* ============================================================ motyw i ustawienia */
$("#btn-theme").addEventListener("click", () => {
  const t = document.documentElement.dataset.theme === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = t;
  localStorage.setItem("theme", t);
});
function openSettings() {
  const has = state.config?.hasServerKey;
  const own = localStorage.getItem("apiKey");
  $("#key-status").textContent = own ? "✓ Używasz własnego klucza zapisanego w przeglądarce."
    : has ? "✓ Serwer ma skonfigurowany klucz (.env) – nie musisz nic wpisywać."
    : "Serwer nie ma klucza – wpisz swój, żeby korzystać z aplikacji.";
  $("#api-key").value = own || "";
  $("#settings").showModal();
}
$("#btn-settings").addEventListener("click", openSettings);
$("#settings").addEventListener("close", () => {
  if ($("#settings").returnValue !== "save") return;
  const v = $("#api-key").value.trim();
  if (v) localStorage.setItem("apiKey", v); else localStorage.removeItem("apiKey");
  toast(v ? "Zapisano klucz 🔑" : "Usunięto własny klucz");
});

/* ============================================================ przykład */
const SAMPLE = `Sen to nie strata czasu, lecz jeden z najważniejszych procesów regenerujących organizm. Badania prowadzone w ostatnich dekadach pokazują, że podczas snu mózg porządkuje informacje zebrane w ciągu dnia, przenosząc część z nich z pamięci krótkotrwałej do długotrwałej. Dlatego nauka tuż przed snem i wyspanie się przed egzaminem dają lepsze efekty niż zarwana noc spędzona nad notatkami.

Sen dzieli się na cykle trwające około 90 minut. Każdy cykl składa się z fazy NREM, w której ciało się regeneruje, a mózg wytwarza wolne fale, oraz fazy REM, kiedy pojawiają się najbardziej wyraziste marzenia senne. Faza głębokiego snu NREM dominuje w pierwszej połowie nocy, a faza REM – nad ranem. Skracanie snu o godzinę czy dwie odbiera więc nieproporcjonalnie dużo snu REM, który jest ważny dla regulacji emocji i kreatywności.

W 2013 roku naukowcy z Uniwersytetu w Rochester opisali tzw. układ glimfatyczny – system, który podczas snu wypłukuje z mózgu produkty przemiany materii, w tym beta-amyloid kojarzony z chorobą Alzheimera. W czasie snu przestrzenie między komórkami nerwowymi powiększają się nawet o 60 procent, co ułatwia ten proces.

Niedobór snu ma wymierne skutki. Osoby śpiące regularnie krócej niż sześć godzin częściej chorują na infekcje, mają wyższe ryzyko otyłości, cukrzycy typu 2 i chorób serca. Spada też koncentracja: po 17–19 godzinach czuwania sprawność psychomotoryczna jest porównywalna z tą przy 0,5 promila alkoholu we krwi.

Eksperci zalecają dorosłym 7–9 godzin snu. Pomagają w tym stałe pory zasypiania i wstawania, ograniczenie kofeiny po południu, chłodna i ciemna sypialnia oraz odłożenie telefonu na co najmniej pół godziny przed snem, ponieważ niebieskie światło ekranów hamuje wydzielanie melatoniny.`;

updateTextStats();
init();
