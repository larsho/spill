// Phone controller. It connects straight to the big screen (WebRTC) and reconnects by itself.
const params = new URLSearchParams(location.search);
// ?slot=2 lets you test several players in tabs of the same browser.
const STORE_KEY = 'sb-player' + (params.get('slot') || '');
let session = store.get(STORE_KEY); // { code, playerId, name }
let state = null;
let screenKey = null;
const app = $('#app');

let peer = null;
let conn = null;
let retryTimer = null;
let failures = 0;
const pending = new Map(); // request id -> { ok, fail }
const photos = new Map();  // photo id -> data URL

const receive = assembler((id, url) => {
  photos.set(id, url);
  for (const img of document.querySelectorAll(`img[data-photo="${id}"]`)) img.src = url;
});

function setNet(text) {
  const el = $('#net');
  el.textContent = text;
  el.hidden = !text;
}

// ---------- connection ----------

function getPeer() {
  if (peer && !peer.destroyed && peer.open) return Promise.resolve(peer);
  if (peer && !peer.destroyed && !peer.disconnected) {
    return new Promise((ok, no) => { peer.once('open', () => ok(peer)); peer.once('error', no); });
  }
  if (peer) peer.destroy();
  return new Promise((ok, no) => {
    const p = new Peer(peerOpts());
    peer = p;
    p.once('open', () => ok(p));
    p.on('error', (e) => { if (!p.open) no(new Error('No network connection')); });
    p.on('disconnected', () => setTimeout(() => !p.destroyed && p.reconnect(), 2000));
  });
}

async function openConn(code) {
  const p = await getPeer();
  return new Promise((ok, no) => {
    const c = p.connect(PEER_PREFIX + code, { reliable: true, serialization: 'json' });
    const onErr = (e) => {
      if (e.type !== 'peer-unavailable') return;
      done();
      no(new Error('No game with that code'));
    };
    const timer = setTimeout(() => { done(); c.close(); no(new Error('The big screen did not answer')); }, 15000);
    const done = () => { clearTimeout(timer); p.off('error', onErr); };
    p.on('error', onErr);
    c.on('open', () => { done(); ok(c); });
  });
}

function call(path, body, timeoutMs = 20000) {
  return new Promise((ok, no) => {
    if (!conn || !conn.open) return no(new Error('Not connected to the big screen'));
    const id = rid();
    pending.set(id, { ok, fail: no });
    conn.send({ t: 'req', rid: id, path, body });
    setTimeout(() => { if (pending.delete(id)) no(new Error('No answer from the big screen')); }, timeoutMs);
  });
}

function onData(d) {
  if (!d || typeof d !== 'object') return;
  if (d.t === 'state') { state = d.v; render(); }
  else if (d.t === 'img') receive(d);
  else if (d.t === 'res') {
    const w = pending.get(d.rid);
    if (!w) return;
    pending.delete(d.rid);
    if (d.ok) w.ok(d.data); else w.fail(new Error(d.error));
  } else if (d.t === 'gone') endSession('That game has ended, or you were removed.');
}

// Connect to the game with this code and join it (again, if playerId is given).
async function attach(code, name, playerId) {
  const c = await openConn(code);
  if (conn && conn !== c) conn.close();
  conn = c;
  c.on('data', onData);
  c.on('close', () => {
    if (conn !== c) return;
    conn = null;
    for (const w of pending.values()) w.fail(new Error('Lost the connection'));
    pending.clear();
    if (session) reconnectSoon();
  });
  const res = await call('join', { name, playerId });
  session = { code: res.code, playerId: res.playerId, name: res.name };
  store.set(STORE_KEY, session);
  store.set('sb-name', res.name);
  failures = 0;
  setNet('');
}

function reconnectSoon(delay = 2000) {
  setNet('Reconnecting to the big screen…');
  clearTimeout(retryTimer);
  retryTimer = setTimeout(async () => {
    if (!session || (conn && conn.open)) return;
    try {
      await attach(session.code, session.name, session.playerId);
    } catch {
      if (++failures >= 30) endSession('Lost the game. Has the big screen been closed?');
      else reconnectSoon();
    }
  }, delay);
}

// A phone that wakes up from sleep reconnects at once.
document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && session && !(conn && conn.open)) reconnectSoon(0);
});

function endSession(message) {
  const code = session?.code;
  store.del(STORE_KEY);
  session = null;
  state = null;
  clearTimeout(retryTimer);
  setNet('');
  if (conn) { const c = conn; conn = null; c.close(); }
  showJoin(message, code);
}

// ---------- joining ----------

function showJoin(message, presetCode) {
  screenKey = 'join';
  $('#bar').hidden = true;
  const code = h('input', { class: 'code-input', maxlength: 4, autocomplete: 'off', autocapitalize: 'characters', spellcheck: 'false', placeholder: 'ABCD', value: presetCode || '' });
  const name = h('input', { maxlength: 20, autocomplete: 'nickname', placeholder: 'Your name', value: session?.name || store.get('sb-name') || '' });
  const btn = h('button', { class: 'primary block', type: 'submit' }, 'Join game');
  const form = h('form', { class: 'card', onsubmit: async (e) => {
    e.preventDefault();
    btn.disabled = true;
    btn.textContent = 'Connecting…';
    try {
      const c = code.value.trim().toUpperCase();
      await attach(c, name.value, session?.code === c ? session.playerId : undefined);
    } catch (err) {
      toast(err.message);
      btn.disabled = false;
      btn.textContent = 'Join game';
    }
  } },
    h('label', { class: 'field' }, 'Game code', code),
    h('label', { class: 'field' }, 'Name', name),
    btn);
  app.replaceChildren(...[
    h('div', { class: 'logo-big' }, 'Shutter', h('span', {}, 'bluff')),
    h('p', { class: 'muted', style: 'text-align:center;margin:0' }, 'The code is on the big screen.'),
    message && h('div', { class: 'card', style: 'color:var(--pink)' }, message),
    form,
    privacyNote(),
    h('p', { class: 'privacy-note' }, h('a', { href: 'host.html' + location.search }, 'Start a new game on this screen (big screen)')),
  ].filter(Boolean));
  (code.value ? name : code).focus();
}

// ---------- rendering ----------

const nameOf = (id) => state.players.find((p) => p.id === id)?.name ?? 'Someone';

function render() {
  const me = state.me;
  const isTeller = state.storytellerId === me.id;
  setRemaining(state.remainingMs);
  $('#bar').hidden = false;
  $('#bar .name').textContent = me.name;
  $('#bar .score').textContent = `${me.score} pts`;

  const key = [state.phase, state.round, isTeller, me.photoId, photos.has(me.photoId)].join('|');
  if (key !== screenKey) {
    screenKey = key;
    const build = screens[state.phase];
    app.replaceChildren(...[].concat(build(me, isTeller)));
    window.scrollTo(0, 0);
  }
  // Keep the vote highlight in sync without rebuilding.
  for (const t of app.querySelectorAll('.vote-grid .tile')) t.classList.toggle('selected', t.dataset.id === me.vote);
  const vs = $('#voteStatus');
  if (vs) vs.textContent = me.vote ? 'Vote sent. Tap another photo to change it.' : 'Tap the photo you think is theirs.';
  tick();
}

function waiting(emoji, title, sub) {
  return h('div', { class: 'waiting' },
    h('div', { class: 'emoji' }, emoji),
    h('h1', {}, title),
    sub && h('p', { class: 'muted', style: 'margin:0' }, sub));
}

function photoPicker(onPicked) {
  const label = h('span', {}, '📷 Choose or take a photo');
  const preview = h('img', { alt: '' });
  const input = h('input', { type: 'file', accept: 'image/*', onchange: async () => {
    const f = input.files[0];
    if (!f) return;
    label.textContent = 'Loading…';
    try {
      const url = await prepPhoto(f);
      preview.src = url;
      wrap.classList.add('has');
      onPicked(url);
    } catch (e) {
      toast(e.message);
    }
    label.textContent = wrap.classList.contains('has') ? 'Tap to choose a different photo' : '📷 Choose or take a photo';
  } });
  const wrap = h('label', { class: 'picker' }, input, preview, label);
  return wrap;
}

// Sends the photo in pieces, then asks the big screen to use it.
async function upload(url, caption) {
  if (!conn || !conn.open) throw new Error('Not connected to the big screen');
  const id = rid();
  sendPhoto(conn, id, url);
  const res = await call('photo', { photoId: id, caption }, 60000);
  photos.set(res.photoId, url);
  render();
}

function timerRow(label) {
  return h('div', { class: 'timer-row' }, label, h('span', { 'data-timer': true }));
}

const screens = {
  lobby: (me) => waiting('👋', `You're in, ${me.name}!`, 'Watch the big screen. The game starts when the host is ready.'),

  telling(me, isTeller) {
    if (!isTeller) return waiting('🤫', `${nameOf(state.storytellerId)} is the storyteller`, 'They’re picking a photo and writing a caption…');

    let photo = null;
    const caption = h('textarea', { rows: 2, maxlength: 140, placeholder: 'A word, a feeling, a song line… not too obvious!' });
    const send = h('button', { class: 'primary block', disabled: true }, 'Send to the big screen');
    const refresh = () => (send.disabled = !(photo && caption.value.trim()));
    caption.addEventListener('input', refresh);
    send.onclick = async () => {
      send.disabled = true;
      send.textContent = 'Sending…';
      try {
        await upload(photo, caption.value.trim());
      } catch (e) {
        toast(e.message);
        send.textContent = 'Send to the big screen';
        refresh();
      }
    };
    return [
      h('h1', {}, 'You’re the storyteller ✨'),
      h('p', { class: 'muted', style: 'margin:0' }, 'Pick one of your photos and write a caption for it. You score if some players find your photo, but not all of them.'),
      photoPicker((url) => { photo = url; refresh(); }),
      h('label', { class: 'field' }, 'Caption', caption),
      send,
      privacyNote('Only a smaller copy is sent, without location data. It’s deleted when the next round starts and never saved.'),
    ];
  },

  matching(me, isTeller) {
    if (isTeller) {
      return [
        h('div', { class: 'caption-card' }, state.caption),
        timerRow('Others are hunting for photos'),
        waiting('🕵️', 'Nice one!', 'Everyone else is now looking for a photo that fits your caption.'),
      ];
    }
    const top = [
      h('div', { class: 'caption-card' }, state.caption),
      timerRow('Time left'),
    ];
    if (me.photoId) {
      return [...top,
        h('div', { class: 'card sent' },
          h('div', { class: 'ok' }, '✓ Photo sent'),
          photos.has(me.photoId) && h('img', { src: photos.get(me.photoId), alt: 'Your photo' }),
          h('div', { class: 'muted' }, 'You can swap it until the timer runs out.')),
        swapPicker(),
      ];
    }
    let photo = null;
    const send = h('button', { class: 'primary block', disabled: true }, 'Send my photo');
    send.onclick = async () => {
      send.disabled = true;
      send.textContent = 'Sending…';
      try { await upload(photo); } catch (e) { toast(e.message); send.disabled = false; send.textContent = 'Send my photo'; }
    };
    return [...top,
      h('p', { class: 'muted', style: 'margin:0;text-align:center' }, `Find a photo that fits ${nameOf(state.storytellerId)}’s caption.`),
      photoPicker((url) => { photo = url; send.disabled = false; }),
      send,
      privacyNote('Only a smaller copy is sent, without location data. It’s deleted when the next round starts and never saved.'),
    ];
  },

  voting(me, isTeller) {
    if (isTeller) return [h('div', { class: 'caption-card' }, state.caption), waiting('🤞', 'Everyone is voting', 'Fingers crossed that some find yours, but not everyone!')];
    const options = state.photos.filter((p) => p.id !== me.photoId);
    return [
      h('div', { class: 'caption-card' }, state.caption),
      h('h1', { style: 'text-align:center;font-size:1.4rem' }, `Which one is ${nameOf(state.storytellerId)}’s?`),
      h('p', { class: 'muted', id: 'voteStatus', style: 'margin:0;text-align:center' }),
      h('div', { class: 'vote-grid' }, options.map((ph) =>
        h('div', { class: 'tile', 'data-id': ph.id, onclick: () => vote(ph.id) },
          h('img', { src: photos.get(ph.id), 'data-photo': ph.id, alt: `Photo ${ph.n}` }),
          h('div', { class: 'num' }, ph.n)))),
      h('p', { class: 'muted', style: 'margin:0;text-align:center;font-size:0.9rem' }, 'Numbers match the big screen. Your own photo isn’t shown.'),
    ];
  },

  reveal(me, isTeller) {
    const res = state.results;
    const gain = res.gains[me.id] || 0;
    const original = state.photos.find((p) => p.original);
    const lines = [];
    if (isTeller) {
      if (res.storytellerScored) lines.push([`${res.correct} of ${res.guessers} found your photo`, 3 + res.correct]);
      else if (res.correct === 0) lines.push(['Nobody found your photo', 0]);
      else lines.push(['Everyone found it. Too obvious!', 0]);
    } else {
      if (!me.vote) lines.push(['You didn’t vote', 0]);
      else if (me.vote === original.id) lines.push(['You found the original!', 3]);
      else lines.push([`Not quite. It was #${original.n}`, 0]);
      const mine = state.photos.find((p) => p.ownerId === me.id);
      if (mine) lines.push([`${plural(mine.voters.length, 'player')} picked your photo`, mine.voters.length]);
    }
    return [
      h('div', { class: 'card', style: 'align-items:center' },
        h('div', { class: 'muted' }, 'This round'),
        h('div', { class: 'result-big' }, `+${gain}`),
        h('div', { class: 'muted' }, `Total: ${me.score} points`)),
      h('div', { class: 'card', style: 'gap:0' }, lines.map(([text, pts]) =>
        h('div', { class: 'result-line' }, h('span', {}, text), h('b', { class: pts ? '' : 'zero' }, `+${pts}`)))),
      h('p', { class: 'muted', style: 'text-align:center' }, 'See who picked what on the big screen.'),
    ];
  },

  final(me) {
    const list = [...state.players].sort((a, b) => b.score - a.score);
    const rank = list.findIndex((p) => p.score === me.score) + 1;
    return [
      waiting(rank === 1 ? '🏆' : '🎉', rank === 1 ? 'You won!' : `You came #${rank}`, `${me.score} points. Thanks for playing!`),
      privacyNote('All photos from this game have been deleted.'),
    ];
  },
};

function swapPicker() {
  return photoPicker(async (url) => {
    try { await upload(url); toast('Photo swapped'); } catch (e) { toast(e.message); }
  });
}

async function vote(photoId) {
  if (state.phase !== 'voting') return;
  state.me.vote = photoId; // optimistic
  render();
  try {
    await call('vote', { photoId });
  } catch (e) {
    toast(e.message);
  }
}

// ---------- boot ----------

const hashCode = location.hash.slice(1).toUpperCase().replace(/[^A-Z]/g, '').slice(0, 4);
if (session && (!hashCode || hashCode === session.code)) {
  app.replaceChildren(h('div', { class: 'waiting' }, h('span', { class: 'dots' }, 'Connecting')));
  attach(session.code, session.name, session.playerId).catch(() => showJoin('Could not reach that game.', session.code));
} else {
  showJoin(null, hashCode);
}
