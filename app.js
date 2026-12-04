(() => {
  'use strict';

  const KEY = 'wpm.v1';       // settings and position (small; written often)
  const DOC = 'wpm.doc';      // the old single-document store; only read to migrate, or kept when IndexedDB is unavailable
  const STATS = 'wpm.stats';  // { days: { 'YYYY-MM-DD': { words, ms } } }
  const RAMP_MS = 8000, RAMP_FROM = 0.7;   // "ease in": the first seconds of a run start at 70% speed and rise to 100%
  const REWIND_SENTENCE = 12, REWIND_WORDS = 5;   // on resume: back to the sentence start if near, else a few words
  const SIZES = [14, 16, 18, 20, 22, 25, 28, 32, 36, 42, 48];
  const THEMES = ['auto', 'light', 'dark'];
  const FONTS = ['serif', 'sans', 'mono'];
  const COLORS = [   // highlight colours: oklch hue, and a hex for the tab icon
    { name: 'Amber', hue: 55, hex: '#f59a4a' },
    { name: 'Yellow', hue: 95, hex: '#e6c445' },
    { name: 'Green', hue: 150, hex: '#4ade80' },
    { name: 'Blue', hue: 245, hex: '#60a5fa' },
    { name: 'Violet', hue: 300, hex: '#b48cf2' },
    { name: 'Pink', hue: 355, hex: '#f472b6' },
  ];
  const SECTION = 4000;       // guide mode shows one chapter, or about this many words, at a time
  const SAMPLE = `Welcome to WPM Reader. Paste anything you want to read, pick a speed, and press play. The highlight moves through the text at exactly that pace, so your eyes have somewhere to be and stop drifting back over lines you have already read.

Guide mode keeps the whole page in view and walks a highlight across it. Flash mode shows one chunk at a time in the centre of the screen, with a single letter marked to rest your eyes on, which is the fastest way to read once you are used to it.

Raise the chunk size to take in two or three words at once. Turn on pausing at punctuation to linger a little at commas and full stops. Click any word, or the progress bar at the bottom, to jump there. Open an EPUB or PDF to read a whole book, a chapter at a time. Your text, your place in it and your settings are saved on this device, so you can close the page and pick up where you left off.`;
  const $ = (id) => document.getElementById(id);

  // ---------- state ----------
  // state: { pos, book, wpm, chunk, size, mode, pauses, ramp, theme, font, hue } — pos is the index of the first
  // highlighted word in the open book (book is its id); it is written back to the book's record now and then.
  let state = load();
  // the open book: { id, title, text, chapters, pos, words, hash, snip, addedAt, openedAt }; id is null for the sample
  let doc = { id: null, title: '', text: SAMPLE, chapters: [], pos: 0 };
  let lib = [];          // the library: every book without its text, { id, title, snip, words, pos, hash, addedAt, openedAt }
  let ready = false;     // false until the library has loaded
  let sought = false;    // the user jumped somewhere since they last played, so don't rewind on resume
  let rampAt = 0;        // when this run began, while it is still easing in
  let hw = 0;            // furthest position counted in the stats so far in this run
  let tick = 0;          // when the last step was counted for the stats
  let words = [];        // [{ w, p }] — the word and the index of its paragraph
  let bounds = [0];      // first word of each section shown in guide mode
  let win = { a: 0, b: 0 };   // the words currently rendered in guide mode
  let spans = [];        // their elements; word i is spans[i - win.a]
  let playing = false;
  let timer = 0;
  let due = 0;           // when the current chunk ends (performance.now() time)
  let endAt = 0;         // when the whole text ends at this pace, for a countdown that ticks evenly
  let shown = { a: 0, b: 0 };   // highlighted range in older browsers, to update only what changed
  let started = null;    // { at, pos } of the current run, for the "finished" summary
  let lock = null;
  let toastTimer = 0;
  let iconKey = '';

  function load() {
    const d = { pos: 0, book: null, wpm: 250, chunk: 1, size: 4, mode: 'guide', pauses: false, ramp: true, theme: 'auto', font: 'serif', hue: 150, style: 'highlight' };
    try { return { ...d, ...JSON.parse(localStorage.getItem(KEY)) }; } catch { return d; }
  }

  let saveTimer = 0, bookTimer = 0;
  function save(soon) {   // soon: for things that change on every step; settings at most once a second, the book less often
    if (soon) {
      saveTimer ||= setTimeout(() => { saveTimer = 0; writeState(); }, 1000);
      bookTimer ||= setTimeout(() => { bookTimer = 0; saveBook(); }, 5000);   // the book record is big, so write it rarely
      return;
    }
    clearTimeout(saveTimer); clearTimeout(bookTimer); saveTimer = bookTimer = 0;
    writeState();
    saveBook();
  }
  let frozen = false;    // the library didn't load: leave the saved book and place alone
  function writeState() { if (frozen) return; try { localStorage.setItem(KEY, JSON.stringify(state)); } catch {} }

  // ---------- library storage ----------
  // Books live in IndexedDB (database 'wpm', store 'books'). If that isn't available (private mode, blocked),
  // they live in memory and the open one is also kept in localStorage, as before.
  const store = {
    db: null,
    mem: new Map(),
    async open() {   // 'ok', 'unavailable', or 'timeout' (it may just be slow, so don't treat the library as empty)
      let timedOut = false;
      try {
        this.db = await new Promise((ok, no) => {
          const timeout = setTimeout(() => { timedOut = true; no(new Error('IndexedDB timed out')); }, 4000);
          const r = indexedDB.open('wpm', 1);
          r.onupgradeneeded = () => r.result.createObjectStore('books', { keyPath: 'id' });
          r.onsuccess = () => { clearTimeout(timeout); ok(r.result); };
          r.onerror = r.onblocked = () => { clearTimeout(timeout); no(r.error); };
        });
        this.db.onversionchange = () => { this.db.close(); this.db = null; };
      } catch { this.db = null; }
      return this.db ? 'ok' : timedOut ? 'timeout' : 'unavailable';
    },
    run(mode, fn) {   // one transaction; resolves with the request's result once it has committed
      return new Promise((ok, no) => {
        const t = this.db.transaction('books', mode);
        const r = fn(t.objectStore('books'));
        t.oncomplete = () => ok(r?.result);
        t.onerror = t.onabort = () => no(t.error);
      });
    },
    async all() { return this.db ? this.run('readonly', (s) => s.getAll()).then((a) => a.map(metaOf)) : [...this.mem.values()].map(metaOf); },
    async get(id) { return this.db ? this.run('readonly', (s) => s.get(id)) : this.mem.get(id); },
    async put(rec) {   // resolves false if it couldn't be kept
      try {
        if (this.db) { await this.run('readwrite', (s) => s.put(rec)); return true; }
        this.mem.set(rec.id, rec);
        localStorage.setItem(DOC, JSON.stringify(rec));
        return true;
      } catch {
        if (!this.db) try { localStorage.removeItem(DOC); } catch {}
        return false;
      }
    },
    // Update fields of a stored book without sending its text: read and write in one transaction, and do
    // nothing if the book has gone or its text has been replaced (by another tab) since we opened it.
    async patch(id, hash, f) {
      try {
        if (this.db) {
          await new Promise((ok, no) => {
            const t = this.db.transaction('books', 'readwrite'), s = t.objectStore('books'), g = s.get(id);
            g.onsuccess = () => { const r = g.result; if (r && r.hash === hash) s.put({ ...r, ...f }); };
            t.oncomplete = () => ok();
            t.onerror = t.onabort = () => no(t.error);
          });
        } else {
          const r = this.mem.get(id);
          if (r && r.hash === hash) { Object.assign(r, f); localStorage.setItem(DOC, JSON.stringify(r)); }
        }
        return true;
      } catch { return false; }
    },
    async del(id) {
      try {
        if (this.db) await this.run('readwrite', (s) => s.delete(id));
        else { this.mem.delete(id); if (JSON.parse(localStorage.getItem(DOC))?.id === id) localStorage.removeItem(DOC); }
      } catch {}
    },
  };

  const metaOf = (b) => ({ id: b.id, title: b.title, src: b.src, snip: b.snip, words: b.words, pos: b.pos, hash: b.hash, addedAt: b.addedAt, openedAt: b.openedAt });
  const label = (b) => b.title || b.snip || 'Untitled';
  const newId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
  const countWords = (t) => (t.match(/\S+/g) || []).length;
  const snipOf = (t) => t.trim().slice(0, 80).replace(/\s+/g, ' ');
  function hashOf(t) {   // length plus FNV-1a: enough to spot the same text being opened twice
    let h = 2166136261;
    for (let i = 0; i < t.length; i++) h = Math.imul(h ^ t.charCodeAt(i), 16777619);
    return t.length + ':' + (h >>> 0).toString(36);
  }
  function syncMeta(rec) {
    const m = metaOf(rec), i = lib.findIndex((b) => b.id === rec.id);
    if (i < 0) lib.push(m); else lib[i] = m;
  }

  let warned = false;
  function persist(rec) { return store.put(rec).then(warn); }   // the whole record, text included: only for a new or edited book
  const norm = (t) => t.replace(/\r\n?/g, '\n');   // the editor's textarea does this too, so compare like with like
  const LIB = 'wpm.lib';   // bumped when books are added or deleted, to tell other tabs
  const warn = (ok) => {
    if (!ok && !warned) { warned = true; toast('Couldn’t save this book on this device, so it won’t be here after you close the page.'); }
    return ok;
  };
  // write where the open book has got to (a no-op unless it moved); only the place is sent, never the text
  function saveBook() {
    if (!doc.id || doc.pos === state.pos) return;
    doc.pos = state.pos;
    syncMeta(doc);
    store.patch(doc.id, doc.hash, { pos: doc.pos }).then(warn);
  }

  // ---------- reading stats ----------
  let stats = loadStats();
  let pending = {};      // this tab's unsaved reading, by day; merged into what's stored when it is written
  let statsTimer = 0;
  function loadStats() {
    try { const s = JSON.parse(localStorage.getItem(STATS)); if (s && s.days && typeof s.days === 'object') return s; } catch {}
    return { days: {} };
  }
  function dayKey(d = new Date()) {   // local date, so a day ends at the reader's midnight
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }
  function tally(n, ms) {   // words read and time taken since the last step; only called for steps while playing
    if (n <= 0 || ms <= 0) return;
    const d = (pending[dayKey()] ||= { words: 0, ms: 0 });
    d.words += n; d.ms += Math.round(ms);
    saveStats(true);
  }
  function saveStats(soon) {
    if (soon) { statsTimer ||= setTimeout(saveStats, 5000); return; }
    clearTimeout(statsTimer); statsTimer = 0;
    stats = loadStats();   // another tab may have written since; add only our own deltas to what's there
    if (!Object.keys(pending).length) return;
    for (const [k, v] of Object.entries(pending)) {
      const d = (stats.days[k] ||= { words: 0, ms: 0 });
      d.words += v.words; d.ms += v.ms;
    }
    pending = {};
    const keys = Object.keys(stats.days).sort();
    for (const k of keys.slice(0, Math.max(0, keys.length - 400))) delete stats.days[k];   // keep about a year
    try { localStorage.setItem(STATS, JSON.stringify(stats)); } catch {}
  }

  // ---------- speed ramp ----------
  // Speed multiplier now: 70% at the start of a run, rising evenly to 100% over RAMP_MS.
  function ease(t = performance.now()) {
    return rampAt && t - rampAt < RAMP_MS ? RAMP_FROM + ((1 - RAMP_FROM) * (t - rampAt)) / RAMP_MS : 1;
  }
  // Time the ramp still costs against full speed (the area between the two speeds), so the countdown starts honest.
  function rampLag(t = performance.now()) {
    const left = rampAt ? RAMP_MS - (t - rampAt) : 0;
    return left > 0 ? (((1 - RAMP_FROM) / 2) * left * left) / RAMP_MS : 0;
  }

  // ---------- text ----------
  function parse(text) {
    const out = [];
    text.split(/\n+/).map((l) => l.trim()).filter(Boolean)
      .forEach((line, p) => { for (const w of line.split(/\s+/)) out.push({ w, p }); });
    return out;
  }

  function buildText() {
    words = parse(doc.text);
    // sections: each chapter, with long stretches split at a paragraph break
    const starts = new Set(doc.chapters.map((c) => c.i));
    bounds = [0];
    for (let i = 1; i < words.length; i++) {
      if (starts.has(i) || (i - bounds[bounds.length - 1] >= SECTION && words[i].p !== words[i - 1].p)) bounds.push(i);
    }
    win = { a: 0, b: 0 };
    spans = [];
    $('text').textContent = '';
    if (!words.length) $('text').innerHTML = '<p class="meta">Nothing to read yet. Press <kbd>E</kbd> or “Edit text” to paste something, or open a file.</p>';
    state.pos = Math.min(state.pos, words.length);
    buildToc();
  }

  function sectionOf(i) {
    let lo = 0, hi = bounds.length - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; bounds[m] <= i ? (lo = m) : (hi = m - 1); }
    return { a: bounds[lo], b: bounds[lo + 1] ?? words.length };
  }

  function chapterAt(i) {   // index into doc.chapters, or -1
    let k = -1;
    for (let j = 0; j < doc.chapters.length && doc.chapters[j].i <= i; j++) k = j;
    return k;
  }

  function renderSection(s) {
    win = s;
    spans = [];
    shown = { a: s.a, b: s.a };
    if (ranges) for (const k in ranges) ranges[k].collapse(true);
    const box = $('text');
    box.textContent = '';
    box.append(hlbox);   // the sliding highlight lives inside the text, so it scrolls with it
    boxAt = null;
    const nav = (label, to) => {
      const b = document.createElement('button');
      b.type = 'button'; b.className = 'more'; b.dataset.seek = to; b.textContent = label;
      box.append(b);
    };
    if (s.a > 0) {
      const prev = sectionOf(s.a - 1).a, k = chapterAt(prev);
      nav(`↑ ${k >= 0 && doc.chapters[k].i === prev ? doc.chapters[k].t : 'Previous part'}`, prev);
    }
    let para = null, last = -1;
    for (let i = s.a; i < s.b; i++) {
      const { w, p } = words[i];
      if (p !== last) { para = document.createElement('p'); box.append(para); last = p; }
      else para.append(' ');
      const el = document.createElement('span');
      el.className = 'w'; el.dataset.i = i; el.textContent = w;
      para.append(el); spans.push(el);
    }
    if (s.b < words.length) {
      const k = chapterAt(s.b);
      nav(`${k >= 0 && doc.chapters[k].i === s.b ? doc.chapters[k].t : 'Next part'} ↓`, s.b);
    }
  }

  function buildToc() {
    const sel = $('toc');
    sel.textContent = '';
    for (const [k, c] of doc.chapters.entries()) sel.add(new Option(c.t, k));
    $('docbar').hidden = !doc.chapters.length && !doc.title;
    sel.hidden = !doc.chapters.length;
    $('docTitle').textContent = doc.title;
    last.delete('tocv');
  }

  const endsSentence = (i) => /[.!?…]["'”’)\]]*$/.test(words[i].w) || words[i + 1]?.p !== words[i].p;
  const endsClause = (i) => /[,;:—–-]["'”’)\]]*$/.test(words[i].w);

  function sentenceStart(i) {
    while (i > 0 && !endsSentence(i - 1)) i--;
    return i;
  }

  // ---------- playback ----------
  // How long a chunk stays up. Punctuation pauses stretch it; the speed shown is the pace between pauses.
  // Where the chunk starting at a ends: after `chunk` words, but never past the end of a paragraph, and in
  // guide mode never onto the next line, so a highlight doesn't wrap. (layout=false skips the line check,
  // for estimates over text that isn't on screen.)
  function chunkEnd(a, layout = true) {
    const n = words.length;
    let b = Math.min(a + state.chunk, n);
    for (let i = a + 1; i < b; i++) if (words[i].p !== words[a].p) { b = i; break; }
    if (layout && state.mode === 'guide' && a >= win.a && b <= win.b && !$('text').hidden) {
      const top = sp(a).offsetTop;
      for (let i = a + 1; i < b; i++) if (sp(i).offsetTop > top + 2) { b = i; break; }
    }
    return Math.max(b, Math.min(a + 1, n));
  }

  function hold(a, layout = true) {
    const b = chunkEnd(a, layout);
    // easing in applies to real playback only; estimates (layout=false) are at full speed
    let ms = (60000 / (state.wpm * (layout ? ease() : 1))) * (b - a);
    if (state.pauses && b > a) {
      const e = b - 1;
      if (b === words.length || words[b].p !== words[e].p) ms *= 2.2;
      else if (endsSentence(e)) ms *= 1.9;
      else if (endsClause(e)) ms *= 1.4;
    }
    return ms;
  }

  function remaining(a) {   // ms from the start of chunk a to the end, at the current settings
    if (!state.pauses) return (60000 / state.wpm) * (words.length - a);
    let ms = 0;
    for (let i = a; i < words.length; i = chunkEnd(i, false)) ms += hold(i, false);
    return ms;
  }

  // (re)start timing the chunk at pos from now
  function restartClock() {
    started = { at: Date.now(), pos: state.pos };
    const now = performance.now();
    due = now + hold(state.pos);
    endAt = now + remaining(state.pos) + rampLag(now);
    schedule();
  }

  function play() {
    if (!ready) return;
    if (!words.length) return openEditor();
    hw = state.pos;   // words up to here were already counted; a rewind rereads them
    if (state.pos >= words.length) state.pos = 0;
    else if (!sought) {   // picking up after a pause: back up to re-find the thread
      const s = sentenceStart(state.pos);
      const to = state.pos - s <= REWIND_SENTENCE ? s : Math.max(0, state.pos - REWIND_WORDS);
      if (to !== state.pos) { state.pos = to; paint(true); }   // show it before the clock starts
    }
    sought = false;
    playing = true;
    tick = performance.now();
    rampAt = state.ramp ? tick : 0;
    restartClock();
    wake(true);
    paint(true);
  }

  function pause() {
    playing = false;
    clearTimeout(timer);
    wake(false);
    save();
    saveStats();
    paint();
  }

  const toggle = () => (playing ? pause() : play());

  function schedule() {
    clearTimeout(timer);
    timer = setTimeout(step, Math.max(0, due - performance.now()));
  }

  function step() {
    if (!playing) return;
    const now = performance.now(), from = state.pos;
    state.pos = Math.min(chunkEnd(from), words.length);
    const stalled = due < now - 1000;
    if (!stalled) {   // what was read, and how long it took; words reread after a rewind don't count twice
      const adv = state.pos - from, fresh = state.pos - Math.max(from, hw);
      if (fresh > 0) tally(fresh, ((now - tick) * fresh) / adv);
    }
    hw = Math.max(hw, state.pos);
    tick = now;
    if (state.pos >= words.length) return finish();
    // after a long stall (tab in background, laptop asleep) carry on from now instead of racing to catch up
    if (stalled) return restartClock(), paint(true);
    if (rampAt && now - rampAt >= RAMP_MS) { rampAt = 0; endAt = now + remaining(state.pos); }   // eased in: settle the countdown
    due += hold(state.pos);
    schedule();
    paint(true);
    save(true);
  }

  function finish() {
    const n = state.pos - (started?.pos ?? 0);
    const secs = started ? (Date.now() - started.at) / 1000 : 0;
    pause();
    if (n > 20 && secs > 5) toast(`Finished · ${n.toLocaleString()} words in ${clock(secs)} (${Math.round(n / (secs / 60))} wpm)`);
    else toast('Finished');
  }

  function seek(i, follow = true) {
    if (!ready) return;
    state.pos = Math.max(0, Math.min(i, words.length));
    sought = true;   // a deliberate jump: resume right here
    hw = 0;
    tick = performance.now();
    if (playing) {
      if (state.pos >= words.length) return finish();
      restartClock();
    }
    save(true);
    paint(follow);
  }

  function setSpeed(v) {
    state.wpm = Math.max(50, Math.min(1000, Math.round(v)));
    if (playing) restartClock();
    save(true);
    paint();
  }

  function setChunk(v) {
    state.chunk = Math.max(1, Math.min(10, v));
    if (playing) restartClock();
    save(true);
    paint();
  }

  function setSize(v) {
    state.size = Math.max(0, Math.min(SIZES.length - 1, v));
    save(true);
    paint(true);
  }

  async function wake(on) {   // keep the screen awake while reading on a phone
    try {
      if (on && !lock && navigator.wakeLock) lock = await navigator.wakeLock.request('screen');
      if (!on && lock) { await lock.release(); lock = null; }
    } catch { lock = null; }
  }

  // ---------- painting ----------
  // Write to the DOM only when a value actually changed, so a step costs a handful of writes.
  const last = new Map();
  function put(el, key, v, write) {
    const id = el.id + key;
    if (last.get(id) === v) return;
    last.set(id, v);
    write(v);
  }
  const text = (el, v) => put(el, 'text', v, () => { el.textContent = v; });

  // Where supported, the chunk and the read part are two Ranges painted by the browser (CSS Highlight API):
  // moving them changes no elements at all, and the chunk is one joined highlight across its spaces.
  const ranges = 'highlights' in CSS ? { chunk: new Range(), read: new Range() } : null;
  if (ranges) for (const k in ranges) CSS.highlights.set(k, new Highlight(ranges[k]));
  const sp = (i) => spans[i - win.a];
  function mark(range, from, to) {   // cover words [from, to), clipped to what's rendered
    from = Math.max(from, win.a); to = Math.min(to, win.b);
    if (to <= from) return range.collapse(true);
    range.setStart(sp(from).firstChild, 0);
    range.setEnd(sp(to - 1).firstChild, sp(to - 1).firstChild.length);
  }

  // The highlight style's block is one element that slides from chunk to chunk along a line, and fades in
  // at the start of the next line, rather than the colour jumping from one set of words to the next.
  const hlbox = document.createElement('div');
  hlbox.className = 'hlbox';
  hlbox.setAttribute('aria-hidden', 'true');
  let boxAt = null;      // { x, y } where the block is, or null when it's hidden
  function placeBox(a, b, show) {
    const s = sp(a), e = b > a ? sp(b - 1) : null;
    if (!show || !s || !e || !hlbox.isConnected) {
      if (boxAt) { hlbox.classList.remove('show'); boxAt = null; }
      return;
    }
    const pad = Math.round(SIZES[state.size] * 0.18);
    const x = s.offsetLeft - pad, y = s.offsetTop - 1;
    const w = e.offsetLeft + e.offsetWidth - s.offsetLeft + pad * 2, h = s.offsetHeight + 2;
    if (boxAt && boxAt.x === x && boxAt.y === y && boxAt.w === w && boxAt.h === h) return;
    const sameLine = boxAt && Math.abs(boxAt.y - y) < 2;
    // slide over part of the time the chunk is up, so it settles well before the next step
    const ms = !sameLine ? 0 : playing ? Math.min(170, Math.max(0, (due - performance.now()) * 0.45)) : 170;
    hlbox.style.transitionDuration = ms + 'ms';
    hlbox.style.transform = `translate(${x}px, ${y}px)`;
    hlbox.style.width = w + 'px';
    hlbox.style.height = h + 'px';
    if (!sameLine && boxAt) hlbox.animate([{ opacity: 0.25 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
    hlbox.classList.add('show');
    boxAt = { x, y, w, h };
  }
  function setStyle(v) {
    state.style = v === 'bold' ? 'bold' : 'highlight';
    if (ranges) {
      if (state.style === 'bold') { for (const k in ranges) ranges[k].collapse(true); shown = { a: win.a, b: win.b }; }
      else { for (const el of spans) el.classList.remove('hl', 'read'); shown = { a: win.a, b: win.a }; }
    }
    hlbox.classList.remove('show');   // hidden in bold; in highlight it reappears where the chunk is, without sliding there
    boxAt = null;
    save(); paint();
  }

  function paint(follow) {
    const n = words.length;
    const a = Math.min(state.pos, n);
    if (state.mode === 'guide' && n && $('editor').hidden) {
      const at = Math.min(a, n - 1);
      if (at < win.a || at >= win.b) { renderSection(sectionOf(at)); follow = 'jump'; }
    }
    const b = a < n ? chunkEnd(a) : n;
    put(document.body, 'on', playing, (v) => {
      document.body.classList.toggle('on', v);
      $('play').setAttribute('aria-label', v ? 'Pause' : 'Play');
    });
    put(document.documentElement, 'size', state.size, (v) => document.documentElement.style.setProperty('--size', SIZES[v] + 'px'));

    text($('wpm'), String(state.wpm));
    if (document.activeElement !== $('speed')) put($('speed'), 'v', state.wpm, (v) => { $('speed').value = v; });
    text($('chunk'), String(state.chunk));
    text($('size'), String(SIZES[state.size]));
    put($('pauses'), 'c', state.pauses, (v) => { $('pauses').checked = v; });
    put($('ramp'), 'c', state.ramp, (v) => { $('ramp').checked = v; });
    put($('theme'), 'mode', state.mode, (m) => {
      for (const el of document.querySelectorAll('[data-mode]')) el.setAttribute('aria-checked', el.dataset.mode === m);
    });
    text($('theme'), state.theme[0].toUpperCase() + state.theme.slice(1));
    put(document.documentElement, 'font', state.font, (f) => {
      if (f === 'serif') delete document.documentElement.dataset.font; else document.documentElement.dataset.font = f;
      for (const el of document.querySelectorAll('.look [data-font]')) el.setAttribute('aria-checked', el.dataset.font === f);
    });
    put(document.documentElement, 'hue', state.hue, (h) => {
      document.documentElement.style.setProperty('--hue', h);
      for (const el of $('swatches').children) el.setAttribute('aria-checked', Number(el.dataset.hue) === h);
      iconKey = '';
    });

    put(document.documentElement, 'style', state.style, (v) => {
      if (v === 'bold') document.documentElement.dataset.style = 'bold'; else delete document.documentElement.dataset.style;
      for (const el of document.querySelectorAll('[data-style-opt]')) el.setAttribute('aria-checked', el.dataset.styleOpt === v);
    });

    const editing = !$('editor').hidden;
    put($('text'), 'h', editing || state.mode !== 'guide', (v) => { $('text').hidden = v; });
    put($('stage'), 'h', editing || state.mode !== 'flash', (v) => { $('stage').hidden = v; });

    if (state.mode === 'guide' && n) {
      const bold = state.style === 'bold';
      if (ranges && !bold) {
        mark(ranges.chunk, a, b);
        mark(ranges.read, 0, a);
      } else {   // bold style (so the words can fade in and out) and older browsers: toggle classes on just the words whose state changed
        const lo = Math.max(win.a, Math.min(shown.a, a)), hi = Math.min(win.b, Math.max(shown.b, b, shown.a, a));
        for (let i = lo; i < hi; i++) {
          sp(i).classList.toggle('hl', i >= a && i < b);
          sp(i).classList.toggle('read', i < a);
        }
        if (a < shown.a) for (let i = Math.max(a, win.a); i < Math.min(shown.a, win.b); i++) sp(i).classList.remove('read');
        shown = { a, b };
      }
      placeBox(a, b, !bold);
      if (follow && b > a && sp(a)) (playing && follow !== 'jump' ? glideTo(sp(a)) : keepInView(sp(a), follow === 'jump'));
    } else if (state.mode === 'flash') {
      paintFlash(a, b);
    }

    if (doc.chapters.length) put($('toc'), 'v', chapterAt(a), (k) => { $('toc').value = Math.max(0, k); });

    // progress: while playing the bar glides to the end of the current chunk over exactly as long as it's shown
    const pct = n ? (a / n) * 100 : 0;
    const glide = playing ? { to: (b / n) * 100, ms: Math.max(0, due - performance.now()) } : { to: pct, ms: 200 };
    put($('fill'), 'w', glide.to, () => {
      $('fill').style.transitionDuration = glide.ms.toFixed(0) + 'ms';
      $('fill').style.width = glide.to + '%';
    });
    text($('stats'), n ? (a >= n ? `Done · ${n.toLocaleString()} words` : `${Math.floor(pct)}% · ${a.toLocaleString()} / ${n.toLocaleString()}`) : 'No text');
    tickLeft();
    text($('meta'), n ? `${n.toLocaleString()} words · ${clock((n / state.wpm) * 60)} at this speed` : '');
    const title = playing ? `${Math.floor(pct)}% · ${doc.title || 'WPM Reader'}` : (doc.title ? `${doc.title} · WPM Reader` : 'WPM Reader');
    if (document.title !== title) document.title = title;
    paintIcon(playing, pct);
  }

  // Time left counts down once a second against a fixed finish time, rather than jumping with each chunk.
  function tickLeft() {
    const n = words.length;
    if (!n || state.pos >= n) return text($('left'), '');
    const ms = playing ? endAt - performance.now() : remaining(state.pos);
    text($('left'), ` · ${clock(Math.ceil(Math.max(0, ms) / 1000))} left`);
  }
  setInterval(() => { if (playing) tickLeft(); }, 200);

  function paintFlash(a, b) {
    const chunk = words.slice(a, b).map((x) => x.w).join(' ');
    // the focus letter sits a little left of the middle of the first word (or the middle of a longer chunk)
    let f;
    if (b - a <= 1) { const L = chunk.replace(/\W+$/, '').length || chunk.length; f = L <= 1 ? 0 : L <= 5 ? 1 : L <= 9 ? 2 : L <= 13 ? 3 : 4; }
    else f = Math.floor(chunk.length * 0.4);
    $('fl').textContent = chunk.slice(0, f);
    $('fp').textContent = chunk.slice(f, f + 1);
    $('fr').textContent = chunk.slice(f + 1);
    if (!chunk) $('fp').textContent = words.length ? '✓' : '';
    // shrink a long chunk until both halves fit beside the focus letter
    const box = $('fp').parentElement;
    box.style.fontSize = '';
    const fit = Math.min(1, $('fl').clientWidth / ($('fl').scrollWidth || 1), $('fr').clientWidth / ($('fr').scrollWidth || 1));
    if (fit < 1) box.style.fontSize = `calc(var(--size) * ${(2 * fit * 0.97).toFixed(3)})`;
    // the sentence around the current word, small, so you can tell where you are
    if (words.length && a < words.length) {
      const s = sentenceStart(a);
      let e = a; while (e < words.length - 1 && !endsSentence(e)) e++;
      const ctx = words.slice(s, Math.min(e + 1, s + 24)).map((x) => x.w).join(' ');
      $('ctx').textContent = ctx + (e + 1 > s + 24 ? ' …' : '');
    } else $('ctx').textContent = words.length ? 'Press play to read it again' : 'Nothing to read yet';
  }

  // While playing, the highlight drifts down the page as you read. When it passes the lower edge of a reading
  // band, the page eases up in one longer glide that puts it back near the top, so it moves every few lines
  // rather than on every line, and never with a jump.
  const BAND_TOP = 0.28, BAND_BOTTOM = 0.62;   // fractions of the window height
  const READ_AT = 0.4;   // where a paused or jumped-to highlight is placed
  let glide = null;      // { from, to, t0, ms }
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function glideTo(el) {
    const r = el.getBoundingClientRect();
    const h = window.innerHeight;
    const ahead = glide ? glide.to - window.scrollY : 0;     // scrolling still to come from a glide under way
    const top = r.top - ahead;                               // where the highlight will be once it lands
    const bottomEdge = Math.min(h * BAND_BOTTOM, h - 130);   // stay well clear of the bar at the bottom
    if (top >= h * BAND_TOP - r.height && r.bottom - ahead <= bottomEdge) return;
    const max = document.documentElement.scrollHeight - h;
    const to = Math.max(0, Math.min(window.scrollY + ahead + top - h * BAND_TOP, max));
    const dist = Math.abs(to - window.scrollY);
    if (dist < 2) return;
    if (dist > h) { glide = null; window.scrollTo(0, to); return; }   // far off (scrolled away by hand): go straight there
    // slow and eased, longer for a longer move; on with reduced motion too, as it's gentler than a snap
    glide = { from: window.scrollY, to, t0: performance.now(), ms: Math.max(600, Math.min(1400, dist * 3.5)) };
    requestAnimationFrame(glideFrame);
  }

  function glideFrame(now) {
    if (!glide) return;
    const k = Math.min(1, (now - glide.t0) / glide.ms);
    const ease = k < 0.5 ? 2 * k * k : 1 - (-2 * k + 2) ** 2 / 2;   // ease in and out
    window.scrollTo(0, glide.from + (glide.to - glide.from) * ease);
    if (k < 1) requestAnimationFrame(glideFrame); else glide = null;
  }
  // scrolling by hand takes over until the next line change
  for (const ev of ['wheel', 'touchstart', 'keydown']) {
    window.addEventListener(ev, (e) => { if (ev !== 'keydown' || /^(Page|Home|End)/.test(e.key)) glide = null; }, { passive: true });
  }

  // When paused, or after a jump, just make sure the highlight is on screen.
  function keepInView(el, instant) {
    glide = null;
    const r = el.getBoundingClientRect();
    const top = window.innerHeight * 0.15, bottom = window.innerHeight - 110 - window.innerHeight * 0.1;
    if (!instant && r.top >= top && r.bottom <= bottom) return;
    window.scrollTo({ top: window.scrollY + r.top - window.innerHeight * READ_AT, behavior: instant || reduced() ? 'auto' : 'smooth' });
  }

  function paintIcon(on, pct) {   // the tab icon fills up as you read
    const key = on ? Math.floor(pct / 5) : 'off';
    if (key === iconKey) return;
    iconKey = key;
    if (!on) { $('favicon').href = 'icon.svg'; return; }
    const c = document.createElement('canvas');
    c.width = c.height = 64;
    const g = c.getContext('2d');
    g.fillStyle = '#0c0d10';
    g.beginPath(); g.roundRect(0, 0, 64, 64, 14); g.fill();
    g.lineWidth = 7; g.lineCap = 'round';
    g.strokeStyle = '#2a2d36';
    g.beginPath(); g.arc(32, 32, 19, 0, Math.PI * 2); g.stroke();
    g.strokeStyle = (COLORS.find((c) => c.hue === state.hue) || COLORS[2]).hex;
    g.beginPath(); g.arc(32, 32, 19, -Math.PI / 2, -Math.PI / 2 + Math.max(0.05, pct / 100) * Math.PI * 2); g.stroke();
    $('favicon').href = c.toDataURL();
  }

  function clock(secs) {
    secs = Math.max(0, Math.round(secs));
    const h = Math.floor(secs / 3600), m = Math.floor((secs % 3600) / 60), s = secs % 60;
    return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
  }

  function toast(msg, stay) {
    clearTimeout(toastTimer);
    $('toastText').textContent = msg;
    $('toast').hidden = false;
    if (!stay) toastTimer = setTimeout(() => { $('toast').hidden = true; }, 5000);
  }

  // ---------- editing and files ----------
  function openEditor() {
    if (!ready) return;
    if (playing) pause();
    $('src').value = doc.text;
    $('editor').hidden = false;
    paint();
    srcMeta();
    $('src').focus();
  }

  async function closeEditor() {
    if ($('editor').hidden) return;
    const v = $('src').value;
    $('editor').hidden = true;
    // an emptied editor keeps the text it had, rather than leaving a blank book behind
    if (v === norm(doc.text) || !/\S/.test(v)) return paint(true);
    if (!doc.id) return addBook({ text: v }, null, true);   // editing the sample starts the library
    // editing a book edits it in place; its chapters no longer line up, and it starts again from the top
    Object.assign(doc, {
      text: v, chapters: [], pos: 0, words: countWords(v), hash: hashOf(v), snip: snipOf(v),
      title: v.slice(0, 200) === doc.text.slice(0, 200) ? doc.title : '',
    });
    state.pos = 0;
    sought = false;
    buildText();
    syncMeta(doc);
    persist(doc);   // the text changed: this is the one place besides adding a book that writes it
    save();
    window.scrollTo({ top: 0 });
    paint();
  }

  // Make rec the open book, at pos. touch: it was opened just now (as opposed to restored at startup).
  function activate(rec, pos = rec.pos, touch = true) {
    if (playing) pause();
    saveBook();   // keep where the previous book stopped
    doc = rec;
    state.book = rec.id;
    state.pos = pos;
    sought = false;
    buildText();   // clamps pos
    if (rec.id) {
      rec.pos = state.pos;
      if (touch) { rec.openedAt = Date.now(); store.patch(rec.id, rec.hash, { openedAt: rec.openedAt }).then(warn); }
      syncMeta(rec);
    }
    save();
    window.scrollTo({ top: 0 });
    paint(state.pos > 0);   // reopen where you left off
  }

  // Add a text to the library and open it; the same text again just opens the copy already there.
  async function addBook(d, msg, edited) {
    if (playing) pause();
    if (!ready) return toast('Still loading your library, try again in a moment');
    const text = norm(d.text || ''), n = countWords(text);
    if (!n) return toast('There’s no text to read in that');
    const hash = hashOf(text);
    const dup = edited ? null : lib.find((b) => b.hash === hash);
    if (dup) {
      await openBook(dup.id);
      return toast(`“${label(dup)}” is already in your library`);
    }
    const now = Date.now();
    const rec = { id: newId(), title: d.title || '', src: d.src || '', text, chapters: d.chapters || [], pos: 0, words: n, hash, snip: snipOf(text), addedAt: now, openedAt: now };
    persist(rec);
    activate(rec, 0, false);
    try { localStorage.setItem(LIB, String(now)); } catch {}
    if (msg) toast(msg);
  }

  async function openBook(id) {
    if (id === doc.id) return;
    let rec = null;
    try { rec = await store.get(id); } catch {}
    if (!rec) { lib = lib.filter((b) => b.id !== id); return toast('Couldn’t open that book'); }
    activate({ title: '', chapters: [], pos: 0, ...rec });
  }

  async function removeBook(id) {
    const b = lib.find((x) => x.id === id);
    if (!b || !confirm(`Delete “${label(b)}” from your library? This can’t be undone.`)) return;
    const wasOpen = id === doc.id;
    if (wasOpen) { if (playing) pause(); doc = { id: null, title: '', text: '', chapters: [], pos: 0 }; state.book = null; }   // so nothing writes it back
    await store.del(id);
    try { localStorage.setItem(LIB, String(Date.now())); } catch {}
    lib = lib.filter((x) => x.id !== id);
    if (wasOpen) await showLatest();
    renderLibrary();
  }

  // open `prefer` (restoring its saved place), else the most recently opened book, else the sample
  async function showLatest(prefer) {
    const keep = state.pos;
    const order = [...lib].sort((x, y) => y.openedAt - x.openedAt).sort((x, y) => (y.id === prefer) - (x.id === prefer));
    for (const b of order) {
      let rec = null;
      try { rec = await store.get(b.id); } catch {}
      if (rec) return activate({ title: '', chapters: [], pos: 0, ...rec }, b.id === prefer ? keep : undefined, false);
      lib = lib.filter((x) => x.id !== b.id);
    }
    activate({ id: null, title: '', text: SAMPLE, chapters: [], pos: 0 }, 0, false);
  }

  // ---------- library and stats panel ----------
  const panel = $('panel');
  function openPanel(tab) {
    if (!ready) return;
    if (playing) pause();
    closeEditor();   // (applies a pending edit)
    showTab(tab);
    if (!panel.open) panel.showModal();
  }
  function showTab(tab) {
    for (const el of panel.querySelectorAll('[data-tab]')) el.setAttribute('aria-checked', el.dataset.tab === tab);
    $('libView').hidden = tab !== 'library';
    $('statsView').hidden = tab !== 'stats';
    if (tab === 'library') renderLibrary(); else renderStats();
  }

  function renderLibrary() {
    const ul = $('books');
    ul.textContent = '';
    const list = [...lib].sort((a, b) => b.openedAt - a.openedAt);
    $('libEmpty').hidden = list.length > 0;
    for (const b of list) {
      const pos = b.id === doc.id ? state.pos : b.pos;
      const pct = b.words ? Math.min(100, Math.floor((pos / b.words) * 100)) : 0;
      const li = document.createElement('li');
      li.className = 'book';
      if (b.id === doc.id) li.setAttribute('aria-current', 'true');
      const open = document.createElement('button');
      open.type = 'button'; open.className = 'book-open'; open.dataset.open = b.id;
      const t = document.createElement('span'); t.className = 'book-title'; t.textContent = label(b);
      const m = document.createElement('span'); m.className = 'book-meta';
      m.textContent = `${pct}% · ${b.words.toLocaleString()} words`;
      const bar = document.createElement('span'); bar.className = 'book-bar';
      const fill = document.createElement('i'); fill.style.width = pct + '%';
      bar.append(fill);
      open.append(t, m, bar);
      const del = document.createElement('button');
      del.type = 'button'; del.className = 'book-del'; del.dataset.del = b.id;
      del.title = del.ariaLabel = `Delete ${label(b)}`; del.textContent = '×';
      li.append(open, del);
      ul.append(li);
    }
  }

  function renderStats() {
    saveStats();   // fold in our own unsaved reading, and whatever other tabs have written
    const days = stats.days, get = (d) => days[dayKey(d)] || { words: 0, ms: 0 };
    const back = (n) => { const d = new Date(); d.setDate(d.getDate() - n); return d; };
    const today = get(new Date());
    // streak: consecutive days with a minute or more read; today may still be to come
    let streak = 0;
    for (let i = get(new Date()).ms >= 60000 ? 0 : 1; get(back(i)).ms >= 60000; i++) streak++;
    let w = 0, ms = 0;
    for (let i = 0; i < 7; i++) { const d = get(back(i)); w += d.words; ms += d.ms; }
    const mins = Math.round(today.ms / 60000);
    $('stWords').textContent = today.words.toLocaleString();
    $('stMins').textContent = today.ms && !mins ? 'under a minute' : `${mins} min`;
    $('stStreak').textContent = streak;
    $('stWpm').textContent = ms >= 30000 ? Math.round(w / (ms / 60000)) : '–';
    const chart = $('chart');
    chart.textContent = '';
    const series = Array.from({ length: 14 }, (_, i) => back(13 - i));
    const max = Math.max(1, ...series.map((d) => get(d).words));
    for (const d of series) {
      const v = get(d), col = document.createElement('span'), bar = document.createElement('i');
      col.className = 'day';
      col.title = `${d.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' })} · ${v.words.toLocaleString()} words · ${Math.round(v.ms / 60000)} min`;
      bar.style.height = v.words ? Math.max(4, (v.words / max) * 100) + '%' : '';
      if (d.toDateString() === new Date().toDateString()) col.classList.add('today');
      col.append(bar);
      chart.append(col);
    }
  }

  $('libBtn').addEventListener('click', () => openPanel('library'));
  $('statsBtn').addEventListener('click', () => openPanel('stats'));
  $('panelClose').addEventListener('click', () => panel.close());
  panel.addEventListener('click', (ev) => {
    if (ev.target === panel) return panel.close();   // the backdrop
    if (ev.target.closest('[data-tab]')) return showTab(ev.target.closest('[data-tab]').dataset.tab);
    const open = ev.target.closest('[data-open]'), del = ev.target.closest('[data-del]');
    if (open) openBook(open.dataset.open).then(() => panel.close());
    else if (del) removeBook(del.dataset.del);
    else if (ev.target.closest('#libOpen')) { panel.close(); $('file').click(); }
  });

  function srcMeta() {
    const n = parse($('src').value).length;
    $('srcMeta').textContent = n ? `${n.toLocaleString()} words · ${clock((n / state.wpm) * 60)} at ${state.wpm} wpm` : '';
  }

  async function openFile(f) {
    if (!f) return;
    if (!ready) return toast('Still loading your library, try again in a moment');
    if (panel.open) panel.close();
    $('editor').hidden = true;
    const kind = /\.epub$/i.test(f.name) || f.type === 'application/epub+zip' ? 'epub'
      : /\.pdf$/i.test(f.name) || f.type === 'application/pdf' ? 'pdf'
      : /^text\/|json|xml|markdown/.test(f.type) || /\.(txt|md|markdown|text|csv|html?)$/i.test(f.name) ? 'text' : null;
    if (!kind) return toast('Open a text, EPUB or PDF file');
    if (playing) pause();
    try {
      if (kind === 'text') {
        let t = await f.text();
        if (/\.html?$/i.test(f.name) || f.type === 'text/html') t = new DOMParser().parseFromString(t, 'text/html').body.innerText;
        return addBook({ text: t, title: f.name.replace(/\.[^.]+$/, '') }, `Opened ${f.name}`);
      }
      toast(`Opening ${f.name}…`, true);
      const d = await window.WPMFormats[kind](f, (m) => toast(m, true));
      const n = parse(d.text).length;
      await addBook(d, `Opened ${d.title} · ${n.toLocaleString()} words${d.chapters.length ? ` · ${d.chapters.length} chapters` : ''}`);
    } catch (err) {
      toast(err?.message || `Couldn’t open ${f.name}`);
    }
  }

  // ---------- wiring ----------
  $('play').addEventListener('click', toggle);
  $('restart').addEventListener('click', () => seek(0));
  $('speed').addEventListener('input', (ev) => setSpeed(Number(ev.target.value)));
  $('pauses').addEventListener('change', (ev) => { state.pauses = ev.target.checked; if (playing) restartClock(); save(); paint(); });
  $('ramp').addEventListener('change', (ev) => { state.ramp = ev.target.checked; if (!state.ramp) rampAt = 0; if (playing) restartClock(); save(); paint(); });
  $('edit').addEventListener('click', openEditor);
  $('open').addEventListener('click', () => $('file').click());
  $('file').addEventListener('change', (ev) => { openFile(ev.target.files[0]); ev.target.value = ''; });
  $('done').addEventListener('click', closeEditor);
  $('clear').addEventListener('click', () => { $('src').value = ''; srcMeta(); $('src').focus(); });
  $('src').addEventListener('input', srcMeta);
  $('stage').addEventListener('click', toggle);
  $('toc').addEventListener('change', (ev) => { seek(doc.chapters[ev.target.value].i); ev.target.blur(); });

  for (const b of document.querySelectorAll('[data-step]')) {
    b.addEventListener('click', () => {
      const d = Number(b.dataset.d);
      b.dataset.step === 'chunk' ? setChunk(state.chunk + d) : setSize(state.size + d);
    });
  }
  for (const b of document.querySelectorAll('[data-mode]')) {
    b.addEventListener('click', () => setMode(b.dataset.mode));
  }
  function setMode(m) {
    state.mode = m;
    shown = { a: win.a, b: win.b };   // repaint every rendered word when coming back to the text
    save();
    paint(true);
  }
  $('theme').addEventListener('click', () => {
    state.theme = THEMES[(THEMES.indexOf(state.theme) + 1) % THEMES.length];
    if (state.theme === 'auto') delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = state.theme;
    save(); paint();
  });

  function setFont(f) {
    state.font = FONTS.includes(f) ? f : 'serif';
    shown = { a: win.a, b: win.b };
    save();
    document.fonts?.ready.then(() => paint(true));   // lines rewrap, so the chunk and the scroll may move
    paint(true);
  }
  function setHue(h) { state.hue = h; save(); paint(); }
  for (const el of document.querySelectorAll('[data-style-opt]')) el.addEventListener('click', () => setStyle(el.dataset.styleOpt));
  let resizeFrame = 0;   // lines rewrap: move the highlight block with them
  window.addEventListener('resize', () => { resizeFrame ||= requestAnimationFrame(() => { resizeFrame = 0; boxAt = null; paint(); }); });

  // ---------- web pages ----------
  async function openLink(link) {
    if (!ready) return toast('Still loading your library, try again in a moment');
    if (panel.open) panel.close();
    if ($('linkDlg').open) $('linkDlg').close();
    $('editor').hidden = true;
    if (playing) pause();
    const href = window.WPMFormats.asUrl(link);
    const had = href && lib.find((b) => b.src === href);
    if (had) { await openBook(had.id); return toast(`“${label(had)}” is already in your library`); }
    try {
      const d = await window.WPMFormats.url(link, (m) => toast(m, true));
      const n = parse(d.text).length;
      await addBook(d, `Opened ${d.title} · ${n.toLocaleString()} words · ${clock((n / state.wpm) * 60)}`);
    } catch (err) {
      toast(err?.message || 'Couldn’t open that page');
    }
  }
  const isLink = (t) => /^\s*(https?:\/\/|www\.)\S+\s*$/i.test(t || '');
  function askLink() {
    if (!ready) return;
    if (panel.open) panel.close();
    if (playing) pause();
    $('linkUrl').value = '';
    $('linkDlg').showModal();
    $('linkUrl').focus();
  }
  $('link').addEventListener('click', askLink);
  $('linkCancel').addEventListener('click', () => $('linkDlg').close());
  $('linkForm').addEventListener('submit', (ev) => {
    ev.preventDefault();
    const v = $('linkUrl').value.trim();
    if (!window.WPMFormats.asUrl(v)) return toast('That doesn’t look like a web address');
    openLink(v);
  });
  $('linkDlg').addEventListener('click', (ev) => { if (ev.target === $('linkDlg')) $('linkDlg').close(); });   // the backdrop
  // paste a link (or a passage) anywhere outside a text box to read it
  document.addEventListener('paste', (ev) => {
    const t = ev.target instanceof Element ? ev.target : document.body;
    if (t.closest('textarea, input, dialog') || !ready) return;
    const v = ev.clipboardData?.getData('text') || '';
    if (isLink(v)) { ev.preventDefault(); openLink(v.trim()); }
    else if (countWords(v) >= 20) { ev.preventDefault(); addBook({ text: v }, `Pasted ${countWords(v).toLocaleString()} words`); }
  });
  for (const el of document.querySelectorAll('.look [data-font]')) el.addEventListener('click', () => setFont(el.dataset.font));
  for (const c of COLORS) {
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'radio');
    b.dataset.hue = c.hue; b.title = b.ariaLabel = c.name;
    b.style.setProperty('--h', c.hue);
    b.addEventListener('click', () => setHue(c.hue));
    $('swatches').append(b);
  }

  $('text').addEventListener('click', (ev) => {
    const more = ev.target.closest('[data-seek]');
    if (more) { seek(Number(more.dataset.seek)); window.scrollTo({ top: $('text').offsetTop - 16 }); return; }
    const w = ev.target.closest('.w');
    if (w && !getSelection().toString()) seek(Number(w.dataset.i), false);
  });

  // the progress bar seeks; dragging scrubs
  const scrub = (ev) => {
    const r = $('track').getBoundingClientRect();
    seek(Math.round(((ev.clientX - r.left) / r.width) * words.length));
  };
  $('track').addEventListener('pointerdown', (ev) => {
    $('track').setPointerCapture(ev.pointerId);
    scrub(ev);
    const move = (e) => scrub(e);
    $('track').addEventListener('pointermove', move);
    $('track').addEventListener('pointerup', () => $('track').removeEventListener('pointermove', move), { once: true });
  });

  // mouse clicks shouldn't leave focus on a button, or Space would press it again instead of play/pause
  document.addEventListener('click', (ev) => { if (ev.detail > 0) ev.target.closest('button')?.blur(); });

  document.addEventListener('keydown', (ev) => {
    if (panel.open || $('linkDlg').open || !ready) return;   // dialogs handle their own keys (Esc closes them)
    const t = ev.target instanceof Element ? ev.target : document.body;
    if (t.matches('textarea')) {
      if (ev.key === 'Escape' || (ev.key === 'Enter' && (ev.metaKey || ev.ctrlKey))) { ev.preventDefault(); closeEditor(); }
      return;
    }
    if (t.matches('select, input:not([type=range]):not([type=checkbox])')) return;
    if (ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (t.matches('button') && (ev.key === ' ' || ev.key === 'Enter')) return;
    const k = ev.key;
    const fine = ev.shiftKey ? 1 : 10;
    const act = {
      ' ': toggle,
      ArrowLeft: () => setSpeed(state.wpm - fine),
      ArrowRight: () => setSpeed(state.wpm + fine),
      ArrowUp: () => setChunk(state.chunk + 1),
      ArrowDown: () => setChunk(state.chunk - 1),
      '[': () => { let s = sentenceStart(Math.min(state.pos, words.length - 1)); if (state.pos - s < state.chunk + 1) s = sentenceStart(Math.max(0, s - 1)); seek(s); },
      ']': () => { let e = state.pos; while (e < words.length && !endsSentence(e)) e++; seek(e + 1); },
      r: () => seek(0),
      f: () => setMode(state.mode === 'guide' ? 'flash' : 'guide'),
      e: openEditor,
      o: () => $('file').click(),
      l: () => openPanel('library'),
      s: () => openPanel('stats'),
      t: () => setFont(FONTS[(FONTS.indexOf(state.font) + 1) % FONTS.length]),
      b: () => setStyle(state.style === 'bold' ? 'highlight' : 'bold'),
      u: askLink,
      c: () => { const i = COLORS.findIndex((c) => c.hue === state.hue); setHue(COLORS[(i + 1) % COLORS.length].hue); },
      ',': () => setSize(state.size - 1), '<': () => setSize(state.size - 1),
      '.': () => setSize(state.size + 1), '>': () => setSize(state.size + 1),
    }[k.length === 1 ? k.toLowerCase() : k];
    if (!act || (t.matches('input[type=range]') && k.startsWith('Arrow'))) return;
    ev.preventDefault();
    act();
  });

  // drop a file anywhere
  let dragDepth = 0;
  const hasFile = (ev) => [...(ev.dataTransfer?.types || [])].includes('Files');
  document.addEventListener('dragenter', (ev) => { if (hasFile(ev)) { dragDepth++; $('drop').hidden = false; } });
  document.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
  document.addEventListener('dragover', (ev) => { if (hasFile(ev)) ev.preventDefault(); });
  const hasLink = (ev) => [...(ev.dataTransfer?.types || [])].includes('text/uri-list');
  document.addEventListener('dragover', (ev) => { if (!hasFile(ev) && hasLink(ev) && !ev.target.closest?.('textarea')) ev.preventDefault(); });
  document.addEventListener('drop', (ev) => {
    if (!hasFile(ev) && hasLink(ev) && !ev.target.closest?.('textarea')) {
      ev.preventDefault();
      const u = ev.dataTransfer.getData('text/uri-list').split('\n').find((l) => l && !l.startsWith('#'));
      if (u) openLink(u.trim());
    }
  });
  document.addEventListener('drop', (ev) => {
    if (!hasFile(ev)) return;
    ev.preventDefault();
    dragDepth = 0; $('drop').hidden = true;
    openFile(ev.dataTransfer.files[0]);
  });

  let installEvent = null;
  window.addEventListener('beforeinstallprompt', (ev) => { ev.preventDefault(); installEvent = ev; $('install').hidden = false; });
  $('install').addEventListener('click', () => { installEvent?.prompt(); $('install').hidden = true; });

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) { save(); saveStats(); }
    else if (playing) wake(true);   // the lock is dropped whenever the page is hidden
  });
  window.addEventListener('pagehide', () => { save(); saveStats(); });

  function refreshLib() {
    if (store.db) store.all().then((l) => { lib = l; if (panel.open && !$('libView').hidden) renderLibrary(); }).catch(() => {});
  }
  // another tab changed settings, its place in a book, the library or the stats
  window.addEventListener('storage', (ev) => {
    if (!ready) return;
    if (ev.key === STATS) { if (panel.open && !$('statsView').hidden) renderStats(); return; }
    if (ev.key === LIB) return refreshLib();
    if (ev.key !== KEY) return;
    refreshLib();
    if (playing) return;
    // each tab keeps its own open book; the place only follows when both are in the same one
    const { pos, book, ...rest } = load();
    Object.assign(state, rest);
    if (book === state.book && pos !== state.pos) { state.pos = Math.min(pos, words.length); sought = true; }   // not our own pause point: no rewind
    paint();
  });

  // Shared to the installed app, or opened as ?text=…: read that.
  const q = new URLSearchParams(location.search);
  const shared = [q.get('text'), q.get('url')].filter(Boolean).join('\n\n');
  if (location.search) history.replaceState(null, '', location.pathname);

  // Move the single document an earlier version kept in localStorage into the library, then forget it there.
  // It is only forgotten once it is safely in the library (or is just the untouched sample, or is already there).
  async function migrate() {
    let old = null;
    try { const d = JSON.parse(localStorage.getItem(DOC)); if (d && typeof d.text === 'string') old = d; } catch {}
    if (!old && typeof state.text === 'string') old = { text: state.text };   // earlier still kept it in the settings
    if (old) {
      const text = norm(old.text), hash = hashOf(text);
      if (countWords(text) && !(text === SAMPLE && !old.title) && !lib.some((b) => b.hash === hash)) {
        const now = Date.now();
        const rec = { id: newId(), title: old.title || '', text, chapters: old.chapters || [], pos: state.pos, words: countWords(text), hash, snip: snipOf(text), addedAt: now, openedAt: now };
        if (!(await store.put(rec))) return;   // couldn't keep it: leave the old copy where it is
        state.book = rec.id;
        lib.push(metaOf(rec));
      }
    }
    delete state.text;
    try { localStorage.removeItem(DOC); } catch {}
    writeState();
  }

  async function init() {
    try {
      const opened = await store.open();
      if (opened === 'timeout') {   // slow, not absent: don't mistake it for an empty library, or overwrite the saved place
        frozen = true;
        doc = { id: null, title: '', text: '', chapters: [], pos: 0 };
        buildText();
        $('text').innerHTML = '<p class="meta">Library unavailable. Reload to try again.</p>';
        paint();
        return toast('Library unavailable — reload to try again', true);
      }
      if (opened === 'ok') {
        lib = await store.all();
        await migrate();
      } else {   // no IndexedDB: the one document in localStorage, as before
        try { const d = JSON.parse(localStorage.getItem(DOC)); if (d && typeof d.text === 'string') store.mem.set(d.id ||= newId(), { title: '', chapters: [], pos: state.pos, words: countWords(d.text), hash: hashOf(d.text), snip: snipOf(d.text), addedAt: 0, openedAt: 0, ...d }); } catch {}
        lib = await store.all();
      }
      await showLatest(state.book);   // for a share too: this writes back the place in the book we're leaving
      ready = true;
      if (shared) {
        // a share is often just a link (sometimes with the page's title as the text): read the page itself
        const link = q.get('url') || (isLink(q.get('text')) ? q.get('text') : '');
        if (link && (!q.get('text') || isLink(q.get('text')) || countWords(q.get('text')) < 30)) await openLink(link.trim());
        else await addBook({ text: shared, title: q.get('title') || '' });
      }
    } catch {
      frozen = true;   // something unexpected: show the sample, but don't overwrite what's saved
      activate({ id: null, title: '', text: SAMPLE, chapters: [], pos: 0 }, 0, false);
      ready = true;
    }
    paint(state.pos > 0);
  }

  if (state.theme !== 'auto') document.documentElement.dataset.theme = state.theme;
  init();

  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
})();
