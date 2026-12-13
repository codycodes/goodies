// Goodies: punch cards, gift cards and points, with a scanner and arrival reminders.
// Data lives on this device (IndexedDB). Home Assistant sync is optional and
// is what makes reminders fire in the background (see ha/goodies.yaml).

const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const h = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
const now = () => Date.now();

const KINDS = {
  punch: { emoji: '☕', label: 'Punch card' },
  balance: { emoji: '💳', label: 'Gift card' },
  points: { emoji: '⭐', label: 'Points' },
  member: { emoji: '🪪', label: 'Membership' },
};
const COLORS = ['#e4572e', '#f3a712', '#2a9d8f', '#264653', '#29335c', '#669bbc', '#8338ec', '#ff006e', '#6a994e', '#bc6c25', '#3d405b', '#111111'];
const FORMATS = ['QRCode', 'Code128', 'EAN13', 'UPCA', 'Code39', 'PDF417', 'Aztec', 'DataMatrix', 'ITF', 'Codabar', 'EAN8', 'UPCE', 'Code93'];
const ZONE_ICON = 'mdi:ticket-percent';
const MATRIX = new Set(['QRCode', 'MicroQRCode', 'RMQRCode', 'Aztec', 'DataMatrix', 'MaxiCode']);

/* ---------------- settings ---------------- */
const SETTINGS_KEY = 'goodies.settings';
const settings = Object.assign({
  haUrl: location.pathname.startsWith('/local/') ? location.origin : '',
  token: '',
  notify: [], // [{ person: 'person.me', service: 'notify.mobile_app_my_iphone' }]
  radius: 120,
  geo: false,
  notifiedAt: {},
  tombstones: {}, // id -> deleted time
  lastSync: 0,
  reminders: { enabled: false, shortcut: 'Goodies Sync', list: 'Goodies', pushed: {} },
}, JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}'));
const saveSettings = () => localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));

/* ---------------- storage ---------------- */
let dbp;
function db() {
  dbp ??= new Promise((res, rej) => {
    const r = indexedDB.open('goodies', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('cards', { keyPath: 'id' });
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
  return dbp;
}
async function tx(mode, fn) {
  const d = await db();
  return new Promise((res, rej) => {
    const t = d.transaction('cards', mode);
    const out = fn(t.objectStore('cards'));
    t.oncomplete = () => res(out?.result ?? out);
    t.onerror = () => rej(t.error || new Error('Storage error'));
    t.onabort = () => rej(t.error || new Error('Storage aborted'));
  });
}
// Photos are stored as bytes: some WebKit modes can't keep Blobs in IndexedDB.
async function packPhotos(photos = {}) {
  const out = {};
  for (const [k, b] of Object.entries(photos)) if (b) out[k] = b instanceof Blob ? { type: b.type || 'image/jpeg', buf: await b.arrayBuffer() } : b;
  return out;
}
function unpackPhotos(photos = {}) {
  const out = {};
  for (const [k, v] of Object.entries(photos)) if (v) out[k] = v instanceof Blob ? v : new Blob([v.buf], { type: v.type });
  return out;
}
const loadAll = async () => (await tx('readonly', (s) => s.getAll())).map((c) => ({ ...c, photos: unpackPhotos(c.photos) }));
const putCard = async (c) => { const photos = await packPhotos(c.photos); return tx('readwrite', (s) => s.put({ ...c, photos })); };
const delCard = (id) => tx('readwrite', (s) => s.delete(id));

let cards = [];
const byId = (id) => cards.find((c) => c.id === id);

async function save(card, note) {
  card.updated = now();
  if (note) {
    card.history = [{ t: card.updated, text: note }, ...(card.history || [])].slice(0, 60);
  }
  const i = cards.findIndex((c) => c.id === card.id);
  if (i >= 0) cards[i] = card; else cards.push(card);
  await putCard(card);
  scheduleSync();
}
async function remove(id) {
  cards = cards.filter((c) => c.id !== id);
  await delCard(id);
  settings.tombstones[id] = now();
  saveSettings();
  scheduleSync();
}

function newCard(partial = {}) {
  return {
    id: uid(), name: '', kind: 'punch', color: COLORS[Math.floor(Math.random() * COLORS.length)],
    have: 0, need: 10, reward: 'Free item',
    amount: 0, goal: 0,
    code: null, photos: {}, places: [], notes: '', expires: '',
    history: [], created: now(), updated: now(),
    ...partial,
  };
}

/* ---------------- formatting ---------------- */
const money = (n, currency = 'USD') => { try { return new Intl.NumberFormat(undefined, { style: 'currency', currency }).format(+n || 0); } catch { return `${(+n || 0).toFixed(2)} ${currency}`; } };
function summary(c) {
  switch (c.kind) {
    case 'punch': {
      const left = Math.max(0, c.need - c.have);
      return left === 0 ? `${c.have}/${c.need} · reward ready: ${c.reward}` : `${c.have}/${c.need} punches · ${left} to ${c.reward}`;
    }
    case 'balance': return `${money(c.amount, c.currency)} left`;
    case 'points': return c.goal ? `${c.amount} / ${c.goal} pts${c.reward ? ` for ${c.reward}` : ''}` : `${c.amount} pts`;
    default: return 'Member card';
  }
}
function bigValue(c) {
  if (c.kind === 'punch') return `${c.have}<span style="opacity:.6">/${c.need}</span>`;
  if (c.kind === 'balance') return money(c.amount, c.currency);
  if (c.kind === 'points') return `${c.amount}<span style="opacity:.6"> pts</span>`;
  return '';
}
function progress(c) {
  if (c.kind === 'punch') return Math.min(1, c.have / (c.need || 1));
  if (c.kind === 'points' && c.goal) return Math.min(1, c.amount / c.goal);
  return null;
}
const isReady = (c) => (c.kind === 'punch' && c.have >= c.need) || (c.kind === 'points' && c.goal && c.amount >= c.goal);
function expiresSoon(c) {
  if (!c.expires) return null;
  const days = Math.ceil((new Date(c.expires + 'T23:59:59') - now()) / 864e5);
  if (days < 0) return 'Expired';
  if (days <= 30) return days === 0 ? 'Expires today' : `${days}d left`;
  return null;
}
const ago = (t) => {
  const s = (now() - t) / 1000;
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return new Date(t).toLocaleDateString();
};

/* ---------------- ui helpers ---------------- */
function toast(msg, ms = 2200) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(t._h);
  t._h = setTimeout(() => t.classList.remove('show'), ms);
}
const blobUrls = new Map();
function photoUrl(blob) {
  if (!blob) return '';
  if (!blobUrls.has(blob)) blobUrls.set(blob, URL.createObjectURL(blob));
  return blobUrls.get(blob);
}
function sheet(html, onMount) {
  const ov = $('#overlay');
  const wrap = document.createElement('div');
  wrap.className = 'sheet-backdrop';
  wrap.innerHTML = `<div class="sheet">${html}</div>`;
  wrap.addEventListener('click', (e) => { if (e.target === wrap) close(); });
  ov.append(wrap);
  function close() { wrap.remove(); }
  onMount?.(wrap.firstElementChild, close);
  return close;
}
function confirmSheet(title, body, okLabel = 'OK', danger = false) {
  return new Promise((res) => {
    sheet(`<h2>${h(title)}</h2><p class="muted">${h(body)}</p>
      <div class="row"><button class="btn ghost grow" data-no>Cancel</button><button class="btn grow ${danger ? 'danger' : 'primary'}" data-yes>${h(okLabel)}</button></div>`,
    (el, close) => {
      $('[data-no]', el).onclick = () => { close(); res(false); };
      $('[data-yes]', el).onclick = () => { close(); res(true); };
    });
  });
}

/* ---------------- barcodes ---------------- */
let zxReady = false;
function zx() {
  if (!zxReady) {
    ZXingWASM.prepareZXingModule({
      overrides: {
        locateFile: (path, prefix) => (path.endsWith('.wasm') ? new URL('vendor/zxing/zxing_full.wasm', location.href).href : prefix + path),
      },
    });
    zxReady = true;
  }
  return ZXingWASM;
}
async function barcodeSvg(code) {
  if (!code?.text || !code.format || code.format === 'None') return null;
  try {
    const out = await zx().writeBarcode(code.text, { format: code.format, scale: 4, addHRT: false });
    if (out.error || !out.svg) return null;
    return out.svg;
  } catch { return null; }
}
async function readFromImage(src) {
  try {
    const res = await zx().readBarcodes(src, { tryHarder: true, maxNumberOfSymbols: 1 });
    const r = res.find((x) => x.isValid && x.text);
    return r ? { text: r.text, format: r.format } : null;
  } catch (e) { console.warn(e); return null; }
}

function presentCode(card) {
  barcodeSvg(card.code).then(async (svg) => {
    const el = document.createElement('div');
    el.className = 'present' + (MATRIX.has(card.code?.format) ? ' qr' : '');
    el.innerHTML = `<div class="name">${h(card.name)}</div>${svg || ''}
      <div class="code-text">${h(card.code?.text || '')}</div><div class="hint">Tap anywhere to close · turn brightness up</div>`;
    let lock;
    try { lock = await navigator.wakeLock?.request('screen'); } catch {}
    el.onclick = () => { lock?.release?.(); el.remove(); };
    $('#overlay').append(el);
  });
}

/* ---------------- geo ---------------- */
function haversine(a, b) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (b.lat - a.lat) * rad, dLng = (b.lng - a.lng) * rad;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * rad) * Math.cos(b.lat * rad) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const fmtDist = (m) => (m < 1000 ? `${Math.round(m)} m` : `${(m / 1609.34).toFixed(1)} mi`);
let lastPos = null;
function locate(opts = {}) {
  return new Promise((res, rej) => {
    if (!navigator.geolocation) return rej(new Error('Location is not available'));
    navigator.geolocation.getCurrentPosition(
      (p) => { lastPos = { lat: p.coords.latitude, lng: p.coords.longitude, acc: p.coords.accuracy, t: now() }; res(lastPos); },
      (e) => rej(new Error(e.message || 'Location denied')),
      { enableHighAccuracy: true, timeout: 15000, maximumAge: 60000, ...opts },
    );
  });
}
function nearbyCards(pos) {
  const out = [];
  for (const c of cards) {
    for (const p of c.places || []) {
      const d = haversine(pos, p);
      if (d <= Math.max(250, (p.radius || settings.radius) * 1.5)) out.push({ card: c, place: p, d });
    }
  }
  return out.sort((a, b) => a.d - b.d);
}
async function checkNearby({ notify = true } = {}) {
  if (!settings.geo || !cards.some((c) => c.places?.length)) return [];
  let pos;
  try { pos = await locate(); } catch { return []; }
  const near = nearbyCards(pos);
  if (notify && near.length && 'Notification' in window && Notification.permission === 'granted') {
    const groups = groupBy(near, (n) => n.place.label);
    for (const [label, items] of Object.entries(groups)) {
      const key = label.toLowerCase();
      if (now() - (settings.notifiedAt[key] || 0) < 4 * 3600e3) continue;
      settings.notifiedAt[key] = now();
      saveSettings();
      const reg = await navigator.serviceWorker?.ready;
      const body = items.map((n) => `${n.card.name}: ${summary(n.card)}`).join('\n');
      const opts = { body, tag: 'goodies-' + key, data: { url: `#/card/${items[0].card.id}` }, icon: 'icon-180.png' };
      if (reg) reg.showNotification(`🎟️ You're at ${label}`, opts); else new Notification(`🎟️ You're at ${label}`, opts);
    }
  }
  return near;
}
function groupBy(arr, fn) {
  return arr.reduce((acc, x) => ((acc[fn(x)] ||= []).push(x), acc), {});
}
function parseCoords(s) {
  s = s.trim();
  const pats = [/[?&](?:ll|q|sll|daddr|center)=(-?\d+\.\d+),\s*(-?\d+\.\d+)/, /@(-?\d+\.\d+),(-?\d+\.\d+)/, /^(-?\d+\.\d+)[,\s]+(-?\d+\.\d+)$/, /!3d(-?\d+\.\d+)!4d(-?\d+\.\d+)/];
  for (const p of pats) {
    const m = s.match(p);
    if (m) return { lat: +m[1], lng: +m[2] };
  }
  return null;
}
async function geocode(q) {
  const u = new URL('https://nominatim.openstreetmap.org/search');
  u.search = new URLSearchParams({ format: 'jsonv2', limit: '6', q });
  if (lastPos) {
    const d = 0.3;
    u.searchParams.set('viewbox', [lastPos.lng - d, lastPos.lat + d, lastPos.lng + d, lastPos.lat - d].join(','));
  }
  const r = await fetch(u, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('Search failed');
  return (await r.json()).map((x) => ({ label: x.name || x.display_name.split(',')[0], addr: x.display_name, lat: +x.lat, lng: +x.lon }));
}

/* ---------------- scanner ---------------- */
// Opens the camera. Resolves { code, photos: { front, back } } or null if cancelled.
function openScanner({ want = 'both', side: onlySide = null, initial = {} } = {}) {
  return new Promise((resolve) => {
    const el = document.createElement('div');
    el.className = 'scanner';
    el.innerHTML = `
      <video playsinline muted autoplay></video>
      <div class="guide"></div>
      <div class="top">
        <button class="btn" data-close>✕</button>
        <div class="status">Starting camera…</div>
        <button class="btn" data-manual>⌨︎</button>
      </div>
      <div class="bottom">
        <div class="thumbs"></div>
        <div class="row" style="justify-content:space-between">
          <label class="btn">🖼 Upload<input type="file" accept="image/*,${want === 'both' ? PASS_ACCEPT : ''}" hidden></label>
          <button class="shutter" aria-label="Take photo of card"></button>
          <button class="btn primary" data-done>Done</button>
        </div>
        <p class="small" style="text-align:center;opacity:.8;margin:10px 0 0" data-tip></p>
      </div>`;
    $('#overlay').append(el);

    const video = $('video', el), status = $('.status', el), guide = $('.guide', el), tip = $('[data-tip]', el);
    const result = { code: initial.code || null, photos: { ...(initial.photos || {}) } };
    let stream, timer, busy = false, closed = false;
    const canvas = document.createElement('canvas');
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    const nextSide = () => (want === 'code' ? null : want === 'photo' ? (result.photos[onlySide] ? null : onlySide) : !result.photos.front ? 'front' : !result.photos.back ? 'back' : 'front');
    function refresh() {
      const side = nextSide();
      $('.thumbs', el).innerHTML = ['front', 'back'].filter((k) => result.photos[k])
        .map((k) => `<div style="background-image:url(${photoUrl(result.photos[k])})" title="${k}"></div>`).join('');
      if (result.code) {
        status.textContent = `✓ ${result.code.format}: ${result.code.text}`;
        status.classList.add('hit'); guide.classList.add('hit');
      }
      $('.shutter', el).classList.toggle('hidden', !side);
      tip.textContent = want === 'code' ? 'Point at the barcode or QR code'
        : side ? `Line up the card and tap the shutter for the ${side}${result.code ? '' : ' (barcode is read automatically)'}` : '';
    }

    function finish(val) {
      if (closed) return;
      closed = true;
      clearInterval(timer);
      stream?.getTracks().forEach((t) => t.stop());
      el.remove();
      resolve(val);
    }

    function grab(maxW) {
      const vw = video.videoWidth, vh = video.videoHeight;
      if (!vw) return null;
      const s = Math.min(1, maxW / vw);
      canvas.width = Math.round(vw * s); canvas.height = Math.round(vh * s);
      ctx.drawImage(video, 0, 0, canvas.width, canvas.height);
      return ctx.getImageData(0, 0, canvas.width, canvas.height);
    }

    async function tick() {
      if (busy || closed || result.code) return;
      const img = grab(1280);
      if (!img) return;
      busy = true;
      const code = await readFromImage(img);
      busy = false;
      if (code && !closed) {
        result.code = code;
        navigator.vibrate?.(60);
        refresh();
        if (want === 'code') setTimeout(() => finish(result), 450);
      }
    }

    // Crop the frame to the on-screen guide (video is object-fit: cover).
    function capturePhoto() {
      const vw = video.videoWidth, vh = video.videoHeight;
      if (!vw) return;
      const box = el.getBoundingClientRect(), g = guide.getBoundingClientRect();
      const scale = Math.max(box.width / vw, box.height / vh);
      const ox = (box.width - vw * scale) / 2, oy = (box.height - vh * scale) / 2;
      const pad = 8;
      let sx = (g.left - box.left - ox - pad) / scale, sy = (g.top - box.top - oy - pad) / scale;
      let sw = (g.width + pad * 2) / scale, sh = (g.height + pad * 2) / scale;
      sx = Math.max(0, sx); sy = Math.max(0, sy); sw = Math.min(vw - sx, sw); sh = Math.min(vh - sy, sh);
      const out = document.createElement('canvas');
      const k = Math.min(1, 1400 / sw);
      out.width = Math.round(sw * k); out.height = Math.round(sh * k);
      out.getContext('2d').drawImage(video, sx, sy, sw, sh, 0, 0, out.width, out.height);
      out.toBlob(async (blob) => {
        const side = nextSide();
        result.photos[side] = blob;
        if (!result.code) {
          const code = await readFromImage(blob);
          if (code) result.code = code;
        }
        refresh();
        if (want === 'photo') setTimeout(() => finish(result), 300);
      }, 'image/jpeg', 0.85);
      navigator.vibrate?.(20);
    }

    $('[data-close]', el).onclick = () => finish(null);
    $('[data-done]', el).onclick = () => finish(result);
    $('.shutter', el).onclick = capturePhoto;
    $('input[type=file]', el).onchange = async (e) => {
      const passes = [...e.target.files].filter(isPassFile);
      if (passes.length) { e.target.value = ''; finish(null); return importPasses(passes); }
      for (const file of e.target.files) {
        const code = await readFromImage(file);
        if (code && !result.code) result.code = code;
        const side = nextSide();
        if (side) result.photos[side] = file;
      }
      e.target.value = '';
      if (!result.code) toast('No barcode found in that photo');
      refresh();
      if (want === 'code' && result.code) finish(result);
    };
    $('[data-manual]', el).onclick = () => {
      manualCodeSheet(result.code).then((code) => {
        if (code) { result.code = code; refresh(); if (want === 'code') finish(result); }
      });
    };

    refresh();
    (async () => {
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          audio: false,
          video: { facingMode: { ideal: 'environment' }, width: { ideal: 1920 }, height: { ideal: 1080 } },
        });
        if (closed) return stream.getTracks().forEach((t) => t.stop());
        video.srcObject = stream;
        await video.play();
        if (!result.code) status.textContent = 'Looking for a barcode…';
        timer = setInterval(tick, 280);
      } catch (e) {
        status.textContent = 'Camera unavailable';
        $('.guide', el).classList.add('hidden');
        $('.shutter', el).classList.add('hidden');
        tip.classList.add('hidden');
        video.insertAdjacentHTML('afterend', `<div class="msg">Camera access didn't work (${h(e.message)}).<br><br>Use <b>Upload</b> to pick a photo of the card, or ⌨︎ to type the number.</div>`);
      }
    })();
  });
}

function manualCodeSheet(code) {
  return new Promise((res) => {
    sheet(`<h2>Card number</h2>
      <label class="field"><span>Number or text on the barcode</span><input type="text" name="text" value="${h(code?.text || '')}" autocapitalize="off" autocomplete="off"></label>
      <label class="field"><span>Barcode type</span><select name="format">
        ${FORMATS.map((f) => `<option ${f === (code?.format || 'Code128') ? 'selected' : ''}>${f}</option>`).join('')}
        <option value="None" ${code?.format === 'None' ? 'selected' : ''}>No barcode (show number only)</option>
      </select></label>
      <div class="row" style="margin-top:16px"><button class="btn ghost grow" data-no>Cancel</button><button class="btn primary grow" data-yes>Use</button></div>`,
    (el, close) => {
      $('[data-no]', el).onclick = () => { close(); res(null); };
      $('[data-yes]', el).onclick = () => {
        const text = $('[name=text]', el).value.trim();
        close();
        res(text ? { text, format: $('[name=format]', el).value } : null);
      };
      setTimeout(() => $('[name=text]', el).focus(), 50);
    });
  });
}

/* ---------------- places sheet ---------------- */
function addPlaceSheet(card) {
  return new Promise((resolve) => {
    sheet(`<h2>Add a place</h2>
      <p class="muted small">You'll get a reminder about <b>${h(card.name || 'this card')}</b> when you arrive.</p>
      <label class="field"><span>Name</span><input type="text" name="label" value="${h(card.name)}" placeholder="e.g. Blue Bottle on Pike"></label>
      <button class="btn block ok" style="margin-top:12px" data-here>📍 Use where I am now</button>
      <label class="field"><span>…or search an address or business</span>
        <div class="row"><input type="text" name="q" class="grow" placeholder="Search" enterkeyhint="search"><button class="btn" data-search>Go</button></div></label>
      <ul class="list" data-results></ul>
      <label class="field"><span>…or paste coordinates or an Apple/Google Maps link</span><input type="text" name="paste" placeholder="47.6062, -122.3321"></label>
      <label class="field"><span>Reminder radius (meters)</span><input type="number" name="radius" value="${settings.radius}" min="50" max="2000" step="10"></label>
      <p class="small muted">Search uses OpenStreetMap's public geocoder: only what you type is sent.</p>
      <button class="btn ghost block" data-cancel>Cancel</button>`,
    (el, close) => {
      const done = (pt) => {
        const label = $('[name=label]', el).value.trim() || pt.label || card.name || 'Place';
        close();
        resolve({ id: uid(), label, lat: +pt.lat.toFixed(6), lng: +pt.lng.toFixed(6), radius: +$('[name=radius]', el).value || settings.radius, addr: pt.addr || '' });
      };
      $('[data-cancel]', el).onclick = () => { close(); resolve(null); };
      $('[data-here]', el).onclick = async (e) => {
        e.target.disabled = true; e.target.textContent = 'Locating…';
        try { done(await locate({ maximumAge: 0 })); } catch (err) { toast(err.message); e.target.disabled = false; e.target.textContent = '📍 Use where I am now'; }
      };
      const search = async () => {
        const q = $('[name=q]', el).value.trim();
        if (!q) return;
        const ul = $('[data-results]', el);
        ul.innerHTML = '<li class="muted">Searching…</li>';
        try {
          if (!lastPos) await locate().catch(() => {});
          const rs = await geocode(q);
          ul.innerHTML = rs.length ? '' : '<li class="muted">Nothing found</li>';
          rs.forEach((r) => {
            const li = document.createElement('li');
            li.innerHTML = `<div class="grow"><b>${h(r.label)}</b><div class="small muted">${h(r.addr)}${lastPos ? ' · ' + fmtDist(haversine(lastPos, r)) : ''}</div></div><button class="btn">Add</button>`;
            $('button', li).onclick = () => {
              if (!$('[name=label]', el).value.trim() || $('[name=label]', el).value === card.name) $('[name=label]', el).value = r.label;
              done(r);
            };
            ul.append(li);
          });
        } catch (err) { ul.innerHTML = `<li class="muted">${h(err.message)}</li>`; }
      };
      $('[data-search]', el).onclick = search;
      $('[name=q]', el).onkeydown = (e) => { if (e.key === 'Enter') search(); };
      $('[name=paste]', el).onchange = (e) => {
        const pt = parseCoords(e.target.value);
        if (pt) done(pt); else toast("Couldn't find coordinates in that");
      };
    });
  });
}

/* ---------------- views ---------------- */
const view = () => $('#view');
let nearCache = [];

async function renderHome() {
  const q = (renderHome.q || '').toLowerCase();
  const list = cards
    .filter((c) => !q || c.name.toLowerCase().includes(q) || (c.places || []).some((p) => p.label.toLowerCase().includes(q)))
    .sort((a, b) => (isReady(b) - isReady(a)) || (b.updated - a.updated));

  const nearHtml = nearCache.length ? `<div class="near"><b>📍 You're near</b>${
    Object.entries(groupBy(nearCache, (n) => n.card.id)).map(([id, ns]) => {
      const c = byId(id);
      return c ? `<a href="#/card/${id}">${h(c.name)} — ${h(summary(c))} <span class="small">(${h(ns[0].place.label)}, ${fmtDist(ns[0].d)})</span></a>` : '';
    }).join('')}</div>` : '';

  view().innerHTML = cards.length ? `
    <div class="row"><h1 class="grow">Your goodies</h1><label class="btn ghost small">＋ Wallet pass<input type="file" accept="${PASS_ACCEPT}" multiple hidden data-pass></label></div>
    ${cards.length > 4 ? `<input class="search" type="search" placeholder="Search cards or places" value="${h(renderHome.q || '')}">` : ''}
    ${nearHtml}
    ${remindersStale() ? `<div class="panel row" style="margin-top:14px"><div class="grow small">🔔 Location reminders need updating</div><button class="btn primary" data-push-rem>Update</button></div>` : ''}
    <section><div class="grid">${list.map(tile).join('')}</div></section>
    <button class="fab" data-add>＋ Scan a card</button>`
    : `<div class="empty"><div class="big">🎟️</div><h1>No goodies yet</h1>
      <p class="muted">Scan a punch card, gift card or loyalty card. Goodies reads the barcode, saves a photo, and can remind you when you arrive at the shop.</p>
      <button class="btn primary" data-add>＋ Scan your first card</button>
      <p><label class="btn ghost">Import an Apple Wallet pass<input type="file" accept="${PASS_ACCEPT}" multiple hidden data-pass></label></p>
      <p class="small muted" style="margin-top:28px">Tip: in Safari, tap Share › Add to Home Screen so Goodies works like an app and can send notifications.</p></div>`;

  $$('[data-add]').forEach((b) => (b.onclick = startAdd));
  $$('[data-pass]').forEach((i) => (i.onchange = (e) => { const f = [...e.target.files]; e.target.value = ''; importPasses(f); }));
  $('[data-push-rem]')?.addEventListener('click', () => pushReminders());
  const s = $('.search');
  if (s) s.oninput = (e) => { renderHome.q = e.target.value; const pos = e.target.selectionStart; renderHome(); const n = $('.search'); n.focus(); n.setSelectionRange(pos, pos); };
}

function tile(c) {
  const p = progress(c), exp = expiresSoon(c);
  const badge = isReady(c) ? '<span class="badge ready">🎁 Ready</span>' : exp ? `<span class="badge warn">${h(exp)}</span>` : '';
  return `<a class="tile" href="#/card/${c.id}" style="--c:${h(c.color)}">
    ${badge}
    <div><div class="t-name">${h(c.name || 'Untitled')}</div><div class="t-kind">${KINDS[c.kind]?.emoji} ${h(KINDS[c.kind]?.label)}${c.places?.length ? ' · 📍' + c.places.length : ''}</div></div>
    <div><div class="t-val">${bigValue(c) || (c.code ? '▮▯▮▮▯▮' : '')}</div>${p != null ? `<div class="t-bar"><i style="width:${p * 100}%"></i></div>` : ''}</div>
  </a>`;
}

async function startAdd() {
  const res = await openScanner();
  if (!res) return;
  const card = newCard({ code: res.code, photos: res.photos });
  renderEdit(card, true);
}

async function renderCard(id) {
  const c = byId(id);
  if (!c) { location.hash = '#/'; return; }
  const exp = expiresSoon(c);
  view().innerHTML = `
    <div class="hero" style="--c:${h(c.color)}">
      <div class="row"><div class="grow small sub">${KINDS[c.kind].emoji} ${KINDS[c.kind].label}</div>${exp ? `<span class="badge warn">${h(exp)}</span>` : ''}</div>
      <h1>${h(c.name || 'Untitled')}</h1>
      ${bigValue(c) ? `<div class="big-val">${bigValue(c)}</div>` : ''}
      <div class="sub">${h(summary(c))}</div>
    </div>

    ${c.code ? `<section><div class="barcode-box" data-present><div data-svg class="muted small">Rendering…</div><div class="code-text">${h(c.code.text)}</div></div>
      <p class="small muted" style="text-align:center">Tap to show full screen at the register</p></section>` : ''}

    <section data-actions></section>

    ${(c.photos?.front || c.photos?.back) ? `<section><h3>Photos</h3><div class="photos">
      ${['front', 'back'].map((k) => c.photos[k] ? `<button class="photo" data-photo="${k}" style="background-image:url(${photoUrl(c.photos[k])})"></button>` : '').join('')}
    </div></section>` : ''}

    <section><h3>Places</h3><div class="panel">
      ${c.places?.length ? `<ul class="list">${c.places.map((p) => `<li><div class="grow"><b>${h(p.label)}</b><div class="small muted">${lastPos ? fmtDist(haversine(lastPos, p)) + ' away · ' : ''}${p.radius} m radius</div></div>
        <a class="btn" href="https://maps.apple.com/?ll=${p.lat},${p.lng}&q=${encodeURIComponent(p.label)}" target="_blank" rel="noopener">Map</a>
        <button class="x" data-del-place="${p.id}" aria-label="Remove">✕</button></li>`).join('')}</ul>` : '<p class="muted small" style="margin:0 0 10px">Add the shops where this card works to get a reminder when you arrive.</p>'}
      <button class="btn block" data-add-place>📍 Add a place</button>
    </div></section>

    ${c.notes ? `<section><h3>Notes</h3><div class="panel" style="white-space:pre-wrap">${h(c.notes)}</div></section>` : ''}

    ${c.history?.length ? `<section><h3>History</h3><div class="panel"><ul class="list">${c.history.slice(0, 15).map((e) => `<li><div class="grow">${h(e.text)}</div><span class="small muted">${ago(e.t)}</span></li>`).join('')}</ul></div></section>` : ''}

    <section class="row"><a class="btn grow" href="#/edit/${c.id}">✎ Edit</a><button class="btn danger grow" data-delete>Delete</button></section>`;

  if (c.code) {
    barcodeSvg(c.code).then((svg) => {
      const box = $('[data-svg]');
      if (!box) return;
      if (svg) { box.outerHTML = svg; $('.barcode-box').classList.toggle('qr', MATRIX.has(c.code.format)); } else box.textContent = c.code.format === 'None' ? '' : `Can't draw ${c.code.format}; show the number instead`;
    });
    $('[data-present]').onclick = () => presentCode(c);
  }
  renderActions(c);
  $$('[data-photo]').forEach((b) => (b.onclick = () => {
    const pv = document.createElement('div');
    pv.className = 'photo-view';
    pv.innerHTML = `<img src="${photoUrl(c.photos[b.dataset.photo])}" alt="">`;
    pv.onclick = () => pv.remove();
    $('#overlay').append(pv);
  }));
  $('[data-add-place]').onclick = async () => {
    const p = await addPlaceSheet(c);
    if (!p) return;
    c.places = [...(c.places || []), p];
    await save(c, `Added place ${p.label}`);
    renderCard(id);
    toast(settings.token ? 'Place saved · syncing to Home Assistant' : 'Place saved');
  };
  $$('[data-del-place]').forEach((b) => (b.onclick = async () => {
    const p = c.places.find((x) => x.id === b.dataset.delPlace);
    c.places = c.places.filter((x) => x.id !== b.dataset.delPlace);
    await save(c, `Removed place ${p?.label}`);
    renderCard(id);
  }));
  $('[data-delete]').onclick = async () => {
    if (await confirmSheet('Delete card?', `${c.name} and its photos will be removed from this device.`, 'Delete', true)) {
      await remove(c.id);
      location.hash = '#/';
      toast('Deleted');
    }
  };
}

function renderActions(c) {
  const el = $('[data-actions]');
  if (c.kind === 'punch') {
    const cells = Array.from({ length: c.need }, (_, i) => {
      const on = i < c.have, last = i === c.need - 1;
      return `<button class="punch ${on ? 'on' : ''} ${last ? 'reward' : ''}" data-i="${i}" style="--c:${h(c.color)}">${on ? '✓' : last ? '🎁' : ''}</button>`;
    }).join('');
    el.innerHTML = `<div class="panel"><div class="punches">${cells}</div>
      <div class="row" style="margin-top:14px">
        <button class="btn ghost" data-minus ${c.have ? '' : 'disabled'}>−1</button>
        ${isReady(c) ? `<button class="btn ok grow" data-redeem>🎁 Redeem: ${h(c.reward)}</button>` : '<button class="btn primary grow" data-plus>＋ Punch</button>'}
      </div><p class="small muted" style="margin:10px 0 0">${c.have > c.need ? `${c.have - c.need} extra punch(es) carry over after redeeming.` : `Reward: ${h(c.reward)}`}</p></div>`;
    const set = async (n, note) => { c.have = Math.max(0, n); await save(c, note); renderCard(c.id); };
    $$('.punch', el).forEach((b) => (b.onclick = () => { const i = +b.dataset.i; set(i < c.have ? i : i + 1, `Set to ${i < c.have ? i : i + 1}/${c.need}`); }));
    $('[data-plus]', el)?.addEventListener('click', () => { navigator.vibrate?.(15); set(c.have + 1, `Punched (${c.have + 1}/${c.need})`); });
    $('[data-minus]', el).onclick = () => set(c.have - 1, `Removed a punch (${c.have - 1}/${c.need})`);
    $('[data-redeem]', el)?.addEventListener('click', () => { set(c.have - c.need, `Redeemed ${c.reward}`); toast('🎉 Enjoy!'); });
  } else if (c.kind === 'balance' || c.kind === 'points') {
    const isMoney = c.kind === 'balance';
    el.innerHTML = `<div class="panel">
      <div class="row"><input type="number" inputmode="decimal" step="${isMoney ? '0.01' : '1'}" class="grow" placeholder="${isMoney ? 'Amount' : 'Points'}" data-amt>
      <button class="btn primary" data-spend>${isMoney ? 'Spend' : 'Use'}</button><button class="btn" data-addv>Add</button></div>
      <div class="row wrap" style="margin-top:10px">${(isMoney ? [5, 10, 20] : [10, 50, 100]).map((v) => `<button class="pill" style="border:0" data-quick="${v}">${isMoney ? money(v) : v}</button>`).join('')}
      <button class="pill" style="border:0" data-setv>Set exact…</button></div></div>`;
    const amt = $('[data-amt]', el);
    $$('[data-quick]', el).forEach((b) => (b.onclick = () => { amt.value = b.dataset.quick; amt.focus(); }));
    const apply = async (sign) => {
      const v = parseFloat(amt.value);
      if (!v) return toast('Enter an amount');
      const before = c.amount;
      c.amount = Math.round((c.amount + sign * v) * 100) / 100;
      if (c.amount < 0) c.amount = 0;
      const f = isMoney ? money : (n) => `${n} pts`;
      await save(c, `${sign < 0 ? (isMoney ? 'Spent' : 'Used') : 'Added'} ${f(v)} (${f(before)} → ${f(c.amount)})`);
      renderCard(c.id);
    };
    $('[data-spend]', el).onclick = () => apply(-1);
    $('[data-addv]', el).onclick = () => apply(1);
    $('[data-setv]', el).onclick = async () => {
      const v = parseFloat(amt.value);
      if (Number.isNaN(v)) return toast('Type the exact balance first');
      c.amount = v;
      await save(c, `Balance set to ${isMoney ? money(v) : v}`);
      renderCard(c.id);
    };
  } else {
    el.innerHTML = '';
  }
}

function renderEdit(card, isNew = false) {
  const c = structuredClone({ ...card, photos: {} });
  c.photos = { ...card.photos };
  const draw = () => {
    view().innerHTML = `
      <h1>${isNew ? 'New card' : 'Edit card'}</h1>
      <label class="field"><span>Name</span><input type="text" name="name" value="${h(c.name)}" placeholder="e.g. Blue Bottle Coffee" autocapitalize="words"></label>
      <label class="field"><span>Type</span><div class="seg">${Object.entries(KINDS).map(([k, v]) => `<button type="button" data-kind="${k}" class="${c.kind === k ? 'on' : ''}"><b>${v.emoji}</b>${v.label}</button>`).join('')}</div></label>
      ${c.kind === 'punch' ? `
        <div class="row"><label class="field grow"><span>Punches needed</span><input type="number" name="need" min="1" max="60" value="${c.need}"></label>
        <label class="field grow"><span>Punches so far</span><input type="number" name="have" min="0" value="${c.have}"></label></div>
        <label class="field"><span>Reward</span><input type="text" name="reward" value="${h(c.reward)}" placeholder="Free coffee"></label>` : ''}
      ${c.kind === 'balance' ? `<label class="field"><span>Balance (${h(c.currency || 'USD')})</span><input type="number" name="amount" step="0.01" inputmode="decimal" value="${c.amount}"></label>` : ''}
      ${c.kind === 'points' ? `
        <div class="row"><label class="field grow"><span>Points</span><input type="number" name="amount" value="${c.amount}"></label>
        <label class="field grow"><span>Reward at (optional)</span><input type="number" name="goal" value="${c.goal || ''}"></label></div>
        <label class="field"><span>Reward (optional)</span><input type="text" name="reward" value="${h(c.reward === 'Free item' ? '' : c.reward)}"></label>` : ''}
      <label class="field"><span>Color</span><div class="swatches">${COLORS.map((col) => `<button type="button" data-color="${col}" class="${col === c.color ? 'on' : ''}" style="background:${col}"></button>`).join('')}</div></label>
      <label class="field"><span>Barcode</span>
        <div class="panel"><div class="row"><div class="grow">${c.code ? `<b>${h(c.code.format)}</b> <code>${h(c.code.text)}</code>` : '<span class="muted">None</span>'}</div>
        <button type="button" class="btn" data-scan>📷 Scan</button><button type="button" class="btn" data-type>⌨︎</button>${c.code ? '<button type="button" class="btn ghost" data-clear-code>✕</button>' : ''}</div></div></label>
      <label class="field"><span>Photos</span><div class="photos">
        ${['front', 'back'].map((k) => `<button type="button" class="photo" data-shoot="${k}" style="${c.photos[k] ? `background-image:url(${photoUrl(c.photos[k])})` : ''}">${c.photos[k] ? '' : `📷 ${k}`}</button>`).join('')}
      </div></label>
      <label class="field"><span>Expires (optional)</span><input type="date" name="expires" value="${h(c.expires)}"></label>
      <label class="field"><span>Notes</span><textarea name="notes" placeholder="PIN, terms, who it belongs to…">${h(c.notes)}</textarea></label>
      <div class="row" style="margin-top:20px"><button class="btn ghost grow" data-cancel>Cancel</button><button class="btn primary grow" data-save>Save</button></div>`;

    const read = () => {
      const v = (n) => $(`[name=${n}]`)?.value;
      c.name = v('name')?.trim() ?? c.name;
      if (v('need') != null) c.need = Math.max(1, parseInt(v('need'), 10) || 10);
      if (v('have') != null) c.have = Math.max(0, parseInt(v('have'), 10) || 0);
      if (v('reward') != null) c.reward = v('reward').trim();
      if (v('amount') != null) c.amount = parseFloat(v('amount')) || 0;
      if (v('goal') != null) c.goal = parseFloat(v('goal')) || 0;
      c.expires = v('expires') ?? c.expires;
      c.notes = v('notes') ?? c.notes;
    };
    $$('[data-kind]').forEach((b) => (b.onclick = () => { read(); c.kind = b.dataset.kind; if (c.kind === 'punch' && !c.reward) c.reward = 'Free item'; draw(); }));
    $$('[data-color]').forEach((b) => (b.onclick = () => { read(); c.color = b.dataset.color; draw(); }));
    $('[data-scan]').onclick = async () => { read(); const r = await openScanner({ want: 'code' }); if (r?.code) { c.code = r.code; draw(); } };
    $('[data-type]').onclick = async () => { read(); const code = await manualCodeSheet(c.code); if (code) { c.code = code; draw(); } };
    $('[data-clear-code]')?.addEventListener('click', () => { read(); c.code = null; draw(); });
    $$('[data-shoot]').forEach((b) => (b.onclick = async () => {
      read();
      const side = b.dataset.shoot;
      const r = await openScanner({ want: 'photo', side, initial: { code: c.code } });
      if (r?.photos?.[side]) c.photos = { ...c.photos, [side]: r.photos[side] };
      if (r?.code && !c.code) c.code = r.code;
      draw();
    }));
    $('[data-cancel]').onclick = () => { if (isNew) location.hash = '#/'; else route(); };
    $('[data-save]').onclick = async () => {
      read();
      if (!c.name) return toast('Give it a name');
      await save(c, isNew ? 'Created' : 'Edited');
      if (location.hash === `#/card/${c.id}`) route(); else location.hash = `#/card/${c.id}`;
      if (isNew && !c.places.length) setTimeout(() => toast('Add a place to get arrival reminders', 3000), 400);
    };
    if (isNew && !c.name) setTimeout(() => $('[name=name]')?.focus(), 50);
  };
  draw();
}

/* ---------------- settings view ---------------- */
async function renderSettings() {
  const notifState = !('Notification' in window) ? 'unsupported' : Notification.permission;
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  view().innerHTML = `
    <h1>Settings</h1>

    <section><h3>On this phone</h3><div class="panel">
      ${!standalone ? '<p class="small" style="margin-top:0">📲 For notifications, open this page in Safari, tap <b>Share › Add to Home Screen</b>, then open Goodies from the Home Screen.</p>' : ''}
      <div class="row"><div class="grow"><b>Notifications</b><div class="small muted">${notifState === 'granted' ? 'On' : notifState === 'denied' ? 'Blocked: turn on in iOS Settings › Notifications › Goodies' : notifState === 'unsupported' ? 'Needs Add to Home Screen (iOS 16.4+)' : 'Off'}</div></div>
        ${notifState === 'default' ? '<button class="btn" data-notif>Turn on</button>' : ''}${notifState === 'granted' ? '<button class="btn ghost" data-test-notif>Test</button>' : ''}</div>
      <div class="row" style="margin-top:12px"><div class="grow"><b>Check location when I open Goodies</b><div class="small muted">Shows cards for the shop you're at, and notifies you while the app is open</div></div>
        <input type="checkbox" data-geo ${settings.geo ? 'checked' : ''} style="width:24px;height:24px"></div>
      <label class="field"><span>Default reminder radius (meters)</span><input type="number" data-radius value="${settings.radius}" min="50" max="2000" step="10"></label>
    </div></section>

    <section><h3>Arrival alerts with Apple Reminders</h3><div class="panel">
      <p class="small muted" style="margin-top:0">No server needed: the <b>Goodies Sync</b> shortcut keeps one reminder per card and place in your Reminders list, with a “when arriving” alert, your punches or balance in the notes, and a link back to the card.</p>
      <div class="row"><div class="grow"><b>Use Reminders</b></div><input type="checkbox" data-rem ${settings.reminders.enabled ? 'checked' : ''} style="width:24px;height:24px"></div>
      <div class="${settings.reminders.enabled ? '' : 'hidden'}" data-rem-box>
        <ol class="small" style="padding-left:18px">
          <li>In Reminders, create the list named below.</li>
          <li><a href="shortcuts/Goodies%20Sync.shortcut" style="color:var(--accent);font-weight:600">Get the Goodies Sync shortcut</a> and add it.</li>
          <li>Tap <b>Update Reminders</b>. The first run asks for permission to use Reminders and Location: choose <b>Always Allow</b>.</li>
        </ol>
        <label class="field"><span>Reminders list</span><input type="text" data-rem-list value="${h(settings.reminders.list || 'Goodies')}" placeholder="Goodies"></label>
        <p class="small muted" style="margin:4px 0 0">Create this list in Reminders first: Shortcuts on iPhone can't create lists.</p>
        <label class="field"><span>Shortcut name</span><input type="text" data-rem-name value="${h(settings.reminders.shortcut)}"></label>
        <div class="row" style="margin-top:12px"><button class="btn primary grow" data-rem-push>Update Reminders</button><button class="btn ghost" data-rem-all>Send all</button></div>
        <p class="small muted" data-rem-status></p>
      </div>
    </div></section>

    <section><h3>Background arrival alerts (Home Assistant)</h3><div class="panel">
      <p class="small muted" style="margin-top:0">Safari can't watch your location in the background. Home Assistant can: Goodies turns each place into an HA zone, and the companion app sends a push with your punches and balance when someone arrives.</p>
      <label class="field"><span>Home Assistant URL</span><input type="url" data-haurl value="${h(settings.haUrl)}" placeholder="https://xxxx.ui.nabu.casa"></label>
      <label class="field"><span>Long-lived access token (admin user)</span><input type="password" data-token value="${h(settings.token)}" placeholder="Profile › Security › Create token" autocomplete="off"></label>
      <div class="row" style="margin-top:12px"><button class="btn primary grow" data-sync>${settings.token ? 'Sync now' : 'Connect'}</button></div>
      <p class="small muted" data-sync-status>${settings.lastSync ? `Last synced ${ago(settings.lastSync)}` : 'Not synced yet'}</p>
      <div data-people></div>
    </div></section>

    <section><h3>Backup</h3><div class="panel">
      <p class="small muted" style="margin-top:0">Cards and photos are stored only on this device${settings.token ? ' (cards, without photos, are also copied to Home Assistant)' : ''}. Home Screen apps and Safari keep separate data on iOS.</p>
      <div class="row"><button class="btn grow" data-export>⬇︎ Export</button><label class="btn grow">⬆︎ Import<input type="file" accept="application/json,.json" hidden data-import></label></div>
    </div></section>
    <p class="small muted" style="text-align:center;margin-top:24px">Goodies · ${cards.length} cards</p>`;

  $('[data-notif]')?.addEventListener('click', async () => {
    const r = await Notification.requestPermission();
    toast(r === 'granted' ? 'Notifications on' : 'Notifications not allowed');
    renderSettings();
  });
  $('[data-test-notif]')?.addEventListener('click', async () => {
    const reg = await navigator.serviceWorker.ready;
    reg.showNotification('🎟️ Goodies', { body: 'Notifications work.', icon: 'icon-180.png' });
  });
  $('[data-geo]').onchange = async (e) => {
    settings.geo = e.target.checked; saveSettings();
    if (settings.geo) {
      try { await locate({ maximumAge: 0 }); toast('Location on'); refreshNearby(); } catch (err) { toast(err.message); settings.geo = false; saveSettings(); e.target.checked = false; }
    }
  };
  $('[data-radius]').onchange = (e) => { settings.radius = +e.target.value || 120; saveSettings(); };
  $('[data-haurl]').onchange = (e) => { settings.haUrl = e.target.value.trim().replace(/\/+$/, ''); saveSettings(); };
  $('[data-token]').onchange = (e) => { settings.token = e.target.value.trim(); saveSettings(); };
  $('[data-sync]').onclick = async (e) => {
    settings.haUrl = $('[data-haurl]').value.trim().replace(/\/+$/, '');
    settings.token = $('[data-token]').value.trim();
    saveSettings();
    e.target.disabled = true;
    const st = $('[data-sync-status]');
    try {
      const r = await sync({ verbose: (m) => (st.textContent = m) });
      st.textContent = r;
      renderPeople();
    } catch (err) { st.textContent = '⚠️ ' + err.message; }
    e.target.disabled = false;
  };
  $('[data-export]').onclick = exportData;
  const remStatus = () => { const d = reminderDiff(); const el = $('[data-rem-status]'); if (el) el.textContent = `${d.all.length} reminder${d.all.length === 1 ? '' : 's'} · ${d.changed.length + d.removed.length ? `${d.changed.length + d.removed.length} to update` : 'up to date'}`; };
  remStatus();
  $('[data-rem]').onchange = (e) => { settings.reminders.enabled = e.target.checked; saveSettings(); $('[data-rem-box]').classList.toggle('hidden', !e.target.checked); };
  $('[data-rem-list]').onchange = (e) => {
    const list = e.target.value.trim() || 'Goodies';
    if (list === settings.reminders.list) return;
    const old = settings.reminders.list;
    settings.reminders.list = list;
    settings.reminders.pushed = {}; // everything goes to the new list on the next update
    saveSettings();
    remStatus();
    toast(`Next update fills “${list}”. Reminders already in “${old}” stay there.`, 4000);
  };
  $('[data-rem-name]').onchange = (e) => { settings.reminders.shortcut = e.target.value.trim() || 'Goodies Sync'; saveSettings(); };
  $('[data-rem-push]').onclick = () => { pushReminders(); setTimeout(remStatus, 500); };
  $('[data-rem-all]').onclick = () => { pushReminders({ everything: true }); setTimeout(remStatus, 500); };
  $('[data-import]').onchange = (e) => importData(e.target.files[0]).then(renderSettings);
  if (settings.token) renderPeople();
}

async function renderPeople() {
  const box = $('[data-people]');
  if (!box) return;
  box.innerHTML = '<p class="small muted">Loading people…</p>';
  try {
    const ha = await haConnect();
    const [states, services] = await Promise.all([ha.call({ type: 'get_states' }), ha.call({ type: 'get_services' })]);
    const people = states.filter((s) => s.entity_id.startsWith('person.'));
    const notifiers = Object.keys(services.notify || {}).filter((k) => k.startsWith('mobile_app_')).map((k) => 'notify.' + k);
    const sensor = states.find((s) => s.entity_id === 'sensor.goodies');
    const guess = (p) => {
      const ids = (p.attributes.device_trackers || []).map((t) => 'notify.mobile_app_' + t.split('.')[1]);
      return ids.find((x) => notifiers.includes(x) && /iphone|phone/.test(x)) || ids.find((x) => notifiers.includes(x)) || '';
    };
    box.innerHTML = `<h3 style="margin:18px 0 6px">Remind these people on arrival</h3>
      ${people.map((p) => {
        const cur = settings.notify.find((n) => n.person === p.entity_id);
        return `<div class="row" style="margin-top:8px"><input type="checkbox" data-person="${h(p.entity_id)}" ${cur ? 'checked' : ''} style="width:22px;height:22px">
          <div style="width:72px"><b>${h(p.attributes.friendly_name || p.entity_id)}</b></div>
          <select class="grow" data-svc="${h(p.entity_id)}">${['', ...notifiers].map((n) => `<option value="${h(n)}" ${n === (cur?.service || guess(p)) ? 'selected' : ''}>${n ? h(n.replace('notify.mobile_app_', '')) : '— phone —'}</option>`).join('')}</select></div>`;
      }).join('')}
      ${sensor ? '' : '<p class="small" style="color:var(--accent)">⚠️ sensor.goodies not found. Add <code>packages/goodies.yaml</code> to Home Assistant and reload Template entities and Automations, or alerts won\'t fire.</p>'}`;
    const update = () => {
      settings.notify = $$('[data-person]', box).filter((x) => x.checked).map((x) => ({ person: x.dataset.person, service: $(`[data-svc="${x.dataset.person}"]`, box).value })).filter((n) => n.service);
      saveSettings();
      scheduleSync(500);
    };
    $$('input,select', box).forEach((x) => (x.onchange = update));
  } catch (err) {
    box.innerHTML = `<p class="small" style="color:var(--accent)">⚠️ ${h(err.message)}</p>`;
  }
}

/* ---------------- backup ---------------- */
const blobToDataUrl = (b) => new Promise((res) => { const r = new FileReader(); r.onload = () => res(r.result); r.readAsDataURL(b); });
const dataUrlToBlob = (u) => fetch(u).then((r) => r.blob());
async function exportData() {
  const out = [];
  for (const c of cards) {
    const photos = {};
    for (const k of Object.keys(c.photos || {})) if (c.photos[k]) photos[k] = await blobToDataUrl(c.photos[k]);
    out.push({ ...c, photos });
  }
  const blob = new Blob([JSON.stringify({ app: 'goodies', v: 1, exported: new Date().toISOString(), cards: out })], { type: 'application/json' });
  const file = new File([blob], `goodies-${new Date().toISOString().slice(0, 10)}.json`, { type: 'application/json' });
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: 'Goodies backup' }); return; } catch (e) { if (e.name === 'AbortError') return; }
  }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(file); a.download = file.name; a.click();
}
async function importData(file) {
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    let n = 0;
    for (const c of data.cards || []) {
      const photos = {};
      for (const k of Object.keys(c.photos || {})) if (typeof c.photos[k] === 'string') photos[k] = await dataUrlToBlob(c.photos[k]);
      const local = byId(c.id);
      if (local && local.updated >= c.updated) continue;
      await save({ ...newCard(), ...c, photos: Object.keys(photos).length ? photos : local?.photos || {} });
      n++;
    }
    toast(`Imported ${n} card${n === 1 ? '' : 's'}`);
  } catch (e) { toast('Import failed: ' + e.message); }
}

/* ---------------- Apple Wallet passes ---------------- */
// A .pkpass is a zip holding pass.json, images and optional *.lproj/pass.strings.
// .pkpasses is a zip of several .pkpass files. Nothing is uploaded: it's all read here.
const PASS_ACCEPT = '.pkpass,.pkpasses,application/vnd.apple.pkpass,application/vnd.apple.pkpasses';
const isPassFile = (f) => /\.pkpasses?$/i.test(f.name) || /vnd\.apple\.pkpass/.test(f.type);

async function unzip(buf) {
  const u8 = new Uint8Array(buf), dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  let eocd = -1;
  for (let i = u8.length - 22; i >= Math.max(0, u8.length - 65557); i--) if (dv.getUint32(i, true) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new Error("That file isn't a Wallet pass");
  const count = dv.getUint16(eocd + 10, true);
  let p = dv.getUint32(eocd + 16, true);
  const files = new Map();
  for (let n = 0; n < count && dv.getUint32(p, true) === 0x02014b50; n++) {
    const method = dv.getUint16(p + 10, true), size = dv.getUint32(p + 20, true);
    const nameLen = dv.getUint16(p + 28, true), extra = dv.getUint16(p + 30, true), comment = dv.getUint16(p + 32, true);
    const local = dv.getUint32(p + 42, true);
    const name = new TextDecoder().decode(u8.subarray(p + 46, p + 46 + nameLen));
    files.set(name, async () => {
      const start = local + 30 + dv.getUint16(local + 26, true) + dv.getUint16(local + 28, true);
      const data = u8.slice(start, start + size);
      if (method === 0) return data;
      if (method !== 8) throw new Error('Unsupported compression');
      return new Uint8Array(await new Response(new Blob([data]).stream().pipeThrough(new DecompressionStream('deflate-raw'))).arrayBuffer());
    });
    p += 46 + nameLen + extra + comment;
  }
  return files;
}

function decodeText(b) {
  if (b[0] === 0xff && b[1] === 0xfe) return new TextDecoder('utf-16le').decode(b.subarray(2));
  if (b[0] === 0xfe && b[1] === 0xff) return new TextDecoder('utf-16be').decode(b.subarray(2));
  return new TextDecoder().decode(b).replace(/^﻿/, '');
}
function parseStrings(s) {
  const out = {}, re = /"((?:[^"\\]|\\.)*)"\s*=\s*"((?:[^"\\]|\\.)*)"\s*;/g;
  const un = (x) => x.replace(/\\n/g, '\n').replace(/\\(.)/g, '$1');
  for (const m of s.matchAll(re)) out[un(m[1])] = un(m[2]);
  return out;
}
const PASS_FORMATS = { PKBarcodeFormatQR: 'QRCode', PKBarcodeFormatPDF417: 'PDF417', PKBarcodeFormatAztec: 'Aztec', PKBarcodeFormatCode128: 'Code128' };
function passColor(s) {
  const m = String(s || '').match(/rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/i);
  if (m) return '#' + m.slice(1, 4).map((x) => Math.min(255, +x).toString(16).padStart(2, '0')).join('');
  return /^#[0-9a-f]{6}$/i.test(s || '') ? s : null;
}
const num = (v) => (typeof v === 'number' ? v : typeof v === 'string' && /^\s*[$€£]?\s*-?[\d,]+(\.\d+)?\s*$/.test(v) ? parseFloat(v.replace(/[^\d.-]/g, '')) : null);
const stripTags = (s) => String(s).replace(/<br\s*\/?>/gi, '\n').replace(/<[^>]+>/g, '').replace(/&amp;/g, '&').trim();

// Read one .pkpass into { pass, card fields, photo }.
async function readPass(buf) {
  const files = await unzip(buf);
  if (!files.has('pass.json')) throw new Error("That file isn't a Wallet pass");
  let raw = decodeText(await files.get('pass.json')());
  let pass;
  try { pass = JSON.parse(raw); } catch { pass = JSON.parse(raw.replace(/,\s*([}\]])/g, '$1')); }
  // Localized text: prefer the phone's language, then English, then any.
  const langs = [...files.keys()].filter((k) => /^[^/]+\.lproj\/pass\.strings$/.test(k));
  const want = (navigator.language || 'en').toLowerCase();
  const pick = langs.find((k) => k.toLowerCase().startsWith(want + '.')) || langs.find((k) => k.toLowerCase().startsWith(want.split('-')[0])) || langs.find((k) => /^en/i.test(k)) || langs[0];
  const str = pick ? parseStrings(decodeText(await files.get(pick)())) : {};
  const t = (v) => (typeof v === 'string' && v in str ? str[v] : v);

  const style = ['storeCard', 'coupon', 'generic', 'eventTicket', 'boardingPass'].find((s) => pass[s]) || 'generic';
  const body = pass[style] || {};
  const group = (g) => (body[g] || []).map((f) => ({ ...f, label: t(f.label) || '', value: t(f.value), group: g }));
  const front = [...group('primaryFields'), ...group('headerFields'), ...group('secondaryFields'), ...group('auxiliaryFields')];
  const back = group('backFields');
  const name = t(pass.logoText) || t(pass.organizationName) || t(pass.description) || 'Wallet pass';
  const used = new Set();

  const card = { name, kind: 'member' };
  const cash = front.find((f) => f.currencyCode && num(f.value) != null && /balance|remaining|available|value/i.test(f.label)) || front.find((f) => f.currencyCode && num(f.value) != null);
  const ratio = front.find((f) => typeof f.value === 'string' && /^\s*(\d+)\s*(?:\/|of)\s*(\d+)\s*$/i.test(f.value));
  const points = front.find((f) => num(f.value) != null && /point|pts|star|reward|mile|credit|stamp|punch|visit|bean|crown|balance/i.test(f.label + ' ' + f.key));
  if (cash) { card.kind = 'balance'; card.amount = num(cash.value); used.add(cash); if (cash.currencyCode !== 'USD') card.currency = cash.currencyCode; }
  else if (ratio) { const [, a, b] = ratio.value.match(/(\d+)\s*(?:\/|of)\s*(\d+)/i); Object.assign(card, { kind: 'punch', have: +a, need: +b, reward: ratio.label && !/stamp|punch|visit/i.test(ratio.label) ? ratio.label : 'Free item' }); used.add(ratio); }
  else if (points) { card.kind = 'points'; card.amount = num(points.value); card.goal = 0; card.reward = ''; used.add(points); }

  const bc = (pass.barcodes || [])[0] || pass.barcode;
  if (bc?.message) card.code = { text: bc.message, format: PASS_FORMATS[bc.format] || 'QRCode' };
  const color = passColor(pass.backgroundColor);
  if (color) card.color = color;
  if (pass.expirationDate) { const d = new Date(pass.expirationDate); if (!isNaN(d)) card.expires = d.toLocaleDateString('en-CA'); }
  const locs = (pass.locations || []).filter((l) => Number.isFinite(+l.latitude) && Number.isFinite(+l.longitude)).slice(0, 10);
  card.places = locs.map((l, i) => {
    const rt = t(l.relevantText);
    const label = locs.length === 1 ? name : rt && rt.length <= 32 ? rt : `Location ${i + 1}`;
    return { id: 'w' + uid(), label, lat: +l.latitude, lng: +l.longitude, radius: settings.radius, addr: '', wallet: true };
  });
  const lines = [...front, ...back].filter((f) => !used.has(f) && f.value != null && f.value !== '' && String(f.value) !== bc?.message)
    .map((f) => `${f.label ? f.label + ': ' : ''}${f.group === 'backFields' ? stripTags(f.value) : f.value}`);
  if (bc?.altText && bc.altText !== bc.message) lines.unshift(`Card number: ${bc.altText}`);
  if (pass.voided) lines.unshift('⚠️ Wallet marks this pass as void.');
  card.notes = lines.join('\n').slice(0, 1500);
  card.wallet = { type: pass.passTypeIdentifier || '', serial: pass.serialNumber || '', org: t(pass.organizationName) || '', updatable: !!pass.webServiceURL, imported: now() };

  const img = ['strip@3x.png', 'strip@2x.png', 'strip.png', 'thumbnail@2x.png', 'thumbnail.png', 'logo@3x.png', 'logo@2x.png', 'logo.png'].find((k) => files.has(k));
  if (img) card.photos = { front: new Blob([await files.get(img)()], { type: 'image/png' }) };
  return card;
}

async function readPassFiles(fileList) {
  const out = [], errors = [];
  for (const f of fileList) {
    try {
      const buf = await f.arrayBuffer();
      if (/\.pkpasses$/i.test(f.name) || /pkpasses/.test(f.type)) {
        const inner = await unzip(buf);
        for (const [k, get] of inner) if (/\.pkpass$/i.test(k)) out.push(await readPass(await get()));
      } else out.push(await readPass(buf));
    } catch (e) { errors.push(`${f.name}: ${e.message}`); }
  }
  return { passes: out, errors };
}

// The same pass imported again (e.g. freshly downloaded) updates its card instead of duplicating it.
function mergePass(c, p) {
  const n = { ...c, code: p.code || c.code, expires: p.expires || c.expires, wallet: { ...c.wallet, ...p.wallet } };
  if (p.kind === c.kind) for (const k of ['amount', 'have', 'need']) if (p[k] != null) n[k] = p[k];
  const near = (a, b) => haversine(a, b) < 30;
  n.places = [...(c.places || []), ...p.places.filter((q) => !(c.places || []).some((x) => near(x, q)))];
  return n;
}

async function importPasses(fileList) {
  const { passes, errors } = await readPassFiles([...fileList]);
  if (errors.length) toast(errors[0], 4000);
  if (!passes.length) return;
  const match = (p) => p.wallet.serial && cards.find((c) => c.wallet?.serial === p.wallet.serial && c.wallet?.type === p.wallet.type);
  if (passes.length === 1 && !match(passes[0])) return renderEdit(newCard(passes[0]), true);
  let added = 0, updated = 0, last;
  for (const p of passes) {
    const m = match(p);
    if (m) { last = mergePass(m, p); await save(last, 'Updated from Wallet pass'); updated++; }
    else { last = newCard(p); await save(last, 'Imported from Wallet'); added++; }
  }
  const target = `#/card/${last.id}`;
  if (location.hash === target) route(); else location.hash = target;
  toast([added && `Added ${added}`, updated && `updated ${updated}`].filter(Boolean).join(', ').replace(/^u/, 'U') + ` card${added + updated === 1 ? '' : 's'} from Wallet`, 3000);
}

/* ---------------- Home Assistant ---------------- */
class HA {
  constructor(url, token) { this.url = url; this.token = token; this.id = 1; this.pending = new Map(); }
  open() {
    return new Promise((res, rej) => {
      const ws = new WebSocket(this.url.replace(/^http/, 'ws') + '/api/websocket');
      this.ws = ws;
      const fail = (m) => { rej(new Error(m)); try { ws.close(); } catch {} };
      const to = setTimeout(() => fail("Couldn't reach Home Assistant"), 10000);
      ws.onerror = () => { clearTimeout(to); fail("Couldn't reach Home Assistant (check the URL)"); };
      ws.onclose = () => { this.ws = null; for (const p of this.pending.values()) p.rej(new Error('Connection closed')); this.pending.clear(); };
      ws.onmessage = (ev) => {
        const m = JSON.parse(ev.data);
        if (m.type === 'auth_required') ws.send(JSON.stringify({ type: 'auth', access_token: this.token }));
        else if (m.type === 'auth_ok') { clearTimeout(to); res(this); }
        else if (m.type === 'auth_invalid') { clearTimeout(to); fail('Token was rejected'); }
        else if (m.type === 'result' && this.pending.has(m.id)) {
          const p = this.pending.get(m.id); this.pending.delete(m.id);
          m.success ? p.res(m.result) : p.rej(new Error(m.error?.message || 'Request failed'));
        }
      };
    });
  }
  call(msg) {
    return new Promise((res, rej) => {
      if (!this.ws || this.ws.readyState !== 1) return rej(new Error('Not connected'));
      const id = this.id++;
      this.pending.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, ...msg }));
    });
  }
}
let haConn;
async function haConnect() {
  if (!settings.haUrl || !settings.token) throw new Error('Add your Home Assistant URL and token');
  if (haConn?.ws?.readyState === 1 && haConn.url === settings.haUrl && haConn.token === settings.token) return haConn;
  haConn = await new HA(settings.haUrl, settings.token).open();
  return haConn;
}

function setDot(state) {
  const d = $('#sync-dot');
  d.className = 'sync-dot ' + (state || '');
  d.title = { ok: 'Synced with Home Assistant', busy: 'Syncing…', err: 'Sync failed' }[state] || 'Home Assistant sync off';
}

let syncTimer;
function scheduleSync(ms = 2500) {
  if (!settings.token) return;
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => sync().catch(() => {}), ms);
}

const compact = (c) => {
  const { photos, history, ...rest } = c;
  return { ...rest, history: (history || []).slice(0, 10), hasPhotos: !!(photos?.front || photos?.back) };
};

let syncing = null;
async function sync({ verbose = () => {} } = {}) {
  if (syncing) return syncing;
  syncing = (async () => {
    setDot('busy');
    try {
      verbose('Connecting…');
      const ha = await haConnect();

      // 1. pull cards other devices pushed
      verbose('Merging cards…');
      const states = await ha.call({ type: 'get_states' });
      const sensor = states.find((s) => s.entity_id === 'sensor.goodies');
      let pulled = 0;
      if (sensor?.attributes) {
        const tombs = sensor.attributes.tombstones || {};
        for (const [id, t] of Object.entries(tombs)) {
          const local = byId(id);
          if (local && local.updated < t) { cards = cards.filter((c) => c.id !== id); await delCard(id); }
          settings.tombstones[id] = Math.max(settings.tombstones[id] || 0, t);
        }
        for (const rc of sensor.attributes.cards || []) {
          if (settings.tombstones[rc.id] >= rc.updated) continue;
          const local = byId(rc.id);
          if (!local || rc.updated > local.updated) {
            const { hasPhotos, ...fields } = rc;
            const merged = { ...newCard(), ...local, ...fields, photos: local?.photos || {} };
            const i = cards.findIndex((c) => c.id === rc.id);
            if (i >= 0) cards[i] = merged; else cards.push(merged);
            await putCard(merged);
            pulled++;
          }
        }
      }
      // forget tombstones older than 60 days
      for (const [id, t] of Object.entries(settings.tombstones)) if (now() - t > 60 * 864e5) delete settings.tombstones[id];

      // 2. zones: one per place label
      verbose('Updating zones…');
      const want = new Map();
      for (const c of cards) for (const p of c.places || []) {
        const name = p.label.trim();
        if (!want.has(name)) want.set(name, { name, lat: p.lat, lng: p.lng, radius: p.radius || settings.radius, cards: [] });
        want.get(name).cards.push(c);
      }
      const zones = await ha.call({ type: 'zone/list' });
      const ours = zones.filter((z) => z.icon === ZONE_ICON);
      const theirs = new Set(zones.filter((z) => z.icon !== ZONE_ICON).map((z) => z.name.toLowerCase()).concat(['home']));
      const skipped = [];
      let created = 0, updated = 0, deleted = 0;
      for (const w of want.values()) {
        if (theirs.has(w.name.toLowerCase())) { skipped.push(w.name); continue; }
        const z = ours.find((x) => x.name === w.name);
        const body = { name: w.name, latitude: w.lat, longitude: w.lng, radius: Math.round(w.radius), icon: ZONE_ICON, passive: false };
        if (!z) { await ha.call({ type: 'zone/create', ...body }); created++; }
        else if (Math.abs(z.latitude - w.lat) > 1e-6 || Math.abs(z.longitude - w.lng) > 1e-6 || Math.round(z.radius) !== body.radius) {
          await ha.call({ type: 'zone/update', zone_id: z.id, ...body }); updated++;
        }
      }
      for (const z of ours) if (!want.has(z.name)) { await ha.call({ type: 'zone/delete', zone_id: z.id }); deleted++; }

      // 3. push data for the arrival automation (sensor.goodies)
      verbose('Sending cards…');
      const places = {};
      for (const w of want.values()) {
        if (skipped.includes(w.name)) continue;
        places[w.name] = {
          name: w.name,
          lines: w.cards.map((c) => `${KINDS[c.kind].emoji} ${c.name}: ${summary(c)}`),
          card_ids: w.cards.map((c) => c.id),
        };
      }
      const appUrl = location.origin + location.pathname;
      await ha.call({
        type: 'fire_event',
        event_type: 'goodies_sync',
        event_data: { updated: new Date().toISOString(), app_url: appUrl, places, notify: settings.notify, cards: cards.map(compact), tombstones: settings.tombstones },
      });
      settings.lastSync = now();
      saveSettings();
      setDot('ok');
      const totalZones = zones.length + created - deleted;
      const bits = [`Synced ${cards.length} cards, ${want.size} places`];
      if (pulled) bits.push(`${pulled} updated from other devices`);
      if (created || updated || deleted) bits.push(`zones +${created} ~${updated} −${deleted}`);
      if (skipped.length) bits.push(`skipped (name taken by an existing zone): ${skipped.join(', ')}`);
      if (totalZones > 20) bits.push(`⚠️ ${totalZones} zones: iPhones only watch 20 at once`);
      if (!settings.notify.length) bits.push('pick who to remind below');
      if (pulled && route.current?.startsWith('#/') && !route.current.startsWith('#/edit') && !route.current.startsWith('#/settings')) route();
      return bits.join(' · ');
    } catch (e) {
      setDot('err');
      throw e;
    } finally {
      syncing = null;
    }
  })();
  return syncing;
}

/* ---------------- Apple Reminders via Shortcuts ---------------- */
// One reminder per place, in a "Goodies" list, with a "when arriving" alert.
// The "Goodies Sync" shortcut does the Reminders work; Goodies only sends what changed.
settings.reminders = Object.assign({ enabled: false, shortcut: 'Goodies Sync', pushed: {} }, settings.reminders);
const slug = (s) => s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'place';
const appUrl = () => location.origin + location.pathname;

// One reminder per card per place. The key is self-delimiting ("[card-place]") so the
// shortcut's "notes contain goodies:[key]" match can't hit a longer key.
function reminderPlaces() {
  const out = [];
  for (const c of cards) {
    const many = (c.places || []).length > 1;
    for (const p of c.places || []) {
      const label = p.label.trim();
      const lines = [`${KINDS[c.kind].emoji} ${c.name}: ${summary(c)}`];
      if (c.code?.text) lines.push(`Card number: ${c.code.text}`);
      lines.push(`At: ${label}`);
      const item = {
        key: `[${c.id}-${p.id}]`,
        title: `🎟️ ${c.name}${many ? ` (${label})` : ''} · ${summary(c)}`,
        notes: `${lines.join('\n')}\n\ngoodies:[${c.id}-${p.id}]`,
        url: snapshotUrl(c),
        location: `${p.lat},${p.lng}`,
        address: p.addr || '',
        lat: p.lat, lng: p.lng, radius: Math.round(p.radius || settings.radius),
      };
      item.hash = hashStr(JSON.stringify([item.title, item.notes, item.url, item.location, item.address]));
      out.push(item);
    }
  }
  return out;
}

// A link that shows the card even where Goodies has no data (reminder links open in
// Safari, which keeps separate storage from the Home Screen app on iOS).
const b64url = (str) => btoa(String.fromCharCode(...new TextEncoder().encode(str))).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const unb64url = (b) => new TextDecoder().decode(Uint8Array.from(atob(b.replace(/-/g, '+').replace(/_/g, '/')), (ch) => ch.charCodeAt(0)));
function snapshotUrl(c) {
  const snap = { id: c.id, n: c.name, k: c.kind, c: c.color, h: c.have, nd: c.need, r: c.reward, a: c.amount, g: c.goal, code: c.code, t: c.updated };
  return `${appUrl()}#/v/${b64url(JSON.stringify(snap))}`;
}
function renderSnapshot(enc) {
  let s;
  try { s = JSON.parse(unb64url(enc)); } catch { location.hash = '#/'; return; }
  if (byId(s.id)) { location.replace(`#/card/${s.id}`); return; }
  const c = { ...newCard(), id: s.id, name: s.n, kind: s.k, color: s.c, have: s.h, need: s.nd, reward: s.r, amount: s.a, goal: s.g, code: s.code, updated: s.t };
  view().innerHTML = `
    <div class="hero" style="--c:${h(c.color)}">
      <div class="small sub">${KINDS[c.kind]?.emoji || ''} ${h(KINDS[c.kind]?.label || '')}</div>
      <h1>${h(c.name)}</h1>
      ${bigValue(c) ? `<div class="big-val">${bigValue(c)}</div>` : ''}
      <div class="sub">${h(summary(c))}</div>
    </div>
    ${c.code ? `<section><div class="barcode-box" data-present><div data-svg class="muted small">Rendering…</div><div class="code-text">${h(c.code.text)}</div></div>
      <p class="small muted" style="text-align:center">Tap to show full screen at the register</p></section>` : ''}
    <section><div class="panel small muted">Snapshot from ${h(new Date(c.updated).toLocaleString())}. Open Goodies from your Home Screen to punch or update this card.</div></section>`;
  if (c.code) {
    barcodeSvg(c.code).then((svg) => {
      const box = $('[data-svg]');
      if (!box) return;
      if (svg) { box.outerHTML = svg; $('.barcode-box').classList.toggle('qr', MATRIX.has(c.code.format)); } else box.textContent = '';
    });
    $('[data-present]').onclick = () => presentCode(c);
  }
}
function hashStr(s) { let x = 5381; for (let i = 0; i < s.length; i++) x = ((x << 5) + x + s.charCodeAt(i)) | 0; return (x >>> 0).toString(36); }

function reminderDiff() {
  const pushed = settings.reminders.pushed;
  const all = reminderPlaces();
  const changed = all.filter((p) => pushed[p.key] !== p.hash);
  const removed = Object.keys(pushed).filter((k) => !all.some((p) => p.key === k));
  return { all, changed, removed };
}
const remindersStale = () => settings.reminders.enabled && (() => { const d = reminderDiff(); return d.changed.length + d.removed.length > 0; })();

// Opens Shortcuts. iOS shows Goodies again when you switch back.
function pushReminders({ everything = false } = {}) {
  const d = reminderDiff();
  const places = (everything ? d.all : d.changed).map(({ hash, ...p }) => p);
  if (!places.length && !d.removed.length) { toast('Reminders are up to date'); return; }
  const payload = { list: settings.reminders.list || 'Goodies', app_url: appUrl(), places, removed: d.removed };
  const url = `shortcuts://run-shortcut?name=${encodeURIComponent(settings.reminders.shortcut)}&input=text&text=${encodeURIComponent(JSON.stringify(payload))}`;
  for (const p of d.all) settings.reminders.pushed[p.key] = p.hash;
  for (const k of d.removed) delete settings.reminders.pushed[k];
  saveSettings();
  location.href = url;
}

/* ---------------- router ---------------- */
function route() {
  const hash = location.hash || '#/';
  route.current = hash;
  window.scrollTo(0, 0);
  const [, page, id] = hash.split('/');
  if (page === 'v' && id) return renderSnapshot(id);
  if (page === 'card' && id) return renderCard(id);
  if (page === 'edit' && id) { const c = byId(id); return c ? renderEdit(c) : (location.hash = '#/'); }
  if (page === 'settings') return renderSettings();
  return renderHome();
}

async function refreshNearby() {
  nearCache = await checkNearby();
  if ((location.hash || '#/') === '#/') renderHome();
}

/* ---------------- boot ---------------- */
(async function boot() {
  cards = await loadAll();
  window.addEventListener('hashchange', () => { if (!$('.scanner')) $('#overlay').innerHTML = ''; route(); });
  route();
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch((e) => console.warn('SW', e));
  navigator.storage?.persist?.();
  if (settings.token) { setDot(''); sync().catch(() => {}); }
  refreshNearby();
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') { refreshNearby(); if (settings.token && now() - settings.lastSync > 5 * 60e3) sync().catch(() => {}); }
  });
})();
