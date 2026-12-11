// Big screen. It is the game's server: all game state lives in this tab's memory,
// and the phones connect to it directly (WebRTC). Close the tab and the game is gone.
const MAX_PLAYERS = 16;
let r = null; // the room
let peer = null;
let netStatus = 'Connecting…';
let state = null;
let stageKey = null;
let primaryAction = null; // what Enter / Space does

const fail = (message) => new Error(message);

function newCode() {
  const letters = 'ABCDEFGHJKLMNPQRSTUVWXYZ';
  return Array.from({ length: 4 }, () => letters[randInt(letters.length)]).join('');
}

function shuffle(arr) {
  for (let i = arr.length - 1; i > 0; i--) {
    const j = randInt(i + 1);
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

// ---------- room ----------

function newRoom(code) {
  const room = {
    code,
    players: [], // { id, name, score, conn, sent: Set of photo ids the phone has }
    phase: 'lobby',
    timerSec: 90,
    round: 0,
    turn: -1,
    storytellerId: null,
    deadline: 0,
    timer: null,
  };
  resetRoundData(room);
  return room;
}

const isConnected = (p) => !!(p.conn && p.conn.open);
const nonTellers = () => r.players.filter((p) => p.id !== r.storytellerId);

function clearTimer() {
  if (r.timer) clearTimeout(r.timer);
  r.timer = null;
  r.deadline = 0;
}

function resetRoundData(room) {
  room.caption = '';
  room.photos = []; // { id, ownerId, url, thumb }
  room.order = [];
  room.votes = new Map();
  room.results = null;
  for (const p of room.players) p.sent = new Set();
}

// ---------- game flow ----------

function startRound() {
  const n = r.players.length;
  if (n < 2) throw fail('Need at least 2 players');
  clearTimer();
  // Rotate the storyteller, skipping players whose phone isn't connected.
  let t = r.turn;
  for (let i = 0; i < n; i++) {
    t = (t + 1) % n;
    if (isConnected(r.players[t])) break;
  }
  r.turn = t;
  r.round++;
  r.storytellerId = r.players[t].id;
  resetRoundData(r);
  r.phase = 'telling';
}

function endMatching() {
  if (r.phase !== 'matching') return;
  clearTimer();
  r.order = shuffle([...r.photos]);
  r.phase = 'voting';
}

function reveal() {
  if (r.phase !== 'voting') return;
  const st = r.storytellerId;
  const original = r.photos.find((p) => p.ownerId === st);
  const gains = {};
  const add = (id, n) => (gains[id] = (gains[id] || 0) + n);

  const guessers = [...r.votes.keys()].filter((id) => id !== st);
  const correct = guessers.filter((id) => r.votes.get(id) === original.id);

  // Storyteller: 3 + 1 per correct guesser, but nothing if nobody or everybody found it.
  const storytellerScored = correct.length > 0 && correct.length < guessers.length;
  if (storytellerScored) add(st, 3 + correct.length);
  // Guessers: 3 for finding the original.
  for (const id of correct) add(id, 3);
  // Decoys: 1 per vote your photo received.
  for (const [voter, photoId] of r.votes) {
    if (photoId === original.id) continue;
    const ph = r.photos.find((p) => p.id === photoId);
    if (ph && ph.ownerId !== voter) add(ph.ownerId, 1);
  }
  for (const p of r.players) p.score += gains[p.id] || 0;

  r.results = { gains, correct: correct.length, guessers: guessers.length, storytellerScored };
  r.phase = 'reveal';
}

// ---------- what each screen sees ----------

function view(me) {
  const v = {
    code: r.code,
    phase: r.phase,
    round: r.round,
    timerSec: r.timerSec,
    storytellerId: r.storytellerId,
    remainingMs: r.deadline ? Math.max(0, r.deadline - Date.now()) : null,
    players: r.players.map((p) => ({
      id: p.id,
      name: p.name,
      score: p.score,
      connected: isConnected(p),
      submitted: r.photos.some((ph) => ph.ownerId === p.id),
      voted: r.votes.has(p.id),
    })),
  };
  if (['matching', 'voting', 'reveal'].includes(r.phase)) v.caption = r.caption;
  // Phones get photo ids only; the photos themselves are sent once each (see broadcast).
  const url = (ph) => (me ? undefined : ph.url);
  if (r.phase === 'voting') {
    v.photos = r.order.map((ph, i) => ({ id: ph.id, n: i + 1, url: url(ph) }));
  }
  if (r.phase === 'reveal') {
    v.photos = r.order.map((ph, i) => ({
      id: ph.id,
      n: i + 1,
      url: url(ph),
      ownerId: ph.ownerId,
      original: ph.ownerId === r.storytellerId,
      voters: [...r.votes].filter(([, pid]) => pid === ph.id).map(([vid]) => vid),
    }));
    v.results = r.results;
  }
  if (me) {
    const mine = r.photos.find((ph) => ph.ownerId === me.id);
    v.me = { id: me.id, name: me.name, score: me.score, photoId: mine ? mine.id : null, vote: r.votes.get(me.id) || null };
  }
  return v;
}

function broadcast() {
  state = view(null);
  render();
  for (const p of r.players) {
    if (!isConnected(p)) continue;
    p.conn.send({ t: 'state', v: view(p) });
    // While voting, each phone needs the others' photos: send the ones it doesn't have yet.
    if (r.phase !== 'voting') continue;
    for (const ph of r.order) {
      if (ph.ownerId === p.id || p.sent.has(ph.id)) continue;
      sendPhoto(p.conn, ph.id, ph.thumb);
      p.sent.add(ph.id);
    }
  }
}

// ---------- what phones can ask ----------

function playerOf(conn) {
  const p = r.players.find((p) => p.id === conn.playerId && p.conn === conn);
  if (!p) throw fail('You are not in this game');
  return p;
}

const playerRoutes = {
  join(conn, b) {
    const name = String(b.name || '').trim().slice(0, 20);
    let p = b.playerId && r.players.find((p) => p.id === b.playerId);
    if (p) {
      if (name) p.name = name;
    } else {
      if (!name) throw fail('Enter your name');
      if (r.players.length >= MAX_PLAYERS) throw fail('This game is full');
      p = { id: rid(), name, score: 0, conn: null, sent: new Set() };
      r.players.push(p);
    }
    // A phone that reconnects replaces its old connection.
    if (p.conn && p.conn !== conn) p.conn.close();
    p.conn = conn;
    p.sent = new Set();
    conn.playerId = p.id;
    broadcast();
    return { code: r.code, playerId: p.id, name: p.name };
  },

  async photo(conn, b) {
    const p = playerOf(conn);
    const url = conn.uploads.get(b.photoId);
    if (!url) throw fail('The photo did not arrive. Try again.');
    conn.uploads.delete(b.photoId);
    const thumb = await makeThumb(url);
    const photo = { id: rid(), ownerId: p.id, url, thumb };

    if (r.phase === 'telling' && p.id === r.storytellerId) {
      const caption = String(b.caption || '').trim().slice(0, 140);
      if (!caption) throw fail('Write a caption first');
      r.caption = caption;
      r.photos = [photo];
      r.phase = 'matching';
      r.deadline = Date.now() + r.timerSec * 1000;
      r.timer = setTimeout(() => {
        r.timer = null;
        endMatching();
        broadcast();
      }, r.timerSec * 1000);
    } else if (r.phase === 'matching' && p.id !== r.storytellerId) {
      r.photos = r.photos.filter((ph) => ph.ownerId !== p.id);
      r.photos.push(photo);
      // Everyone (with a connected phone) is in? Don't wait for the timer.
      const waiting = nonTellers().filter((q) => isConnected(q) && !r.photos.some((ph) => ph.ownerId === q.id));
      if (!waiting.length) endMatching();
    } else {
      throw fail('Too late, the round has moved on');
    }
    broadcast();
    return { ok: true, photoId: photo.id };
  },

  vote(conn, b) {
    const p = playerOf(conn);
    if (r.phase !== 'voting') throw fail('Voting is closed');
    if (p.id === r.storytellerId) throw fail("You're the storyteller this round");
    const ph = r.order.find((x) => x.id === b.photoId);
    if (!ph) throw fail('Unknown photo');
    if (ph.ownerId === p.id) throw fail("That's your own photo");
    r.votes.set(p.id, ph.id);
    const waiting = nonTellers().filter((q) => isConnected(q) && !r.votes.has(q.id));
    if (!waiting.length) reveal();
    broadcast();
    return { ok: true };
  },
};

function onConnection(conn) {
  conn.uploads = new Map(); // photos this phone has sent, by the phone's id for them
  const receive = assembler((id, url) => {
    conn.uploads.set(id, url);
    if (conn.uploads.size > 4) conn.uploads.delete(conn.uploads.keys().next().value);
  });
  conn.on('data', async (d) => {
    if (!d || typeof d !== 'object') return;
    if (d.t === 'img') return receive(d);
    if (d.t !== 'req') return;
    let res;
    try {
      const route = Object.hasOwn(playerRoutes, d.path) && playerRoutes[d.path];
      if (!route) throw fail('Unknown request');
      res = { ok: true, data: await route(conn, d.body || {}) };
    } catch (e) {
      res = { ok: false, error: e.message };
    }
    if (conn.open) conn.send({ t: 'res', rid: d.rid, ...res });
  });
  conn.on('close', () => {
    const p = r.players.find((p) => p.conn === conn);
    if (p) { p.conn = null; broadcast(); }
  });
  conn.on('error', () => {});
}

// ---------- the big screen's own buttons ----------

const actions = {
  start() {
    if (!['lobby', 'reveal'].includes(r.phase)) throw fail('A round is in progress');
    startRound();
  },
  skip() {
    if (r.phase !== 'telling') throw fail('Can only skip before a photo is sent');
    r.round--; // same round number, different storyteller
    startRound();
  },
  'end-timer'() { endMatching(); },
  reveal() { reveal(); },
  finish() {
    clearTimer();
    resetRoundData(r); // game over: drop the last round's photos right away
    r.phase = 'final';
  },
  'new-game'() {
    clearTimer();
    resetRoundData(r);
    for (const p of r.players) p.score = 0;
    Object.assign(r, { phase: 'lobby', round: 0, turn: -1, storytellerId: null });
  },
  timer({ seconds }) {
    r.timerSec = Math.max(15, Math.min(600, Math.round(Number(seconds) || 90)));
  },
  kick({ playerId }) {
    if (!['lobby', 'reveal', 'final'].includes(r.phase)) throw fail('Remove players between rounds');
    const idx = r.players.findIndex((p) => p.id === playerId);
    if (idx < 0) throw fail('No such player');
    const [p] = r.players.splice(idx, 1);
    r.photos = r.photos.filter((ph) => ph.ownerId !== p.id);
    r.order = r.order.filter((ph) => ph.ownerId !== p.id);
    if (idx <= r.turn) r.turn--;
    if (p.conn) { const c = p.conn; p.conn = null; if (c.open) c.send({ t: 'gone' }); setTimeout(() => c.close(), 500); }
  },
};
function host(action, arg) {
  try {
    actions[action](arg || {});
    broadcast();
  } catch (e) {
    toast(e.message);
  }
}

// ---------- the peer ----------

function startPeer(tries = 0) {
  peer = new Peer(PEER_PREFIX + r.code, peerOpts());
  peer.on('open', () => { netStatus = ''; render(); });
  peer.on('connection', onConnection);
  peer.on('disconnected', () => {
    if (peer.destroyed) return;
    netStatus = 'Reconnecting…';
    render();
    setTimeout(() => !peer.destroyed && peer.reconnect(), 2000);
  });
  peer.on('error', (e) => {
    if (e.type === 'unavailable-id') {
      // After a reload the old code may still be taken for a moment; then pick a new one.
      peer.destroy();
      if (tries < 3) return setTimeout(() => startPeer(tries + 1), 2000);
      r.code = newCode();
      store.set('sb-host-code', r.code);
      broadcast();
      startPeer();
    } else if (['network', 'server-error', 'socket-error', 'socket-closed'].includes(e.type)) {
      netStatus = 'No connection. Retrying…';
      render();
    } else if (e.type !== 'peer-unavailable') {
      toast('Network: ' + e.type);
    }
  });
}

// ---------- rendering ----------

const nameOf = (id) => state.players.find((p) => p.id === id)?.name ?? 'Someone';

function render() {
  setRemaining(state.remainingMs);
  $('#codePill').textContent = state.code;
  $('#roundPill').textContent = state.round ? `Round ${state.round}` : 'Lobby';
  $('#roundPill').style.display = state.phase === 'final' ? 'none' : '';
  $('#netPill').textContent = netStatus;
  $('#netPill').hidden = !netStatus;

  const key = [state.phase, state.round, state.storytellerId, state.code,
    state.phase === 'lobby' ? state.players.map((p) => p.id + p.name).join() : '',
    state.phase === 'lobby' ? state.timerSec : '',
  ].join('|');
  if (key !== stageKey) {
    stageKey = key;
    primaryAction = null;
    $('#stage').replaceChildren(...[].concat(stages[state.phase]()));
  }
  liveUpdate();
  renderPlayers();
  tick();
}

// Parts of the stage that change without a full rebuild.
function liveUpdate() {
  const others = state.players.filter((p) => p.id !== state.storytellerId);
  const sub = $('#submittedCount');
  if (sub) sub.textContent = `${others.filter((p) => p.submitted).length} / ${others.length} photos in`;
  const voted = $('#votedCount');
  if (voted) voted.textContent = `${others.filter((p) => p.voted).length} / ${others.length} voted`;
  for (const p of state.players) {
    const el = document.querySelector(`.lobby-players [data-id="${p.id}"]`);
    if (el) el.classList.toggle('off', !p.connected);
  }
}

function renderPlayers() {
  const footer = $('#players');
  if (state.phase === 'lobby' || state.phase === 'final') return footer.replaceChildren();
  const gains = state.results?.gains || {};
  const list = [...state.players].sort((a, b) => b.score - a.score);
  footer.replaceChildren(...list.map((p) => {
    const teller = p.id === state.storytellerId;
    const done = (state.phase === 'matching' && p.submitted && !teller) || (state.phase === 'voting' && p.voted);
    let icon = '';
    if (teller && state.phase !== 'reveal') icon = '★';
    else if (done) icon = '✓';
    return h('div', { class: `chip${p.connected ? '' : ' off'}${teller ? ' teller' : ''}${done ? ' done' : ''}` },
      icon && h('span', {}, icon),
      p.name,
      h('span', { class: 'score' }, p.score),
      state.phase === 'reveal' && gains[p.id] ? h('span', { class: 'gain' }, `+${gains[p.id]}`) : null
    );
  }));
}

function button(label, onclick, primary) {
  const b = h('button', { class: primary ? 'primary' : 'ghost', onclick }, label);
  if (primary) primaryAction = onclick;
  return b;
}

function photoGrid(photos, decorate) {
  const n = photos.length;
  const cols = n <= 4 ? Math.max(n, 1) : n <= 8 ? Math.ceil(n / 2) : Math.ceil(n / 3);
  const rows = Math.ceil(n / cols);
  return h('div', { class: 'grid', style: `grid-template-columns:repeat(${cols},minmax(0,1fr));grid-template-rows:repeat(${rows},minmax(0,1fr))` },
    photos.map((ph) => {
      const tile = h('div', { class: 'tile' },
        h('img', { src: ph.url, alt: `Photo ${ph.n}` }),
        h('div', { class: 'num' }, ph.n));
      if (decorate) decorate(tile, ph);
      return tile;
    }));
}

// Where phones go: this folder, with ?server=… kept for testing, and the code after #.
function joinUrl() {
  const dir = location.pathname.replace(/host(\.html)?$/, '');
  return { shown: location.host + dir, full: location.origin + dir + location.search + '#' + state.code };
}

const stages = {
  lobby() {
    const url = joinUrl();
    const qr = h('div', { class: 'qr' });
    if (window.qrcode) {
      const q = qrcode(0, 'M');
      q.addData(url.full);
      q.make();
      qr.innerHTML = q.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    } else qr.remove();

    const canStart = state.players.length >= 2;
    const setTimer = (d) => host('timer', { seconds: state.timerSec + d });

    return h('div', { class: 'lobby' },
      h('div', { class: 'join-card' },
        h('div', { class: 'muted' }, 'On your phone, open'),
        h('div', { class: 'url' }, url.shown),
        h('div', { class: 'muted' }, 'and enter the code'),
        h('div', { class: 'code' }, state.code),
        qr,
        h('div', { class: 'hint' }, 'Or scan the code. Same Wi-Fi works best.'),
        privacyNote('Photos are never saved. They go straight to this screen and are kept in its memory for one round only.')
      ),
      h('div', { class: 'lobby-side' },
        h('h2', {}, state.players.length ? `${plural(state.players.length, 'player')} in` : 'Waiting for players…'),
        h('div', { class: 'lobby-players' }, state.players.map((p) =>
          h('div', { class: `chip${p.connected ? '' : ' off'}`, 'data-id': p.id }, p.name,
            h('button', { class: 'x', title: 'Remove', onclick: () => host('kick', { playerId: p.id }) }, '×')))),
        h('div', { class: 'setting' }, 'Photo timer',
          h('button', { onclick: () => setTimer(-15) }, '−'),
          h('span', { class: 'val' }, fmtTime(state.timerSec * 1000)),
          h('button', { onclick: () => setTimer(15) }, '+')),
        h('ul', { class: 'rules' },
          h('li', {}, 'Each round one player is the storyteller: they pick a photo and write a caption.'),
          h('li', {}, 'Everyone else finds a photo on their phone that fits the caption.'),
          h('li', {}, 'All photos appear here. Vote for the one you think is the storyteller’s.'),
          h('li', {}, 'Find the original: +3. Each vote on your photo: +1. Storyteller: +3 and +1 per finder, but 0 if everyone or nobody finds it.')),
        h('div', { class: 'actions', style: 'justify-content:flex-start' },
          canStart ? button('Start game', () => host('start'), true)
            : h('button', { class: 'primary', disabled: true }, 'Need 2+ players'))
      )
    );
  },

  telling() {
    const name = nameOf(state.storytellerId);
    return h('div', { class: 'center' },
      h('div', { class: 'kicker' }, `Round ${state.round}`),
      h('h1', { class: 'huge' }, `${name} is the storyteller`),
      h('div', { class: 'muted', style: 'font-size:1.5rem' }, h('span', { class: 'dots' }, `${name} is picking a photo and writing a caption`)),
      h('div', { class: 'actions' }, button('Skip to next player', () => host('skip'))));
  },

  matching() {
    return h('div', { class: 'center' },
      h('div', { class: 'kicker' }, `${nameOf(state.storytellerId)}’s caption`),
      h('div', { class: 'caption-big' }, state.caption),
      h('div', { class: 'timer-big', 'data-timer': true }),
      h('div', { style: 'font-size:1.5rem' }, 'Everyone else: find a photo on your phone that fits!'),
      h('div', { class: 'muted', id: 'submittedCount' }),
      h('div', { class: 'actions' }, button('Stop timer now', () => host('end-timer'))));
  },

  voting() {
    return [
      h('div', { class: 'round-top' }, h('div', { class: 'caption-big' }, state.caption)),
      photoGrid(state.photos),
      h('div', { class: 'actions', style: 'align-items:center' },
        h('div', { style: 'font-size:1.3rem' }, `Which one is ${nameOf(state.storytellerId)}’s? Vote on your phone.`),
        h('span', { class: 'muted', id: 'votedCount' }),
        button('Reveal now', () => host('reveal'), true)),
    ];
  },

  reveal() {
    const res = state.results;
    const st = nameOf(state.storytellerId);
    let summary;
    if (res.guessers === 0) summary = 'Nobody voted this round.';
    else if (res.correct === 0) summary = `Nobody found ${st}’s photo, so ${st} gets 0`;
    else if (res.correct === res.guessers) summary = `Everyone found it. Too easy! ${st} gets 0`;
    else summary = `${res.correct} of ${res.guessers} found it, so ${st} gets +${3 + res.correct}`;

    return [
      h('div', { class: 'round-top' }, h('div', { class: 'caption-big' }, state.caption)),
      photoGrid(state.photos, (tile, ph) => {
        tile.classList.toggle('original', ph.original);
        tile.append(h('div', { class: 'meta' },
          h('span', { class: 'owner' }, ph.original ? `★ ${nameOf(ph.ownerId)}’s original` : nameOf(ph.ownerId)),
          ph.voters.map((v) => h('span', { class: 'voter' }, nameOf(v)))));
      }),
      h('div', { class: 'actions', style: 'align-items:center' },
        h('div', { class: 'summary' }, summary),
        button('Next round', () => host('start'), true),
        button('End game', () => host('finish'))),
    ];
  },

  final() {
    const list = [...state.players].sort((a, b) => b.score - a.score);
    let rank = 0, last = null;
    return h('div', { class: 'center' },
      h('div', { class: 'kicker' }, 'Final scores'),
      h('h1', { class: 'huge' }, list.length ? `${list[0].name} wins!` : 'Game over'),
      h('div', { class: 'podium' }, list.map((p, i) => {
        if (p.score !== last) { rank = i + 1; last = p.score; }
        return h('div', { class: 'row' }, h('span', { class: 'rank' }, `#${rank}`), h('span', { class: 'name' }, p.name), h('span', { class: 'pts' }, `${p.score} pts`));
      })),
      h('div', { class: 'actions' }, button('New game (same players)', () => host('new-game'), true)),
      privacyNote('All photos from this game have been deleted.'));
  },
};

function toggleFullscreen() {
  if (document.fullscreenElement) document.exitFullscreen();
  else document.documentElement.requestFullscreen?.();
}
$('#fsBtn').onclick = toggleFullscreen;
document.addEventListener('keydown', (e) => {
  if (e.target.closest('input, textarea')) return;
  if ((e.key === 'Enter' || e.key === ' ') && primaryAction) { e.preventDefault(); primaryAction(); }
  if (e.key === 'f' || e.key === 'F') toggleFullscreen();
});
// The game lives in this tab: warn before it is closed or reloaded mid-game.
window.addEventListener('beforeunload', (e) => {
  if (r.players.length) e.preventDefault();
});

// Keep the same code across reloads, so phones can find this screen again.
r = newRoom(store.get('sb-host-code') || newCode());
store.set('sb-host-code', r.code);
broadcast();
startPeer();
