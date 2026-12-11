// Shared helpers for the big screen and the phones.
// No server: the big screen runs the game in its own memory, and the phones
// connect to it directly over WebRTC (PeerJS). PeerJS' public server only
// introduces them to each other; game data and photos never pass through it.
const $ = (sel, el = document) => el.querySelector(sel);

function h(tag, attrs, ...kids) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'style') el.style.cssText = v;
    else if (k.startsWith('on')) el.addEventListener(k.slice(2), v);
    else el.setAttribute(k, v === true ? '' : v);
  }
  for (const kid of kids.flat()) {
    if (kid == null || kid === false) continue;
    el.append(kid.nodeType ? kid : String(kid));
  }
  return el;
}

const store = {
  get(k) {
    try { return JSON.parse(localStorage.getItem(k)); } catch { return null; }
  },
  set(k, v) {
    try { localStorage.setItem(k, JSON.stringify(v)); } catch {}
  },
  del(k) {
    try { localStorage.removeItem(k); } catch {}
  },
};

// ---------- network ----------

// A game's code ABCD is the big screen's peer id "shutterbluff-ABCD".
const PEER_PREFIX = 'shutterbluff-';

// ?server=host:port uses your own PeerJS server (npx peer --port 9000) in place of the public one.
function peerOpts() {
  const s = new URLSearchParams(location.search).get('server');
  if (!s) return {};
  const [host, port] = s.split(':');
  return { host, port: Number(port) || 9000, path: '/', secure: location.protocol === 'https:' };
}

function randInt(n) {
  const a = new Uint32Array(1);
  crypto.getRandomValues(a);
  return a[0] % n;
}
function rid(n = 9) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return btoa(String.fromCharCode(...a)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

// Photos travel as JPEG data URLs cut into small text messages, which every browser delivers.
const CHUNK = 16000;
function sendPhoto(conn, id, url) {
  const n = Math.ceil(url.length / CHUNK);
  for (let i = 0; i < n; i++) conn.send({ t: 'img', id, i, n, s: url.slice(i * CHUNK, (i + 1) * CHUNK) });
}
// Puts the pieces back together; calls onDone(id, url) when a photo is complete.
function assembler(onDone) {
  const parts = new Map();
  return (d) => {
    if (typeof d.id !== 'string' || typeof d.s !== 'string' || !(d.n > 0 && d.n <= 1000) || !(d.i >= 0 && d.i < d.n)) return;
    let b = parts.get(d.id);
    if (!b) {
      if (parts.size > 30) parts.clear();
      b = { parts: new Array(d.n), got: 0 };
      parts.set(d.id, b);
    }
    if (b.parts[d.i] === undefined) { b.parts[d.i] = d.s; b.got++; }
    if (b.got === d.n) {
      parts.delete(d.id);
      const url = b.parts.join('');
      if (/^data:image\/jpeg;base64,[A-Za-z0-9+/=]+$/.test(url)) onDone(d.id, url);
    }
  };
}

// ---------- countdown ----------

// Any element with [data-timer] shows the time left.
let deadlineAt = null;
function setRemaining(ms) {
  deadlineAt = ms == null ? null : Date.now() + ms;
  tick();
}
function fmtTime(ms) {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
function tick() {
  for (const el of document.querySelectorAll('[data-timer]')) {
    if (deadlineAt == null) { el.textContent = ''; continue; }
    const ms = Math.max(0, deadlineAt - Date.now());
    el.textContent = fmtTime(ms);
    el.classList.toggle('urgent', ms <= 10000);
  }
}
setInterval(tick, 250);

function toast(msg) {
  const el = h('div', { class: 'toast' }, msg);
  document.body.append(el);
  setTimeout(() => el.classList.add('out'), 3200);
  setTimeout(() => el.remove(), 3700);
}

// ---------- photos ----------

// Draws an image (a file or a data URL) smaller, as a JPEG data URL.
// Re-encoding drops location and camera data, and turns iPhone HEIC into JPEG.
function shrink(src, max, quality) {
  return new Promise((resolve, reject) => {
    const isFile = typeof src !== 'string';
    const url = isFile ? URL.createObjectURL(src) : src;
    const img = new Image();
    img.onload = () => {
      const s = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
      const c = document.createElement('canvas');
      c.width = Math.round(img.naturalWidth * s);
      c.height = Math.round(img.naturalHeight * s);
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      if (isFile) URL.revokeObjectURL(url);
      resolve(c.toDataURL('image/jpeg', quality));
    };
    img.onerror = () => {
      if (isFile) URL.revokeObjectURL(url);
      reject(new Error("Couldn't open that photo. Try another one."));
    };
    img.src = url;
  });
}
const prepPhoto = (file) => shrink(file, 1280, 0.8); // what a phone sends to the big screen
const makeThumb = (url) => shrink(url, 640, 0.7);    // what the big screen sends to phones for voting

// The privacy promise, shown wherever photos are involved.
function privacyNote(text) {
  return h('p', { class: 'privacy-note' },
    h('span', { 'aria-hidden': 'true' }, '🔒 '),
    text || 'Your photos are never saved. They go straight to the big screen and live only in its memory for one round.',
    ' ', h('a', { href: 'privacy.html', target: '_blank', rel: 'noopener' }, 'How it works'));
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
