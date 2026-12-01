/* Kitaplık — Yandex Disk'teki PDF arşivini gezme ve okuma */
'use strict';

const API = 'https://cloud-api.yandex.net/v1/disk/public/resources';
const BOOK_CACHE = 'kitaplik-books-v1';
const $ = (s) => document.querySelector(s);

pdfjsLib.GlobalWorkerOptions.workerSrc = 'vendor/pdfjs/pdf.worker.min.js';
const PDFJS_CDN = 'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/';

/* ---------- küçük yardımcılar ---------- */
const store = {
  get(k, d) { try { const v = localStorage.getItem(k); return v == null ? d : JSON.parse(v); } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch { /* dolu veya kapalı */ } },
  del(k) { try { localStorage.removeItem(k); } catch {} },
};
const fold = (s) => s.toLocaleLowerCase('tr').normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/ı/g, 'i');
const nf = new Intl.NumberFormat('tr-TR');
const fmtSize = (b) => b >= 1e9 ? (b / 1e9).toLocaleString('tr-TR', { maximumFractionDigits: 1 }) + ' GB'
  : b >= 1e6 ? Math.max(1, Math.round(b / 1e6)) + ' MB' : Math.max(1, Math.round(b / 1e3)) + ' KB';
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (k === 'class') el.className = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else if (k === 'style') el.style.cssText = v;
    else if (v != null) el.setAttribute(k, v);
  }
  for (const c of kids.flat()) if (c != null && c !== false) el.append(c.nodeType ? c : String(c));
  return el;
}
function hashHue(s) { let x = 0; for (const c of s) x = (x * 31 + c.charCodeAt(0)) | 0; return Math.abs(x); }
const SPINES = ['#2F5D50', '#5B3A4B', '#3A4E6B', '#6B4E2E', '#4A5A35', '#5E3B32', '#2E5566', '#584A6E', '#6A5530', '#38534A'];
const spineColor = (s) => SPINES[hashHue(s) % SPINES.length];

/* ---------- katalog ---------- */
const lib = { books: [], collections: [], byPath: new Map(), date: '', publicKey: '' };

async function loadCatalog() {
  const res = await fetch('catalog.json', { cache: 'no-cache' });
  if (!res.ok) throw new Error('Katalog açılamadı');
  const data = await res.json();
  lib.date = data.generated; lib.publicKey = data.publicKey;
  const collMap = new Map();
  data.files.forEach(([path, size], i) => {
    const [collRaw, authorRaw, fileRaw] = path.slice(1).split('/');
    const coll = collRaw.normalize('NFC'), author = authorRaw.normalize('NFC');
    let title = fileRaw.normalize('NFC').replace(/\.pdf$/i, '');
    if (title.startsWith(author + ' - ')) title = title.slice(author.length + 3);
    if (!collMap.has(coll)) collMap.set(coll, { name: coll, short: coll.replace(/\s*Koleksiyonu$/, ''), authors: new Map(), size: 0, count: 0, idx: collMap.size });
    const c = collMap.get(coll);
    if (!c.authors.has(author)) c.authors.set(author, { name: author, books: [], coll: c, idx: c.authors.size });
    const a = c.authors.get(author);
    const book = { i, path, size, title, author, coll: c, key: fold(title + ' ' + author) };
    a.books.push(book); c.size += size; c.count++;
    lib.books.push(book); lib.byPath.set(path, book);
  });
  const tr = new Intl.Collator('tr', { sensitivity: 'base', numeric: true });
  lib.collections = [...collMap.values()].map((c) => ({ ...c, authors: [...c.authors.values()].sort((x, y) => tr.compare(x.name, y.name)) }));
  lib.collections.forEach((c) => c.authors.forEach((a, idx) => {
    a.coll = c; a.idx = idx;
    a.books.sort((x, y) => tr.compare(x.title, y.title)).forEach((b) => (b.coll = c));
  }));
}

/* ---------- okuma ilerlemesi ve indirilenler ---------- */
const progress = store.get('progress', {});          // path -> {p, n, t}
let cacheMeta = store.get('cacheMeta', {});           // path -> {size, t}
const saveProgress = () => store.set('progress', progress);
const saveMeta = () => store.set('cacheMeta', cacheMeta);
const cacheKey = (path) => new URL('_book/' + encodeURIComponent(path), location.href).href;
const thumbKey = (path) => 'thumb:' + path;
const cacheLimit = () => store.get('cacheLimitGB', 2) * 1e9;

async function cachedBlob(path) {
  try {
    const c = await caches.open(BOOK_CACHE);
    const r = await c.match(cacheKey(path));
    return r ? await r.blob() : null;
  } catch { return null; }
}
async function putCache(path, blob) {
  try {
    const c = await caches.open(BOOK_CACHE);
    await evict(blob.size);
    await c.put(cacheKey(path), new Response(blob, { headers: { 'content-type': 'application/pdf' } }));
    cacheMeta[path] = { size: blob.size, t: Date.now() }; saveMeta();
  } catch (e) { console.warn('Önbelleğe yazılamadı', e); }
}
async function evict(incoming = 0) {
  const c = await caches.open(BOOK_CACHE);
  let entries = Object.entries(cacheMeta).sort((a, b) => a[1].t - b[1].t);
  let total = entries.reduce((s, [, m]) => s + m.size, 0) + incoming;
  while (total > cacheLimit() && entries.length) {
    const [p, m] = entries.shift();
    await c.delete(cacheKey(p)); delete cacheMeta[p]; total -= m.size;
  }
  saveMeta();
}

/* ---------- Yandex'ten indirme ---------- */
async function downloadHref(path) {
  const u = new URL(API + '/download');
  u.searchParams.set('public_key', lib.publicKey);
  u.searchParams.set('path', path);
  const r = await fetch(u, { referrerPolicy: 'no-referrer' });
  const j = await r.json().catch(() => ({}));
  if (!r.ok || !j.href) {
    if (j.error === 'DiskResourceDownloadLimitExceededError')
      throw new Error('Yandex bu bağlantının günlük indirme sınırının dolduğunu söylüyor. Birkaç saat sonra tekrar dene.');
    if (j.error === 'DiskNotFoundError') throw new Error('Bu kitap Yandex Disk\'te artık bulunamıyor. Taşınmış veya silinmiş olabilir.');
    throw new Error('Yandex indirme bağlantısını vermedi (' + (j.error || r.status) + ').');
  }
  return j.href;
}

async function fetchBook(book, onProgress, signal) {
  const href = await downloadHref(book.path);
  // Yandex başka sitelerden gelen Referer'ı görünce indirmeyi 403 ile reddediyor
  const res = await fetch(href, { signal, referrerPolicy: 'no-referrer' });
  if (!res.ok) throw new Error('Dosya indirilemedi (HTTP ' + res.status + ').');
  const total = +res.headers.get('content-length') || book.size;
  if (!res.body) { const b = await res.blob(); onProgress(total, total); return b; }
  const reader = res.body.getReader(); const chunks = []; let got = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value); got += value.length; onProgress(got, total);
  }
  return new Blob(chunks, { type: 'application/pdf' });
}

/* ================= KÜTÜPHANE GÖRÜNÜMÜ ================= */
const content = $('#content');
const searchInput = $('#search');
let view = { name: 'home' };

function cover(book) {
  const el = h('div', { class: 'cover', style: `--spine:${spineColor(book.author)}`, 'aria-hidden': 'true' });
  const thumb = store.get(thumbKey(book.path), null);
  if (thumb) el.append(h('img', { src: thumb, alt: '' }));
  else el.append(h('span', { class: 'ct' }, book.title), h('span', { class: 'ca' }, book.author));
  return el;
}

function bookRow(book, query) {
  const pr = progress[book.path];
  const titleEl = h('div', { class: 'bt' });
  if (query) titleEl.innerHTML = highlight(book.title, query); else titleEl.textContent = book.title;
  const meta = [];
  if (pr) meta.push(h('span', { class: 'chip brass' }, `s. ${pr.p}/${pr.n}`));
  if (cacheMeta[book.path]) meta.push(h('span', { class: 'chip' }, 'Cihazda'));
  meta.push(h('div', {}, fmtSize(book.size)));
  return h('button', { class: 'book-row', onclick: () => openBook(book) },
    smallCover(book),
    h('div', { style: 'min-width:0' }, titleEl, h('div', { class: 'ba' }, `${book.author} · ${book.coll.short}`)),
    h('div', { class: 'bm' }, meta.length > 1 ? h('div', { style: 'display:flex;gap:6px;justify-content:flex-end;flex-wrap:wrap;margin-bottom:3px' }, meta.slice(0, -1)) : null, meta.at(-1)));
}
function smallCover(book) {
  const el = h('div', { class: 'cover', style: `--spine:${spineColor(book.author)}`, 'aria-hidden': 'true' });
  const thumb = store.get(thumbKey(book.path), null);
  if (thumb) el.append(h('img', { src: thumb, alt: '' }));
  else el.dataset.i = book.title.charAt(0).toLocaleUpperCase('tr');
  return el;
}
function highlight(text, query) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  const f = fold(text);
  if (f.length !== text.length) return esc(text);
  const marks = new Array(text.length).fill(false);
  for (const w of words) { let i = f.indexOf(w); while (i >= 0) { for (let k = i; k < i + w.length; k++) marks[k] = true; i = f.indexOf(w, i + 1); } }
  let out = '', open = false;
  for (let i = 0; i < text.length; i++) {
    if (marks[i] && !open) { out += '<mark>'; open = true; }
    if (!marks[i] && open) { out += '</mark>'; open = false; }
    out += esc(text[i]);
  }
  return out + (open ? '</mark>' : '');
}

function renderHome() {
  content.replaceChildren();
  const recent = Object.entries(progress).sort((a, b) => b[1].t - a[1].t)
    .map(([p, pr]) => ({ book: lib.byPath.get(p), pr })).filter((x) => x.book).slice(0, 20);
  if (recent.length) {
    content.append(h('section', {},
      h('h2', { class: 'section-h' }, 'Okumaya devam et'),
      h('div', { class: 'shelf' }, recent.map(({ book, pr }) =>
        h('button', { class: 'shelf-item', onclick: () => openBook(book) },
          cover(book),
          h('div', { class: 't' }, book.title),
          h('div', { class: 'prog' }, h('i', { style: `width:${Math.round(100 * pr.p / pr.n)}%` })),
          h('div', { class: 'm' }, `${pr.p} / ${pr.n}. sayfa`))))));
  }
  content.append(h('section', {},
    h('h2', { class: 'section-h' }, 'Koleksiyonlar', h('span', {}, 'yazarlar ada göre sıralı')),
    h('div', { class: 'drawers' }, lib.collections.map((c) =>
      h('button', { class: 'drawer', onclick: () => go({ name: 'coll', c: c.idx }) },
        h('span', { class: 'label' }, c.short),
        h('span', { class: 'pull' }),
        h('span', { class: 'meta' }, `${nf.format(c.authors.length)} yazar · ${nf.format(c.count)} kitap`),
        h('span', { class: 'meta' }, fmtSize(c.size)))))));
}

function renderCollection(c) {
  content.replaceChildren();
  const letters = new Map();
  for (const a of c.authors) {
    const L = a.name.charAt(0).toLocaleUpperCase('tr').replace('Â', 'A').replace('Î', 'İ').replace('Û', 'U');
    if (!letters.has(L)) letters.set(L, []);
    letters.get(L).push(a);
  }
  const grid = h('div', { class: 'authors' });
  for (const [L, list] of letters) {
    grid.append(h('h3', { class: 'letter-h', id: 'L-' + hashHue(L) }, L));
    for (const a of list) grid.append(h('button', { class: 'author-row', onclick: () => go({ name: 'author', c: c.idx, a: a.idx }) },
      h('span', { class: 'an' }, a.name), h('span', { class: 'ac' }, a.books.length)));
  }
  content.append(
    h('div', {},
      h('nav', { class: 'crumb' }, h('button', { onclick: () => go({ name: 'home' }) }, 'Kitaplık'), '›'),
      h('h2', { class: 'page-h' }, c.name),
      h('p', { class: 'page-sub' }, `${nf.format(c.authors.length)} yazar · ${nf.format(c.count)} kitap · ${fmtSize(c.size)}`)),
    h('nav', { class: 'letter-nav', 'aria-label': 'Harfe atla' }, [...letters.keys()].map((L) =>
      h('button', { onclick: () => document.getElementById('L-' + hashHue(L)).scrollIntoView({ behavior: 'smooth' }) }, L))),
    grid);
}

function renderAuthor(c, a) {
  content.replaceChildren(
    h('div', {},
      h('nav', { class: 'crumb' },
        h('button', { onclick: () => go({ name: 'home' }) }, 'Kitaplık'), '›',
        h('button', { onclick: () => go({ name: 'coll', c: c.idx }) }, c.short), '›'),
      h('h2', { class: 'page-h' }, a.name),
      h('p', { class: 'page-sub' }, `${a.books.length} kitap · ${fmtSize(a.books.reduce((s, b) => s + b.size, 0))}`)),
    h('div', { class: 'books' }, a.books.map((b) => bookRow(b))));
}

function renderSearch(q) {
  const words = fold(q).split(/\s+/).filter(Boolean);
  const hits = [];
  for (const b of lib.books) if (words.every((w) => b.key.includes(w))) { hits.push(b); if (hits.length > 300) break; }
  // yazar eşleşmeleri
  const authorHits = [];
  for (const c of lib.collections) for (const a of c.authors) if (words.every((w) => fold(a.name).includes(w))) authorHits.push(a);
  content.replaceChildren();
  if (authorHits.length) content.append(h('section', {},
    h('h2', { class: 'section-h' }, 'Yazarlar', h('b', {}, authorHits.length)),
    h('div', { class: 'authors' }, authorHits.slice(0, 30).map((a) =>
      h('button', { class: 'author-row', onclick: () => go({ name: 'author', c: a.coll.idx, a: a.idx }) },
        h('span', { class: 'an' }, a.name), h('span', { class: 'ac' }, `${a.books.length} kitap`))))));
  content.append(h('section', {},
    h('h2', { class: 'section-h' }, 'Kitaplar', h('b', {}, hits.length > 300 ? '300+' : hits.length)),
    hits.length ? h('div', { class: 'books' }, hits.slice(0, 300).map((b) => bookRow(b, q)))
      : h('p', { class: 'empty' }, `“${q}” ile eşleşen kitap yok. Yazımı kontrol et ya da tek kelimeyle dene.`)));
}

function renderLibrary() {
  const q = searchInput.value.trim();
  if (q) return renderSearch(q);
  if (view.name === 'coll') return renderCollection(lib.collections[view.c]);
  if (view.name === 'author') { const c = lib.collections[view.c]; return renderAuthor(c, c.authors[view.a]); }
  renderHome();
}

/* ---------- yönlendirme (#) ---------- */
function viewToHash(v) {
  if (v.name === 'coll') return '#k' + v.c;
  if (v.name === 'author') return `#k${v.c}-y${v.a}`;
  if (v.name === 'read') return '#oku-' + v.i;
  return '#';
}
function hashToView() {
  const s = location.hash;
  let m;
  if ((m = s.match(/^#oku-(\d+)$/)) && lib.books[+m[1]]) return { name: 'read', i: +m[1] };
  if ((m = s.match(/^#k(\d+)-y(\d+)$/)) && lib.collections[+m[1]]?.authors[+m[2]]) return { name: 'author', c: +m[1], a: +m[2] };
  if ((m = s.match(/^#k(\d+)$/)) && lib.collections[+m[1]]) return { name: 'coll', c: +m[1] };
  return { name: 'home' };
}
function go(v) {
  const hash = viewToHash(v);
  if (location.hash !== hash && !(hash === '#' && !location.hash)) location.hash = hash; else applyView(v);
}
function applyView(v) {
  const wasReading = view.name === 'read';
  view = v;
  if (v.name === 'read') { $('#library').hidden = false; startReader(lib.books[v.i]); return; }
  if (wasReading) closeReader();
  if (searchInput.value && v.name !== 'home') searchInput.value = '';
  renderLibrary();
  if (!wasReading) window.scrollTo(0, 0);
}
window.addEventListener('hashchange', () => applyView(hashToView()));

let searchTimer;
searchInput.addEventListener('input', () => { clearTimeout(searchTimer); searchTimer = setTimeout(renderLibrary, 120); });

let openedInApp = false;
function openBook(book) { openedInApp = true; go({ name: 'read', i: book.i }); }

/* ================= OKUYUCU ================= */
const R = {
  el: $('#reader'), vp: $('#viewport'), pages: $('#pages'), spread: $('#spread'),
  book: null, pdf: null, url: null, n: 0, page: 1,
  sizes: [],            // her sayfanın en/boy oranı (h/w)
  boxes: [],            // kaydırma düzenindeki sayfa kutuları
  rendered: new Map(),  // sayfa no -> {canvas, task}
  observer: null, abort: null, loadingTask: null,
  prefs: Object.assign({ mode: 'scroll', theme: 'normal', zoom: 1, spread: true, rtl: false }, store.get('readerPrefs', {})),
};
const savePrefs = () => store.set('readerPrefs', R.prefs);
const bookPrefs = (b) => store.get('bookPrefs', {})[b.path] || {};
function setBookPref(k, v) { const all = store.get('bookPrefs', {}); (all[R.book.path] ||= {})[k] = v; store.set('bookPrefs', all); }

const ICONS = {
  scroll: '<svg viewBox="0 0 24 24"><rect x="6" y="3" width="12" height="7" rx="1"/><rect x="6" y="14" width="12" height="7" rx="1"/></svg>',
  page: '<svg viewBox="0 0 24 24"><rect x="3" y="5" width="8" height="14" rx="1"/><rect x="13" y="5" width="8" height="14" rx="1"/></svg>',
  normal: '<svg viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6l1.4 1.4M17 17l1.4 1.4M5.6 18.4 7 17M17 7l1.4-1.4"/></svg>',
  sepia: '<svg viewBox="0 0 24 24"><path d="M5 4h11a3 3 0 0 1 3 3v13H8a3 3 0 0 1-3-3z"/><path d="M5 17a3 3 0 0 1 3-3h11"/></svg>',
  night: '<svg viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 1 1 9.5 4a6.5 6.5 0 0 0 10.5 10.5z"/></svg>',
};
const THEME_NAMES = { normal: 'Sayfa rengi: normal', sepia: 'Sayfa rengi: sepya', night: 'Sayfa rengi: gece' };

function syncChrome() {
  const p = R.prefs;
  $('#r-mode').innerHTML = p.mode === 'scroll' ? ICONS.page : ICONS.scroll;
  $('#r-mode').setAttribute('aria-label', p.mode === 'scroll' ? 'Sayfa sayfa oku' : 'Kaydırarak oku');
  $('#r-mode').title = $('#r-mode').getAttribute('aria-label');
  $('#r-theme').innerHTML = ICONS[p.theme];
  $('#r-theme').title = THEME_NAMES[p.theme];
  R.el.classList.toggle('sepia', p.theme === 'sepia');
  R.el.classList.toggle('night', p.theme === 'night');
  $('#z-reset').textContent = Math.round(p.zoom * 100) + '%';
  $('#opt-spread').checked = p.spread; $('#opt-rtl').checked = p.rtl;
  $('#row-spread').hidden = $('#row-rtl').hidden = p.mode !== 'page';
  $('#r-slider').style.direction = p.mode === 'page' && p.rtl ? 'rtl' : 'ltr';
}

async function startReader(book) {
  if (R.book === book && R.pdf) return;
  await closeReader(true);
  R.book = book;
  const syncing = sync.token ? Promise.race([syncNow(), new Promise((r) => setTimeout(r, 3000))]) : null;
  const bp = bookPrefs(book);
  if (bp.rtl != null) R.prefs.rtl = bp.rtl;
  if (bp.mode) R.prefs.mode = bp.mode;
  R.el.hidden = false; R.el.classList.remove('chrome-off');
  document.title = book.title + ' · Kitaplık';
  $('#r-title').textContent = book.title;
  $('#r-author').textContent = book.author;
  $('#r-menu').hidden = true;
  R.pages.replaceChildren(); R.spread.replaceChildren();
  syncChrome();

  const loader = $('#loader');
  loader.hidden = false; loader.classList.remove('error');
  $('#ld-title').textContent = book.title;
  $('#ld-bar').style.width = '0';
  $('#ld-cancel').textContent = 'Vazgeç';

  try {
    let blob = await cachedBlob(book.path);
    if (blob) {
      $('#ld-text').textContent = 'Cihazdan açılıyor…';
      cacheMeta[book.path] = { size: blob.size, t: Date.now() }; saveMeta();
    } else {
      $('#ld-text').textContent = `Yandex'ten bağlantı alınıyor… (${fmtSize(book.size)})`;
      R.abort = new AbortController();
      blob = await fetchBook(book, (got, total) => {
        $('#ld-bar').style.width = (100 * got / total).toFixed(1) + '%';
        $('#ld-text').textContent = `${fmtSize(got)} / ${fmtSize(total)} indirildi`;
      }, R.abort.signal);
      R.abort = null;
      if (R.book !== book) return;
      putCache(book.path, blob);
    }
    $('#ld-text').textContent = 'Sayfalar hazırlanıyor…';
    R.url = URL.createObjectURL(blob);
    R.loadingTask = pdfjsLib.getDocument({
      url: R.url, cMapUrl: PDFJS_CDN + 'cmaps/', cMapPacked: true,
      standardFontDataUrl: PDFJS_CDN + 'standard_fonts/', isEvalSupported: false,
    });
    const pdf = await R.loadingTask.promise;
    if (R.book !== book) { pdf.destroy(); return; }
    R.pdf = pdf; R.n = pdf.numPages;
    const first = await pdf.getPage(1);
    const vp1 = first.getViewport({ scale: 1 });
    R.sizes = new Array(R.n).fill(vp1.height / vp1.width);
    if (syncing) { $('#ld-text').textContent = 'Kaldığın yer kontrol ediliyor…'; await syncing; }
    if (R.book !== book) return;
    const pr = progress[book.path];
    R.page = pr ? Math.min(pr.p, R.n) : 1;
    $('#r-slider').max = R.n;
    $('#goto').max = R.n;
    loader.hidden = true;
    layout();
    if (!pr || !store.get(thumbKey(book.path), null)) makeThumb(first, book);
    // İlk açılış: rafa ekle, ama "f" (henüz sayfa çevrilmedi) işaretiyle; eşitlemede başka cihazın gerçek ilerlemesini ezmesin
    if (!pr) { progress[book.path] = { p: R.page, n: R.n, t: Date.now(), f: 1 }; saveProgress(); }
  } catch (e) {
    if (e.name === 'AbortError') return;
    console.error(e);
    loader.classList.add('error');
    $('#ld-text').textContent = e.message || 'Kitap açılamadı.';
    $('#ld-cancel').textContent = 'Kitaplığa dön';
  }
}

async function closeReader(keepVisible) {
  if (R.abort) { R.abort.abort(); R.abort = null; }
  teardownPages();
  if (R.loadingTask) { try { await R.loadingTask.destroy(); } catch {} R.loadingTask = null; }
  if (R.url) { URL.revokeObjectURL(R.url); R.url = null; }
  R.pdf = null; R.book = null; R.n = 0;
  if (!keepVisible) { R.el.hidden = true; document.title = 'Kitaplık'; }
}

function teardownPages() {
  if (R.observer) { R.observer.disconnect(); R.observer = null; }
  for (const [, r] of R.rendered) { r.task?.cancel(); releaseCanvas(r.canvas); }
  R.rendered.clear();
  R.pages.replaceChildren(); R.spread.replaceChildren(); R.boxes = [];
}
function releaseCanvas(c) { if (c) { c.width = 0; c.height = 0; c.remove(); } }

function layout() {
  if (!R.pdf) return;
  teardownPages();
  const scroll = R.prefs.mode === 'scroll';
  R.pages.hidden = !scroll; R.spread.hidden = scroll;
  syncChrome();
  if (scroll) layoutScroll(); else showSpread();
  updatePageLabel();
}

/* --- kaydırma düzeni --- */
function baseWidth() {
  const w = R.vp.clientWidth;
  return Math.min(w - (w > 700 ? 48 : 12), 920) * R.prefs.zoom;
}
function layoutScroll() {
  const W = baseWidth();
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= R.n; i++) {
    const box = h('div', { class: 'page', 'data-p': i, style: `width:${W}px;height:${W * R.sizes[i - 1]}px` },
      h('span', { class: 'pn' }, i));
    R.boxes.push(box); frag.append(box);
  }
  R.pages.append(frag);
  R.observer = new IntersectionObserver((entries) => {
    for (const en of entries) {
      const p = +en.target.dataset.p;
      if (en.isIntersecting) renderInto(p, en.target, W);
      else { const r = R.rendered.get(p); if (r) { r.task?.cancel(); releaseCanvas(r.canvas); R.rendered.delete(p); } }
    }
  }, { root: R.vp, rootMargin: '120% 0px' });
  R.boxes.forEach((b) => R.observer.observe(b));
  scrollToPage(R.page, false);
}
function scrollToPage(p, smooth) {
  const box = R.boxes[p - 1];
  if (box) R.vp.scrollTo({ top: box.offsetTop - (R.el.classList.contains('chrome-off') ? 8 : 60), behavior: smooth ? 'smooth' : 'auto' });
}
async function renderInto(p, box, cssW) {
  if (R.rendered.has(p) || !R.pdf) return;
  const entry = { canvas: null, task: null };
  R.rendered.set(p, entry);
  try {
    const page = await R.pdf.getPage(p);
    if (R.rendered.get(p) !== entry) return;
    const vp1 = page.getViewport({ scale: 1 });
    const ratio = vp1.height / vp1.width;
    if (Math.abs(ratio - R.sizes[p - 1]) > 0.001 && box.classList.contains('page')) {
      const before = box.offsetHeight, above = box.offsetTop < R.vp.scrollTop;
      R.sizes[p - 1] = ratio; box.style.height = cssW * ratio + 'px';
      if (above) R.vp.scrollTop += box.offsetHeight - before;
    }
    const cssH = cssW * ratio;
    const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
    let scale = (cssW * dpr) / vp1.width;
    const maxPx = 9e6; // iOS tuval sınırının altında kal
    if (vp1.width * vp1.height * scale * scale > maxPx) scale = Math.sqrt(maxPx / (vp1.width * vp1.height));
    const vp = page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(vp.width); canvas.height = Math.floor(vp.height);
    canvas.style.width = cssW + 'px'; canvas.style.height = cssH + 'px';
    entry.canvas = canvas;
    entry.task = page.render({ canvasContext: canvas.getContext('2d', { alpha: false }), viewport: vp });
    await entry.task.promise;
    entry.task = null;
    if (R.rendered.get(p) === entry) box.append(canvas); else releaseCanvas(canvas);
  } catch (e) {
    if (e?.name !== 'RenderingCancelledException') console.warn('Sayfa çizilemedi', p, e);
    if (R.rendered.get(p) === entry) R.rendered.delete(p);
  }
}
let scrollRaf = 0;
R.vp.addEventListener('scroll', () => {
  if (R.prefs.mode !== 'scroll' || scrollRaf) return;
  scrollRaf = requestAnimationFrame(() => {
    scrollRaf = 0;
    const mid = R.vp.scrollTop + R.vp.clientHeight * 0.4;
    let lo = 0, hi = R.boxes.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (R.boxes[m].offsetTop <= mid) lo = m; else hi = m - 1; }
    const p = lo + 1;
    if (p !== R.page) { R.page = p; updatePageLabel(); savePositionSoon(); }
  });
}, { passive: true });

/* --- sayfa sayfa düzeni --- */
function useSpread() { return R.prefs.spread && R.vp.clientWidth >= 820 && R.vp.clientWidth > R.vp.clientHeight; }
function spreadPages(p) {
  if (!useSpread() || p === 1) return [p];
  const start = p % 2 === 0 ? p : p - 1; // kapak tek, sonra (2,3), (4,5)…
  return start + 1 <= R.n ? [start, start + 1] : [start];
}
async function showSpread() {
  const pages = spreadPages(R.page);
  R.page = pages[0];
  for (const [, r] of R.rendered) { r.task?.cancel(); releaseCanvas(r.canvas); }
  R.rendered.clear();
  const order = R.prefs.rtl ? [...pages].reverse() : pages;
  const availW = R.vp.clientWidth - 16, availH = R.vp.clientHeight - 16;
  const totalRatioW = pages.reduce((s, p) => s + 1 / R.sizes[p - 1], 0); // genişlik/yükseklik toplamı
  let hgt = Math.min(availH, availW / totalRatioW) * R.prefs.zoom;
  R.spread.replaceChildren();
  const token = {}; R.spreadToken = token;
  for (const p of order) {
    const w = hgt / R.sizes[p - 1];
    const box = h('div', { class: 'sheetpage', style: `width:${w}px;height:${hgt}px` });
    R.spread.append(box);
    renderInto(p, box, w);
  }
  R.vp.scrollTo(0, 0);
  updatePageLabel(); savePositionSoon();
  // komşu sayfaları önceden hazırla
  if (R.pdf) { const nx = pages.at(-1) + 1; if (nx <= R.n) R.pdf.getPage(nx).catch(() => {}); }
}
function turn(dir) { // dir: +1 ileri, -1 geri (okuma yönünde)
  if (R.prefs.mode === 'scroll') {
    R.vp.scrollBy({ top: dir * R.vp.clientHeight * 0.88, behavior: 'smooth' });
    return;
  }
  const cur = spreadPages(R.page);
  let next = dir > 0 ? cur.at(-1) + 1 : cur[0] - 1;
  if (next < 1 || next > R.n) return;
  if (dir < 0) next = spreadPages(next)[0];
  R.page = next; showSpread();
}
function gotoPage(p) {
  p = Math.max(1, Math.min(R.n, p | 0));
  R.page = p;
  if (R.prefs.mode === 'scroll') scrollToPage(p, false); else showSpread();
  updatePageLabel(); savePositionSoon();
}

function updatePageLabel() {
  if (!R.n) return;
  const shown = R.prefs.mode === 'page' ? spreadPages(R.page) : [R.page];
  $('#r-page').textContent = (shown.length > 1 ? `${shown[0]}–${shown[1]}` : shown[0]) + ' / ' + nf.format(R.n);
  $('#r-slider').value = R.page;
}
let posTimer;
function savePositionSoon() { clearTimeout(posTimer); posTimer = setTimeout(savePosition, 400); }
function savePosition() {
  if (!R.book || !R.n) return;
  const old = progress[R.book.path];
  if (old && old.p === R.page) return;   // sayfa değişmediyse zamanı oynatma
  progress[R.book.path] = { p: R.page, n: R.n, t: Date.now() };
  trimProgress();
  saveProgress();
  syncSoon();
}
function trimProgress() {
  const keys = Object.keys(progress);
  if (keys.length > 300) keys.sort((a, b) => progress[a].t - progress[b].t).slice(0, keys.length - 300).forEach((k) => delete progress[k]);
}
async function makeThumb(page, book) {
  try {
    const vp1 = page.getViewport({ scale: 1 });
    const vp = page.getViewport({ scale: 240 / vp1.width });
    const c = document.createElement('canvas');
    c.width = vp.width; c.height = vp.height;
    await page.render({ canvasContext: c.getContext('2d'), viewport: vp }).promise;
    store.set(thumbKey(book.path), c.toDataURL('image/jpeg', 0.7));
    releaseCanvas(c);
    // en fazla 60 kapak sakla
    const thumbs = Object.keys(localStorage).filter((k) => k.startsWith('thumb:'));
    if (thumbs.length > 60) thumbs.filter((k) => !progress[k.slice(6)]).slice(0, thumbs.length - 60).forEach((k) => store.del(k));
  } catch {}
}

/* --- okuyucu kontrolleri --- */
// Uygulama içinden açıldıysa geri git (önceki liste görünümü korunur), doğrudan linkle açıldıysa ana sayfaya dön
function leaveReader() { if (openedInApp) { openedInApp = false; history.back(); } else go({ name: 'home' }); }
$('#r-back').addEventListener('click', leaveReader);
$('#ld-cancel').addEventListener('click', leaveReader);
$('#r-mode').addEventListener('click', () => {
  R.prefs.mode = R.prefs.mode === 'scroll' ? 'page' : 'scroll'; savePrefs(); setBookPref('mode', R.prefs.mode); layout();
});
$('#r-theme').addEventListener('click', () => {
  const order = ['normal', 'sepia', 'night'];
  R.prefs.theme = order[(order.indexOf(R.prefs.theme) + 1) % 3]; savePrefs(); syncChrome();
});
$('#r-more').addEventListener('click', (e) => { e.stopPropagation(); $('#r-menu').hidden = !$('#r-menu').hidden; });
$('#r-menu').addEventListener('click', (e) => e.stopPropagation());
function setZoom(z) { R.prefs.zoom = Math.max(0.5, Math.min(3, Math.round(z * 10) / 10)); savePrefs(); layout(); }
$('#z-in').addEventListener('click', () => setZoom(R.prefs.zoom + 0.1));
$('#z-out').addEventListener('click', () => setZoom(R.prefs.zoom - 0.1));
$('#z-reset').addEventListener('click', () => setZoom(1));
$('#opt-spread').addEventListener('change', (e) => { R.prefs.spread = e.target.checked; savePrefs(); layout(); });
$('#opt-rtl').addEventListener('change', (e) => { R.prefs.rtl = e.target.checked; savePrefs(); setBookPref('rtl', R.prefs.rtl); layout(); });
$('#goto-form').addEventListener('submit', (e) => { e.preventDefault(); gotoPage(+$('#goto').value); $('#r-menu').hidden = true; });
$('#r-slider').addEventListener('input', (e) => {
  const p = +e.target.value;
  $('#r-page').textContent = p + ' / ' + nf.format(R.n);
});
$('#r-slider').addEventListener('change', (e) => gotoPage(+e.target.value));

// dokunma: kenarlar sayfa çevirir (sayfa düzeninde), orta araç çubuklarını açıp kapatır
let touchStart = null, lastPinch = 0;
R.vp.addEventListener('touchstart', (e) => {
  if (e.touches.length > 1) { lastPinch = Date.now(); touchStart = null; return; }
  touchStart = { x: e.touches[0].clientX, y: e.touches[0].clientY, t: Date.now() };
}, { passive: true });
R.vp.addEventListener('touchend', (e) => {
  if (!touchStart || R.prefs.mode !== 'page' || Date.now() - lastPinch < 400) return;
  if (R.vp.scrollWidth > R.vp.clientWidth + 4) return; // yakınlaştırılmışken kaydırmaya izin ver
  const t = e.changedTouches[0], dx = t.clientX - touchStart.x, dy = t.clientY - touchStart.y;
  if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5 && Date.now() - touchStart.t < 600) {
    const forward = dx < 0;
    turn((forward ? 1 : -1) * (R.prefs.rtl ? -1 : 1));
    touchStart = null; R.swiped = Date.now();
  }
}, { passive: true });
R.vp.addEventListener('click', (e) => {
  if (!$('#r-menu').hidden) { $('#r-menu').hidden = true; return; }
  if (R.swiped && Date.now() - R.swiped < 400) return;
  if (!R.pdf) return;
  const x = e.clientX / R.vp.clientWidth;
  if (R.prefs.mode === 'page' && (x < 0.28 || x > 0.72)) {
    const right = x > 0.72;
    turn((right ? 1 : -1) * (R.prefs.rtl ? -1 : 1));
    return;
  }
  R.el.classList.toggle('chrome-off');
});
document.addEventListener('click', () => { if (!$('#r-menu').hidden) $('#r-menu').hidden = true; });

document.addEventListener('keydown', (e) => {
  if (R.el.hidden || !R.pdf || e.target.matches('input, select')) return;
  const k = e.key;
  const rtl = R.prefs.mode === 'page' && R.prefs.rtl;
  if (k === 'ArrowRight') { e.preventDefault(); turn(rtl ? -1 : 1); }
  else if (k === 'ArrowLeft') { e.preventDefault(); turn(rtl ? 1 : -1); }
  else if (k === ' ' || k === 'PageDown') { e.preventDefault(); turn(e.shiftKey ? -1 : 1); }
  else if (k === 'PageUp') { e.preventDefault(); turn(-1); }
  else if ((k === 'ArrowDown' || k === 'ArrowUp') && R.prefs.mode === 'page') { e.preventDefault(); turn(k === 'ArrowDown' ? 1 : -1); }
  else if (k === '+' || k === '=') setZoom(R.prefs.zoom + 0.1);
  else if (k === '-') setZoom(R.prefs.zoom - 0.1);
  else if (k === '0') setZoom(1);
  else if (k === 'Home') gotoPage(1);
  else if (k === 'End') gotoPage(R.n);
  else if (k === 'Escape') { if (!$('#r-menu').hidden) $('#r-menu').hidden = true; else leaveReader(); }
});

let resizeTimer, lastW = 0, lastH = 0;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    if (R.el.hidden || !R.pdf) return;
    const w = R.vp.clientWidth, hh = R.vp.clientHeight;
    if (Math.abs(w - lastW) < 2 && (R.prefs.mode === 'scroll' || Math.abs(hh - lastH) < 2)) return;
    lastW = w; lastH = hh; layout();
  }, 200);
});
window.addEventListener('pagehide', () => { savePosition(); syncNow(true); });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) { savePosition(); syncNow(true); return; }
  // Uygulamaya geri dönüldü: başka cihazda okunanları çek (okurken sayfayı zıplatmaz)
  if (sync.token && Date.now() - sync.last > 20000) syncNow().then((ch) => { if (ch && R.el.hidden) renderLibrary(); });
});

/* ================= CİHAZLAR ARASI EŞİTLEME (GitHub Gist) ================= */
// Okuma ilerlemesi kullanıcının GitHub hesabındaki gizli bir gist'te durur. Anahtar sadece bu cihazda saklanır.
const SYNC_FILE = 'kitaplik-ilerleme.json';
const sync = { token: store.get('syncToken', ''), gist: store.get('syncGist', ''), last: store.get('syncLast', 0), busy: null, error: '', timer: 0 };

async function gh(path, opts = {}) {
  const r = await fetch('https://api.github.com' + path, {
    ...opts, cache: 'no-store', referrerPolicy: 'no-referrer',
    headers: { Accept: 'application/vnd.github+json', Authorization: 'Bearer ' + sync.token, ...(opts.body ? { 'Content-Type': 'application/json' } : {}) },
  });
  if (!r.ok) {
    const err = new Error(
      r.status === 401 ? 'GitHub anahtarı geçersiz ya da süresi dolmuş. Yeni anahtar oluşturup tekrar bağla.'
      : r.status === 403 ? 'Anahtarın gist yetkisi yok veya GitHub istek sınırı doldu. Anahtarı oluştururken "gist" kutusunu işaretle.'
      : 'GitHub yanıt vermedi (' + r.status + ').');
    err.status = r.status; throw err;
  }
  return r.status === 204 ? null : r.json();
}
async function findOrCreateGist() {
  for (let page = 1; page <= 10; page++) {
    const list = await gh(`/gists?per_page=100&page=${page}`);
    const g = list.find((x) => x.files && x.files[SYNC_FILE]);
    if (g) return g.id;
    if (list.length < 100) break;
  }
  const g = await gh('/gists', { method: 'POST', body: JSON.stringify({
    public: false, description: 'Kitaplık okuma ilerlemesi',
    files: { [SYNC_FILE]: { content: JSON.stringify({ v: 1, progress: {} }) } },
  }) });
  return g.id;
}
// İki kaydı karşılaştır: sadece açılmış ("f") kayıt gerçek ilerlemeyi ezmez, yoksa en yenisi kazanır
function better(a, b) {
  if (!a) return b; if (!b) return a;
  if (a.f && !b.f) return b; if (b.f && !a.f) return a;
  return b.t > a.t ? b : a;
}
function mergeRemote(remote) {
  let changed = false;
  for (const [p, e] of Object.entries(remote || {})) {
    if (!e || typeof e.p !== 'number' || typeof e.t !== 'number') continue;
    const win = better(progress[p], e);
    if (win !== progress[p]) { progress[p] = { p: e.p, n: e.n, t: e.t, ...(e.f ? { f: 1 } : {}) }; changed = true; }
  }
  if (changed) { trimProgress(); saveProgress(); }
  return changed;
}
function syncSoon() { if (!sync.token) return; clearTimeout(sync.timer); sync.timer = setTimeout(() => syncNow(), 8000); }
// Çeker, birleştirir, gerekiyorsa geri yazar. Yerel ilerleme değiştiyse true döner.
function syncNow(leaving) {
  if (!sync.token) return Promise.resolve(false);
  if (sync.busy) return sync.busy;
  clearTimeout(sync.timer);
  sync.busy = (async () => {
    try {
      if (!sync.gist) { sync.gist = await findOrCreateGist(); store.set('syncGist', sync.gist); }
      let g;
      try { g = await gh('/gists/' + sync.gist); }
      catch (e) {
        if (e.status !== 404) throw e;
        sync.gist = await findOrCreateGist(); store.set('syncGist', sync.gist);   // gist silinmiş: yeniden bul ya da oluştur
        g = await gh('/gists/' + sync.gist);
      }
      const f = g.files && g.files[SYNC_FILE];
      let remote = {};
      if (f) {
        const txt = f.truncated ? await (await fetch(f.raw_url, { cache: 'no-store', referrerPolicy: 'no-referrer' })).text() : f.content;
        try { remote = JSON.parse(txt || '{}').progress || {}; } catch { remote = {}; }
      }
      const changed = mergeRemote(remote);
      const needPush = Object.entries(progress).some(([p, e]) => better(remote[p], e) !== remote[p]);
      if (needPush) {
        await gh('/gists/' + sync.gist, { method: 'PATCH', keepalive: !!leaving, body: JSON.stringify({
          files: { [SYNC_FILE]: { content: JSON.stringify({ v: 1, updated: new Date().toISOString(), progress }) } },
        }) });
      }
      sync.last = Date.now(); store.set('syncLast', sync.last); sync.error = '';
      return changed;
    } catch (e) {
      console.warn('Eşitleme', e);
      sync.error = e.status ? e.message : 'İnternet yok gibi görünüyor; bağlantı gelince tekrar denenecek.';
      return false;
    } finally { sync.busy = null; updateSyncStatus(); }
  })();
  return sync.busy;
}
function updateSyncStatus() {
  const on = !!sync.token;
  $('#sync-on').hidden = !on; $('#sync-off').hidden = on;
  const st = $('#sync-status');
  st.classList.toggle('err', !!sync.error);
  if (!on) st.textContent = 'Kapalı. Kaldığın sayfa sadece bu cihazda tutuluyor.';
  else if (sync.error) st.textContent = sync.error;
  else if (sync.busy) st.textContent = 'Eşitleniyor…';
  else if (sync.last) st.textContent = 'Açık. Son eşitleme: ' + new Date(sync.last).toLocaleString('tr-TR', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) + '.';
  else st.textContent = 'Açık.';
  $('#sync-dot').hidden = !on || !!sync.error;
}
$('#sync-form').addEventListener('submit', async (e) => {
  e.preventDefault();
  const tok = $('#sync-token').value.trim();
  if (!tok) return;
  sync.token = tok; sync.gist = ''; sync.error = '';
  $('#sync-status').textContent = 'Bağlanıyor…';
  const ok = await syncNow().then(() => !sync.error);
  if (ok) { store.set('syncToken', tok); $('#sync-token').value = ''; }
  else { sync.token = ''; store.del('syncGist'); }
  updateSyncStatus();
  if (!ok) $('#sync-status').textContent = sync.error, $('#sync-status').classList.add('err');
});
$('#sync-now').addEventListener('click', async () => { $('#sync-status').textContent = 'Eşitleniyor…'; await syncNow(); });
$('#sync-off-btn').addEventListener('click', () => {
  sync.token = ''; sync.gist = ''; sync.error = '';
  ['syncToken', 'syncGist', 'syncLast'].forEach((k) => store.del(k));
  updateSyncStatus();
});

/* ================= AYARLAR ================= */
async function openSheet() {
  $('#sheet').hidden = false;
  updateSyncStatus();
  $('#cache-limit').value = String(store.get('cacheLimitGB', 2));
  $('#cat-date').textContent = new Date(lib.date).toLocaleDateString('tr-TR', { day: 'numeric', month: 'long', year: 'numeric' });
  $('#cache-confirm').hidden = true; $('#cache-clear').dataset.armed = '';
  $('#cache-clear').textContent = 'Cihazdaki kitapları sil';
  const items = Object.values(cacheMeta);
  const used = items.reduce((s, m) => s + m.size, 0);
  let free = '';
  try { const est = await navigator.storage?.estimate?.(); if (est?.quota) free = ` Tarayıcının bu uygulamaya ayırdığı alan: ${fmtSize(est.quota)}.`; } catch {}
  $('#cache-info').textContent = items.length
    ? `${items.length} kitap cihazda, toplam ${fmtSize(used)}.${free}` : `Henüz cihazda saklanan kitap yok.${free}`;
}
$('#settings-btn').addEventListener('click', openSheet);
$('#sheet-close').addEventListener('click', () => { $('#sheet').hidden = true; renderLibrary(); });
$('#sheet').addEventListener('click', (e) => { if (e.target.id === 'sheet') { $('#sheet').hidden = true; renderLibrary(); } });
$('#cache-limit').addEventListener('change', async (e) => { store.set('cacheLimitGB', +e.target.value); await evict(); openSheet(); });
$('#cache-clear').addEventListener('click', async (e) => {
  const btn = e.currentTarget;
  if (!btn.dataset.armed) {
    btn.dataset.armed = '1'; btn.textContent = 'Evet, hepsini sil';
    $('#cache-confirm').hidden = false;
    $('#cache-confirm').textContent = 'Okuma ilerlemen silinmez, sadece indirilen dosyalar gider. Tekrar açtığında yeniden indirilir.';
    return;
  }
  try { await caches.delete(BOOK_CACHE); } catch {}
  cacheMeta = {}; saveMeta();
  openSheet();
});

/* ================= BAŞLAT ================= */
(async function init() {
  try {
    await loadCatalog();
    const total = lib.books.reduce((s, b) => s + b.size, 0);
    const authors = lib.collections.reduce((s, c) => s + c.authors.length, 0);
    $('#stats').textContent = `${nf.format(lib.books.length)} kitap · ${nf.format(authors)} yazar · ${fmtSize(total)}`;
    applyView(hashToView());
    updateSyncStatus();
    if (sync.token && view.name !== 'read') syncNow().then((ch) => { if (ch && R.el.hidden) renderLibrary(); });
  } catch (e) {
    $('#stats').textContent = 'Katalog yüklenemedi. İnternet bağlantını kontrol edip sayfayı yenile.';
    console.error(e);
  }
  if ('serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('sw.js').catch(() => {});
  try { navigator.storage?.persist?.(); } catch {}
})();
