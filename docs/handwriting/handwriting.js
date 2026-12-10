/*
Handwriting (chunom.org/apps/handwriting/): Chữ Nôm written by hand in a pad, the text copied. The recognizer is a model that reads the strokes in
their order (recognizer.js, in a worker); its file is a sealed file of chunom.org (js/sealed.js of chunom.org opens it). Its candidates are weighed
with how often a character is in the texts (char-frequency.txt) and how often it was taken here, and put in their context (a character that makes a
word of the dictionary of js/ime.js with the characters before the cursor comes first).

While writing, the first candidate stands at the cursor (a preview); 1.5 s after the last stroke it is taken (the strokes fade out in the last
second; a new stroke stops that and the time starts again). A tap on another candidate takes that one at once. The candidates stay after
taking: a tap on one of them later replaces the character taken (until the next character is written). The button ⏸ on the pad stops the
automatic taking: then only a tap takes a candidate.
*/
(() => {
  const sealed = window.Sealed ? Sealed.claim() : null;   // at the top level, while the page loads

  const MODEL = '/chunom/js/handwriting-model.sealed';
  const FREQ = '/apps/handwriting/char-frequency.txt';
  const DICT = 'https://cdn.qatt.org/dict/dict-ime.json';
  const TAKE_MS = 1500, FADE_MS = 1000;            // taken 1.5 s after the last stroke, the strokes fade out in the last second
  const POOL = 200, SHOWN = 20, CONTEXT = 10;      // candidates weighed, shown, put in their context
  const FREQ_WEIGHT = 0.5, FREQ_ALPHA = 0.5, USE_COUNTS = 10, PART_PENALTY = 2;   // as the keyboard NomKey
  const KEY = 'qattHandwriting1';

  const $ = id => document.getElementById(id);
  const screen = $('screen'), textEl = $('text'), countEl = $('count'), msEl = $('ms'), cands = $('cands'), canvas = $('pad'), padWrap = $('pad-wrap');
  const fontSelect = $('font'), pauseBtn = $('pause'), status = $('status');
  const t = (en, vi) => (window.Lang && Lang.t) ? Lang.t(en, vi) : en;

  // ---- state: the text (code points), the cursor, the strokes in the pad, the candidates, the use of characters, kept in this browser
  let state = { text: [], cursor: 0, font: '', paused: false, use: {} };
  try { Object.assign(state, JSON.parse(localStorage.getItem(KEY) || '{}')); } catch { /* storage blocked */ }
  state.text = Array.isArray(state.text) ? state.text : [];
  state.cursor = Math.max(0, Math.min(state.cursor | 0, state.text.length));
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* ignore */ } };

  let strokes = [], current = null, list = [], pending = null;   // list: the candidates [{ cp, ch, reading }]; pending: the first, shown at the cursor
  // the character taken last, while its candidates are still shown: a tap on one of them replaces it (at any time, until new strokes are
  // recognised, the text is cleared or a Backspace deletes text)
  let taken = null;   // { at: its place in the text, ch }

  // ---- the fonts: the CJK fonts of js/fonts.js (as the seal generator), Pen first
  const fonts = (typeof qattFontsShown === 'function' ? qattFontsShown() : (window.QATT_FONTS || [])).filter(f => f.cjk);
  for (const f of fonts) fontSelect.append(new Option(f.label, f.family));
  if (fonts.length) fontSelect.value = fonts.some(f => f.family === state.font) ? state.font : (fonts.find(f => f.family === 'Pen') || fonts[0]).family;
  const setFont = () => {
    state.font = fontSelect.value; save();
    const fam = state.font ? `"${state.font}", var(--font-cjk), serif` : 'var(--font-cjk), serif';
    screen.style.fontFamily = fam; cands.style.setProperty('--cand-font', fam);
  };
  fontSelect.addEventListener('change', setFont);
  setFont();

  // ---- the text with a simulated cursor (no field: the keyboard of a phone stays closed)
  function render() {
    textEl.textContent = '';
    const shown = state.text.slice();
    state.text.forEach((ch, i) => {
      if (i === state.cursor) addCursor();
      const s = document.createElement('span'); s.className = 'ch'; s.textContent = ch; s.dataset.i = i; textEl.append(s);
    });
    if (state.cursor >= state.text.length) addCursor();
    const n = shown.length;
    countEl.textContent = n === 1 ? t('1 character', '1 chữ') : t(`${n} characters`, `${n} chữ`);
    function addCursor() {
      if (pending) { const p = document.createElement('span'); p.className = 'pre'; p.textContent = pending.ch; textEl.append(p); }
      const c = document.createElement('span'); c.className = 'caret'; textEl.append(c);
    }
    const caret = textEl.querySelector('.caret');
    if (caret) caret.scrollIntoView({ block: 'nearest' });
  }
  textEl.addEventListener('click', e => {   // a tap on a character: the cursor before or after it (the nearer side); elsewhere: at the end
    const s = e.target.closest('.ch');
    take();
    if (s) { const r = s.getBoundingClientRect(); state.cursor = +s.dataset.i + (e.clientX > r.left + r.width / 2 ? 1 : 0); }
    else state.cursor = state.text.length;
    save(); render();
  });

  function insert(ch) {
    state.text.splice(state.cursor, 0, ch); state.cursor++;
    const cp = ch.codePointAt(0); state.use[cp] = (state.use[cp] || 0) + 1;
    save();
  }

  // ---- data: the frequencies (character TAB count, a part of characters: TAB 0 TAB part), the dictionary (readings, words)
  const freq = new Map(), parts = new Set();
  const freqReady = fetch(FREQ).then(r => r.text()).then(txt => {
    for (const line of txt.split('\n')) {
      if (!line || line[0] === '#') continue;
      const [ch, n, kind] = line.split('\t'); const cp = ch.codePointAt(0);
      if (kind === 'part') parts.add(cp); else freq.set(cp, +n);
    }
  }).catch(() => {});
  const readingOf = new Map(), words = new Set();
  const syllables = key => key.replace(/([^\s])(?=\p{Lu})/gu, '$1 ').toLowerCase();
  const dictReady = fetch(DICT).then(r => r.json()).then(d => {
    for (const src of d.order || Object.keys(d.sources || {})) {
      const items = d.sources[src] && d.sources[src].items;
      if (!items) continue;
      for (const it of items.split('|')) {
        const k = it.indexOf(':'); if (k < 0) continue;
        const glyphs = it.slice(k + 1), chars = Array.from(glyphs);
        if (chars.length === 1) { if (!readingOf.has(glyphs)) readingOf.set(glyphs, syllables(it.slice(0, k))); }
        else if (chars.length <= 4) words.add(glyphs);
      }
    }
  }).catch(() => {});

  // ---- the model: the sealed file, opened here, computed in a worker
  const worker = new Worker('/apps/handwriting/recognizer.js');
  let ready = false, asked = 0, answered = 0;
  const waiting = new Map();
  worker.onmessage = e => {
    const d = e.data;
    if (d.ready) { ready = true; padWrap.classList.remove('loading'); status.textContent = ''; if (strokes.length) recognize(); return; }
    const w = waiting.get(d.id); waiting.delete(d.id);
    if (w) w(d.results || []);
  };
  (async () => {
    padWrap.classList.add('loading'); status.textContent = t('Loading the recognition…', 'Đang tải bộ nhận dạng…');
    try {
      if (!sealed) throw Object.assign(new Error('no sealed.js'), { code: 'format' });
      const bytes = await sealed.bytes(MODEL);
      const buf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      worker.postMessage({ model: buf }, [buf]);
    } catch (err) {
      status.textContent = err && err.code === 'login' ? t('Please sign in to use the recognition.', 'Hãy đăng nhập để dùng bộ nhận dạng.')
        : t('The recognition could not be loaded.', 'Không tải được bộ nhận dạng.');
      console.error(err);
    }
  })();

  // ---- recognition: after every stroke; the likeliest POOL weighed, the first CONTEXT put in their context
  // only the newest strokes are computed: while the worker is busy a new stroke only asks, and is computed when the answer comes
  let busy = false;
  async function recognize() {
    if (!ready || !strokes.length) return;
    const id = ++asked;
    if (busy) return;
    busy = true;
    const sent = performance.now();
    let results = await new Promise(ok => { waiting.set(id, ok); worker.postMessage({ id, strokes: strokes.slice(), limit: POOL }); });
    busy = false;
    if (id !== asked) { if (strokes.length) recognize(); return; }   // written on meanwhile: now the newest
    if (!strokes.length) return;
    msEl.textContent = `${Math.round(performance.now() - sent)} ms`;   // how long the recognition took (the worker and the way there and back)
    await Promise.all([freqReady, dictReady]);
    // 爫 is the radical; the character làm is 𫜵 (U+2B735) since Unicode 13: offered right before it
    if (results.some(r => r[0] === 0x722B) && !results.some(r => r[0] === 0x2B735))
      results = results.flatMap(r => r[0] === 0x722B ? [[0x2B735, r[1]], r] : [r]);
    const scored = results.map(([cp, p]) => ({
      cp, ch: String.fromCodePoint(cp),
      s: Math.log(Math.max(p, 1e-30)) + FREQ_WEIGHT * Math.log((freq.get(cp) || 0) + FREQ_ALPHA + USE_COUNTS * (state.use[cp] || 0)) - (parts.has(cp) ? PART_PENALTY : 0),
    })).sort((a, b) => b.s - a.s);
    const before = state.text.slice(Math.max(0, state.cursor - 3), state.cursor).join('');
    const ctx = c => { for (let n = Array.from(before).length; n > 0; n--) if (words.has(Array.from(before).slice(-n).join('') + c.ch)) return n; return 0; };
    const head = scored.slice(0, CONTEXT).map((c, i) => ({ c, i, n: ctx(c) })).sort((a, b) => b.n - a.n || a.i - b.i).map(x => x.c);
    list = head.concat(scored.slice(CONTEXT)).slice(0, SHOWN); taken = null;
    for (const c of list) c.reading = readingOf.get(c.ch) || '';
    pending = list[0] || null;
    answered = id;
    showCands(); render();
    if (takeWhenAnswered) { takeWhenAnswered = false; take(); }
  }

  function showCands() {
    cands.textContent = '';
    list.forEach((c, i) => {
      const b = document.createElement('button'); b.type = 'button'; b.className = 'cand' + (i === 0 ? ' first' : '');
      const r = document.createElement('span'); r.className = 'r';
      if (c.reading && window.Readings && Readings.fill) Readings.fill(r, c.reading); else r.textContent = c.reading || ' ';
      const g = document.createElement('span'); g.className = 'g'; g.textContent = c.ch;
      b.append(r, g);
      if (!strokes.length && taken) b.classList.toggle('first', c.ch === taken.ch);
      b.onclick = () => {
        if (strokes.length) { pending = c; take(); return; }
        if (taken && state.text[taken.at] === taken.ch && c.ch !== taken.ch) replaceTaken(c.ch);
      };
      cands.append(b);
    });
    cands.scrollLeft = 0;
    showLook();
  }

  // ---- the button Search: the character chosen (the preview while writing, else the one taken): its popup of the dictionary (js/detail.js of
  // chunom.org, loaded when it is first wanted), with its character and the reading shown (?detail=…&r=… in the address while it is open)
  const look = $('look');
  const chosen = () => strokes.length ? pending : (taken && list.find(c => c.ch === taken.ch)) || null;
  function showLook() {
    const c = list.length ? chosen() : null;
    look.hidden = !c;
  }
  let detailJs = null;
  const loadDetail = () => detailJs || (detailJs = new Promise((ok, fail) => {
    if (window.ChunomDetail) { ok(); return; }
    const sc = document.createElement('script'); sc.src = '/chunom/js/detail.js'; sc.onload = ok; sc.onerror = fail; document.head.append(sc);
  }).then(() => {
    ChunomDetail.get().configure({
      urlFor: (nom, reading) => {   // the address of the open popup: this page with the character and its reading
        const u = new URL(location.pathname, location.href); u.searchParams.set('detail', nom); if (reading) u.searchParams.set('r', reading); return u;
      },
    });
  }));
  const openDetail = (ch, reading) => loadDetail().then(() => ChunomDetail.open(ch, null, null, reading || null)).catch(e => console.error(e));
  look.onclick = () => { const c = chosen(); if (c) openDetail(c.ch, c.reading); };
  {   // opened by its address (?detail=字&r=…): the popup at once, the address of the page without them under it (Back closes it)
    const q = new URLSearchParams(location.search), d = q.get('detail');
    if (d && /^[^\x00-\x7f]+$/.test(d)) { history.replaceState(null, '', location.pathname); openDetail(d, q.get('r')); }
  }
  document.addEventListener('readingschange', showCands);

  // ---- taking: the preview into the text, the pad and the candidates emptied
  let takeWhenAnswered = false;
  function take() {
    stopTimer();
    if (!strokes.length) return;
    if (answered !== asked || !pending) { if (ready) takeWhenAnswered = true; return; }   // the answer to the last stroke is still coming
    taken = { at: state.cursor, ch: pending.ch };
    insert(pending.ch);
    clearPad(true);
  }
  // another candidate in place of the character taken last (its use moves to the new one)
  function replaceTaken(ch) {
    const old = taken.ch.codePointAt(0), cp = ch.codePointAt(0);
    if (state.use[old] > 1) state.use[old]--; else delete state.use[old];
    state.use[cp] = (state.use[cp] || 0) + 1;
    state.text[taken.at] = ch; taken.ch = ch;
    save(); showCands(); render();
  }
  // the pad emptied; keep: the candidates stay (after taking), else they go too
  function clearPad(keep) {
    strokes = []; current = null; pending = null; asked++; answered = asked; takeWhenAnswered = false;
    if (!keep) { list = []; taken = null; }
    stopTimer(); draw(); showCands(); render();
  }

  // ---- the timer: TAKE_MS after the last stroke; the strokes fade out in the last FADE_MS; a new stroke stops it
  let fadeTimer = 0, takeTimer = 0;
  function startTimer() {
    stopTimer();
    if (state.paused || !strokes.length) return;
    fadeTimer = setTimeout(() => canvas.classList.add('fading'), TAKE_MS - FADE_MS);
    takeTimer = setTimeout(take, TAKE_MS);
  }
  function stopTimer() { clearTimeout(fadeTimer); clearTimeout(takeTimer); canvas.classList.remove('fading'); }
  canvas.style.setProperty('--fade', FADE_MS + 'ms');

  pauseBtn.onclick = () => {
    state.paused = !state.paused; save(); showPause();
    if (state.paused) stopTimer(); else startTimer();
  };
  function showPause() {
    pauseBtn.classList.toggle('on', state.paused);
    pauseBtn.querySelector('i').className = state.paused ? 'bi bi-play-fill' : 'bi bi-pause-fill';
    pauseBtn.title = state.paused ? t('Take automatically again', 'Tự động nhận lại') : t('Pause taking automatically', 'Tạm dừng tự động nhận');
  }
  showPause();

  // ---- the pad: strokes with the pointer (finger, pen, mouse), in the units of the canvas
  const ctx2 = canvas.getContext('2d');
  function size() {
    const r = canvas.getBoundingClientRect(), d = window.devicePixelRatio || 1;
    canvas.width = Math.round(r.width * d); canvas.height = Math.round(r.height * d);
    draw();
  }
  function draw() {
    ctx2.clearRect(0, 0, canvas.width, canvas.height);
    const w = Math.max(2.5, canvas.width / 90);
    ctx2.lineWidth = w; ctx2.lineCap = 'round'; ctx2.lineJoin = 'round';
    ctx2.strokeStyle = getComputedStyle(canvas).getPropertyValue('--pen').trim() || '#1f1a14';
    for (const s of current ? strokes.concat([current]) : strokes) {
      ctx2.beginPath();
      if (s.length === 2) { ctx2.arc(s[0], s[1], w / 2, 0, 2 * Math.PI); ctx2.fillStyle = ctx2.strokeStyle; ctx2.fill(); continue; }
      ctx2.moveTo(s[0], s[1]); for (let i = 2; i < s.length; i += 2) ctx2.lineTo(s[i], s[i + 1]); ctx2.stroke();
    }
  }
  const point = e => { const r = canvas.getBoundingClientRect(), d = canvas.width / r.width; return [(e.clientX - r.left) * d, (e.clientY - r.top) * d]; };
  canvas.addEventListener('pointerdown', e => {
    if (e.button > 0) return;
    e.preventDefault(); canvas.setPointerCapture(e.pointerId);
    stopTimer();   // the strokes back to full opacity, the time starts again after this stroke
    if (!strokes.length && taken) { list = []; taken = null; showCands(); }   // a new character: the candidates of the one before go
    current = point(e); draw();
  });
  canvas.addEventListener('pointermove', e => {
    if (!current) return;
    for (const ev of e.getCoalescedEvents ? e.getCoalescedEvents() : [e]) current.push(...point(ev));
    draw();
  });
  const up = () => {
    if (!current) return;
    strokes.push(current); current = null; draw();
    recognize(); startTimer();
  };
  canvas.addEventListener('pointerup', up); canvas.addEventListener('pointercancel', up);
  new ResizeObserver(size).observe(canvas);

  // ---- the keys
  function backspace() {
    if (strokes.length) {   // the last stroke first
      strokes.pop(); stopTimer();
      if (!strokes.length) { clearPad(); return; }
      draw(); recognize(); startTimer(); return;
    }
    if (state.cursor > 0) { state.text.splice(state.cursor - 1, 1); state.cursor--; save(); if (taken) clearPad(); else render(); }
  }
  const move = d => { take(); state.cursor = Math.max(0, Math.min(state.text.length, state.cursor + d)); save(); render(); };
  $('left').onclick = () => move(-1);
  $('right').onclick = () => move(1);
  $('back').onclick = backspace;
  $('space').onclick = () => {   // with strokes on the pad: the preview is taken at once (as after the 1.5 s, no space); else an ideographic space at the cursor
    if (strokes.length) { take(); return; }
    if (taken && taken.at >= state.cursor) taken.at++;
    state.text.splice(state.cursor, 0, '\u3000'); state.cursor++;
    save(); render();
  };
  $('clear').onclick = () => {
    if (!state.text.length && !strokes.length) return;
    if (!confirm(t('Clear the whole text?', 'Xoá toàn bộ văn bản?'))) return;
    state.text = []; state.cursor = 0; save(); clearPad();
  };
  const copyBtn = $('copy');
  copyBtn.onclick = async () => {
    take();
    try { await navigator.clipboard.writeText(state.text.join('')); } catch {
      const a = document.createElement('textarea'); a.value = state.text.join(''); a.setAttribute('readonly', ''); a.style.position = 'fixed'; a.style.opacity = '0';
      document.body.append(a); a.select(); document.execCommand('copy'); a.remove();
    }
    copyBtn.classList.add('done'); setTimeout(() => copyBtn.classList.remove('done'), 1600);
  };
  document.addEventListener('keydown', e => {   // a keyboard where there is one
    if (e.target.closest('select, input, textarea') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === 'Backspace') { e.preventDefault(); backspace(); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); move(-1); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); move(1); }
    else if (e.key === 'Enter' || e.key === ' ') { if (strokes.length) { e.preventDefault(); take(); } }
    else if (e.key === 'Escape' && strokes.length) { e.preventDefault(); clearPad(); }
  });
  document.addEventListener('langchange', () => { render(); showPause(); });

  render();
})();
