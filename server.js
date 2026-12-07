'use strict';
// Retro Group Chat server. Run: npm install && node server.js
const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { WebSocketServer } = require('ws');
const chess = require('./chess');

const PORT = process.env.PORT || 3000;
const DATA_FILE = path.join(process.env.DATA_DIR || __dirname, 'data.json');
const DEBUG_GAMES = !!process.env.DEBUG_GAMES;
const MAX_MSGS = 300;
const MAX_MEDIA = 3 * 1024 * 1024; // chars of data URL

/* ------------------------------------------------------------------ DATA */
let db = { users: {}, tokens: {}, messages: [], strokes: [], nextId: 1 };
try { db = Object.assign(db, JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'))); } catch (e) { /* fresh start */ }
let saveTimer = null;
let remoteTimer = null;
let remoteBusy = false;
let remoteAgain = false;

/* Optional permanent storage in a free Upstash Redis database (survives Render sleeping/restarts).
   Set env vars UPSTASH_REDIS_REST_URL and UPSTASH_REDIS_REST_TOKEN to turn it on. */
const zlib = require('zlib');
const REMOTE_URL = process.env.UPSTASH_REDIS_REST_URL;
const REMOTE_TOKEN = process.env.UPSTASH_REDIS_REST_TOKEN;
const REMOTE_KEY = 'idiots-chat-db';
const MEDIA_KINDS = ['image', 'video', 'audio', 'voice', 'file'];
const remoteOn = () => !!(REMOTE_URL && REMOTE_TOKEN);
// Photos/voice/files are too heavy to store permanently, so only their placeholder is kept.
const persistable = () => JSON.stringify(Object.assign({}, db, {
  messages: db.messages.map((m) => (MEDIA_KINDS.includes(m.kind) ? Object.assign({}, m, { data: '', gone: true }) : m))
}));
async function remoteCmd(cmd) {
  const r = await fetch(REMOTE_URL, { method: 'POST', headers: { Authorization: 'Bearer ' + REMOTE_TOKEN, 'Content-Type': 'application/json' }, body: JSON.stringify(cmd) });
  const j = await r.json();
  if (j.error) throw new Error(j.error);
  return j.result;
}
async function pushRemote() {
  if (!remoteOn()) return;
  if (remoteBusy) { remoteAgain = true; return; }
  remoteBusy = true;
  try { await remoteCmd(['SET', REMOTE_KEY, zlib.gzipSync(persistable()).toString('base64')]); }
  catch (e) { console.error('remote save failed:', e.message); }
  remoteBusy = false;
  if (remoteAgain) { remoteAgain = false; pushRemote(); }
}
async function loadRemote() {
  if (!remoteOn()) return;
  // Never start empty if the store is just unreachable: that would overwrite the real data later.
  for (let i = 1; i <= 6; i++) {
    try {
      const v = await remoteCmd(['GET', REMOTE_KEY]);
      if (v) { db = Object.assign({ users: {}, tokens: {}, messages: [], strokes: [], nextId: 1 }, JSON.parse(zlib.gunzipSync(Buffer.from(v, 'base64')).toString())); console.log('Loaded saved chat from remote store'); }
      else console.log('Remote store is empty (first run)');
      return;
    } catch (e) { console.error(`remote load failed (try ${i}/6):`, e.message); await new Promise((r) => setTimeout(r, 2000)); }
  }
  console.error('Could not reach the remote store, exiting so the host restarts me.');
  process.exit(1);
}
function save() {
  if (remoteOn() && !remoteTimer) remoteTimer = setTimeout(() => { remoteTimer = null; pushRemote(); }, 3000);
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    fs.writeFile(DATA_FILE + '.tmp', JSON.stringify(db), (err) => { if (!err) fs.rename(DATA_FILE + '.tmp', DATA_FILE, () => {}); });
  }, 1500);
}
process.on('SIGTERM', async () => { await pushRemote(); process.exit(0); });

const clients = new Set();
const strokeIdx = new Map();
const send = (ws, o) => { if (ws.readyState === 1) ws.send(JSON.stringify(o)); };
const broadcast = (o, except) => {
  const s = JSON.stringify(o);
  for (const c of clients) if (c.user && c !== except && c.readyState === 1) c.send(s);
};
const toUser = (name, o) => { for (const c of clients) if (c.user === name) send(c, o); };
const onlineNames = () => [...new Set([...clients].filter((c) => c.user).map((c) => c.user))];
const memberCount = () => Object.keys(db.users).length;
const publicUsers = () => {
  const o = {};
  for (const n in db.users) { const u = db.users[n]; o[n] = { h: u.h, s: u.s, l: u.l, avatar: u.avatar || '' }; }
  return o;
};
const clamp = (v, a, b) => Math.max(a, Math.min(b, Number(v) || 0));
const str = (v, n) => String(v == null ? '' : v).slice(0, n);

function pushMsg(m) {
  m.id = db.nextId++; m.ts = Date.now();
  db.messages.push(m);
  if (db.messages.length > MAX_MSGS) db.messages.shift();
  save();
  broadcast({ t: 'msg', msg: m });
  return m;
}
const sys = (text) => pushMsg({ kind: 'sys', text });
const findMsg = (id) => db.messages.find((m) => m.id === id);
function replaceMsg(old, newMsg, fx) {
  const i = db.messages.indexOf(old);
  if (i < 0) return;
  const m = Object.assign({ id: old.id, ts: old.ts }, newMsg);
  db.messages[i] = m;
  save();
  broadcast({ t: 'replace', id: old.id, msg: m, fx: fx || '' });
}
const snip = (m) => {
  if (m.kind === 'text' || m.kind === 'spoiler') return m.kind === 'spoiler' ? '(spoiler)' : str(m.text, 60);
  if (m.kind === 'sticker') return m.text;
  if (m.kind === 'poll') return '📊 ' + str(m.q, 50);
  return { image: '📷 Photo', video: '🎞️ Video', audio: '🎵 Audio', voice: '🎤 Voice note', file: '📄 File', canvas: '🖼️ Canvas' }[m.kind] || '';
};

/* ------------------------------------------------------------------ AUTH */
const hashPw = (pw, salt) => crypto.scryptSync(pw, salt, 32).toString('hex');
const authErr = (ws, text, resume) => send(ws, { t: 'authErr', text, resume: !!resume });

function loginAs(ws, name, token) {
  if (!token) { token = crypto.randomBytes(18).toString('hex'); db.tokens[token] = name; save(); }
  ws.user = name;
  send(ws, { t: 'init', me: name, token, users: publicUsers(), online: onlineNames(), messages: db.messages, strokes: db.strokes, game: gameView() });
  broadcast({ t: 'presence', online: onlineNames() });
}

function handleAuth(ws, m) {
  if (m.t === 'resume') {
    const u = db.tokens[m.token];
    if (!u || !db.users[u]) return authErr(ws, 'Session expired, log in again.', true);
    return loginAs(ws, u, m.token);
  }
  const name = str(m.user, 40).trim();
  const pass = str(m.pass, 60);
  if (!/^[\w \-]{2,20}$/.test(name)) return authErr(ws, 'Username: 2-20 letters, numbers, spaces.');
  if (pass.length < 3) return authErr(ws, 'Password needs at least 3 characters.');
  const existing = Object.keys(db.users).find((n) => n.toLowerCase() === name.toLowerCase());
  if (m.t === 'signup') {
    if (existing) return authErr(ws, 'Username already taken. Try Log In.');
    const salt = crypto.randomBytes(8).toString('hex');
    db.users[name] = { salt, hash: hashPw(pass, salt), h: Math.floor(Math.random() * 360), s: 78, l: 54, avatar: '', created: Date.now() };
    save();
    loginAs(ws, name);
    broadcast({ t: 'users', users: publicUsers() });
    sys(`🎈 ${name} joined the idiots`);
  } else {
    if (!existing) return authErr(ws, 'Account not found. Switch to Sign Up.');
    const u = db.users[existing];
    if (hashPw(pass, u.salt) !== u.hash) return authErr(ws, 'Wrong password.');
    loginAs(ws, existing);
  }
}

/* ------------------------------------------------------------------ VOTES */
const voteNeed = (c) => c.vk === 'clear' ? Math.max(1, Math.ceil(0.7 * onlineNames().length)) : Math.max(1, Math.min(3, onlineNames().length));
const bombNeed = () => Math.min(5, memberCount());

function tally(c) {
  if (c.done) return;
  c.need = voteNeed(c);
  if (c.voters.length >= c.need) {
    c.done = true;
    if (c.vk === 'clear') {
      db.messages = []; db.strokes = []; strokeIdx.clear(); save();
      broadcast({ t: 'cleared' });
      sys('🧹 Chat wiped clean by vote');
    } else {
      const type = pickGame();
      c.text = `🎮 Starting ${GAME_NAMES[type]}!`;
      broadcast({ t: 'upd', id: c.id, patch: { voters: c.voters, need: c.need, done: true, text: c.text } });
      startGame(type);
    }
    return;
  }
  save();
  broadcast({ t: 'upd', id: c.id, patch: { voters: c.voters, need: c.need } });
}
const activeVote = (vk) => db.messages.find((x) => x.kind === 'votecard' && x.vk === vk && !x.done);
function retallyAll() { db.messages.filter((x) => x.kind === 'votecard' && !x.done).forEach(tally); }

/* ------------------------------------------------------------------ MESSAGES */
const FX = ['shake', 'confetti', 'flip', 'flash', 'spin', 'rain', 'poke'];
const FX_TEXT = { shake: '📳 nudged everyone', confetti: '🎉 blasted confetti', flip: '🙃 flipped everyone upside down', flash: '⚡ threw a flashbang', spin: '🌀 spun the room', rain: '🌧️ made it rain emojis' };

function onMessage(ws, m) {
  const me = ws.user;
  switch (m.t) {
    case 'send': {
      const k = m.kind, msg = { kind: k, user: me };
      if (k === 'text') { msg.text = str(m.text, 500).trim(); if (!msg.text) return; }
      else if (k === 'sticker') msg.text = str(m.text, 8);
      else if (k === 'spoiler') msg.text = str(m.text, 300) || 'Hidden spoiler!';
      else if (k === 'poll') { msg.q = str(m.q, 120) || 'Vote spam battle:'; msg.options = [str(m.options && m.options[0], 60) || 'Option A', str(m.options && m.options[1], 60) || 'Option B']; msg.counts = [0, 0]; }
      else if (k === 'canvas') msg.strokes = [];
      else if (['image', 'video', 'audio', 'voice', 'file'].includes(k)) {
        const d = String(m.data || '');
        if (!d.startsWith('data:')) return;
        if (d.length > MAX_MEDIA) return send(ws, { t: 'toast', text: 'That file is too big.' });
        msg.data = d; msg.name = str(m.name, 80); msg.size = Number(m.size) || 0; msg.secs = Number(m.secs) || 0;
      } else return;
      if (m.replyTo) { const r = findMsg(+m.replyTo); if (r && r.kind !== 'sys') msg.replyTo = { id: r.id, user: r.user || '', text: snip(r) }; }
      pushMsg(msg);
      break;
    }
    case 'del': {
      const x = findMsg(+m.id);
      if (!x || x.kind === 'sys' || x.kind === 'votecard' || x.user !== me) return;
      replaceMsg(x, { kind: 'sys', text: `🗑️ ${me} deleted a message` });
      break;
    }
    case 'bomb': {
      const x = findMsg(+m.id);
      if (!x || x.kind === 'sys' || x.kind === 'votecard') return;
      x.bombs = x.bombs || [];
      const i = x.bombs.indexOf(me);
      if (i >= 0) x.bombs.splice(i, 1); else x.bombs.push(me);
      if (x.bombs.length >= bombNeed()) replaceMsg(x, { kind: 'sys', text: `💥 ${x.user}'s message was votebombed` }, 'bomb');
      else { save(); broadcast({ t: 'upd', id: x.id, patch: { bombs: x.bombs } }); }
      break;
    }
    case 'pvote': {
      const x = findMsg(+m.id);
      if (!x || x.kind !== 'poll') return;
      const i = m.idx === 1 ? 1 : 0;
      x.counts[i] = Math.min(99999, x.counts[i] + 1);
      broadcast({ t: 'upd', id: x.id, patch: { counts: x.counts } });
      save();
      break;
    }
    case 'cstroke': {
      const x = findMsg(+m.id);
      const s = m.s;
      if (!x || x.kind !== 'canvas' || !s || !Array.isArray(s.p)) return;
      const stroke = { c: str(s.c, 32), w: clamp(s.w, 1, 40), p: s.p.slice(0, 800).map((q) => [clamp(q[0], 0, 1), clamp(q[1], 0, 1)]) };
      if (x.strokes.length < 500) x.strokes.push(stroke);
      broadcast({ t: 'cstroke', id: x.id, s: stroke }, ws);
      save();
      break;
    }
    case 'stroke': {
      const sid = str(m.sid, 30);
      if (!sid || !Array.isArray(m.p)) return;
      let s = strokeIdx.get(sid);
      const pts = m.p.slice(0, 200).map((q) => [clamp(q[0], 0, 1), Math.max(0, Math.min(20000, Number(q[1]) || 0))]);
      if (!s) {
        const c = /^hsl\(\d{1,3}, ?\d{1,3}%, ?\d{1,3}%\)$/.test(m.c) ? m.c : 'hsl(0, 85%, 50%)';
        s = { sid, u: me, c, w: clamp(m.w, 1, 40), p: [] };
        db.strokes.push(s); strokeIdx.set(sid, s);
        if (db.strokes.length > 4000) db.strokes.shift();
      }
      if (s.u !== me) return;
      s.p.push(...pts);
      broadcast({ t: 'strokeChunk', sid, c: s.c, w: s.w, p: pts, u: me }, ws);
      if (m.end) strokeIdx.delete(sid);
      save();
      break;
    }
    case 'color': {
      const u = db.users[me];
      u.h = clamp(m.h, 0, 360); u.s = clamp(m.s, 0, 100); u.l = clamp(m.l, 35, 75);
      save();
      broadcast({ t: 'users', users: publicUsers() });
      break;
    }
    case 'pfp': {
      const d = String(m.data || '');
      if (!d.startsWith('data:image/') || d.length > 90000) return;
      db.users[me].avatar = d; save();
      broadcast({ t: 'users', users: publicUsers() });
      break;
    }
    case 'fx': {
      if (!FX.includes(m.kind)) return;
      const now = Date.now();
      if (now - (ws.lastFx || 0) < 6000) return send(ws, { t: 'toast', text: 'Easy! Effects have a 6 second cooldown.' });
      ws.lastFx = now;
      let target = '';
      if (m.kind === 'poke') {
        target = str(m.target, 30);
        if (!db.users[target]) return;
        sys(`👉 ${me} poked ${target}`);
      } else sys(`${me} ${FX_TEXT[m.kind]}`);
      broadcast({ t: 'fx', kind: m.kind, user: me, target });
      break;
    }
    case 'roll': sys(`🎲 ${me} rolled a ${1 + Math.floor(Math.random() * 6)}!`); break;
    case 'coin': sys(`🪙 ${me} flipped a coin: ${Math.random() < 0.5 ? 'Heads' : 'Tails'}!`); break;
    case 'voteclear':
    case 'votegame': {
      const vk = m.t === 'voteclear' ? 'clear' : 'game';
      if (vk === 'game' && game) return send(ws, { t: 'toast', text: 'A game is already running!' });
      let c = activeVote(vk);
      if (!c) {
        c = pushMsg({ kind: 'votecard', vk, voters: [], done: false, need: 1, text: vk === 'clear' ? '🧹 Voteclear: wipe all drawings & mess?' : '🎮 Vote minigame: start a random game?' });
      }
      if (!c.voters.includes(me)) c.voters.push(me);
      tally(c);
      break;
    }
    case 'vote': {
      const c = findMsg(+m.id);
      if (!c || c.kind !== 'votecard' || c.done) return;
      const i = c.voters.indexOf(me);
      if (i >= 0) c.voters.splice(i, 1); else c.voters.push(me);
      tally(c);
      break;
    }
    case 'g': gameInput(me, m); break;
    case 'dbgStart': if (DEBUG_GAMES && !game) startGame(m.game); break;
    default: break;
  }
}

/* ------------------------------------------------------------------ GAMES */
const GAME_NAMES = { chess: 'Chess', tetris: 'Tetris', megaworm: 'Megaworm', shooter: 'Shooter', hotpotato: 'Hot Potato' };
let game = null;
let gameTimer = null;
let tickN = 0;
const W = 560;
const rand = (n) => Math.floor(Math.random() * n);
const pick = (arr) => arr[rand(arr.length)];
const shuffle = (a) => { const r = a.slice(); for (let i = r.length - 1; i > 0; i--) { const j = rand(i + 1); [r[i], r[j]] = [r[j], r[i]]; } return r; };

function pickGame() {
  const n = onlineNames().length;
  return n < 2 ? 'tetris' : pick(Object.keys(GAME_NAMES));
}

function startGame(type) {
  if (game || !GAME_NAMES[type]) return;
  const online = onlineNames();
  let players = shuffle(online);
  if (type === 'chess') players = players.slice(0, 2);
  game = { type, players, over: null, dirty: true, started: Date.now(), gone: {} };
  const init = { chess: initChess, tetris: initTetris, megaworm: initWorm, shooter: initShooter, hotpotato: initPotato }[type];
  init(game);
  sys(`🎮 ${GAME_NAMES[type]} started with ${players.length} player${players.length === 1 ? '' : 's'}!`);
  broadcast({ t: 'game', g: gameView() });
  gameTimer = setInterval(gameTick, 50);
}

function endGame(text) {
  if (!game || game.over) return;
  game.over = { text };
  sys(`🏁 ${text}`);
  broadcast({ t: 'game', g: gameView() });
  const g = game;
  setTimeout(() => {
    if (game === g) { game = null; clearInterval(gameTimer); gameTimer = null; broadcast({ t: 'game', g: null }); }
  }, 9000);
}

function gameView() {
  if (!game) return null;
  const g = game;
  const base = { type: g.type, players: g.players, over: g.over };
  switch (g.type) {
    case 'chess': {
      const moves = g.moves;
      return Object.assign(base, { seats: g.seats, board: g.st.b, turn: g.st.turn, legal: g.over ? [] : moves.map((m) => `${m.f}-${m.t}`), last: g.last, check: chess.inCheck(g.st) });
    }
    case 'tetris':
      return Object.assign(base, { board: g.board, piece: g.piece ? { k: g.piece.k, cells: tetCells(g.piece) } : null, turn: g.players[g.turnIdx], score: g.score, lines: g.lines, next: g.nextK, ghost: null });
    case 'megaworm':
      return Object.assign(base, { W, worm: g.worm, cd: Math.max(0, Math.ceil(g.cd)), left: Math.max(0, Math.ceil(g.limit - g.t)), ents: g.ents.map((e) => ({ n: e.n, x: Math.round(e.x), y: Math.round(e.y), r: e.r, alive: e.alive, fx: +e.fx.toFixed(2), fy: +e.fy.toFixed(2) })), trail: g.trail.map((p) => [Math.round(p[0]), Math.round(p[1])]) });
    case 'shooter':
      return Object.assign(base, { W, cd: Math.max(0, Math.ceil(g.cd)), left: Math.max(0, Math.ceil(g.limit - g.t)), ents: g.ents.map((e) => ({ n: e.n, x: Math.round(e.x), y: Math.round(e.y), r: 16, alive: e.alive, hp: e.hp, fx: +e.fx.toFixed(2), fy: +e.fy.toFixed(2) })), bullets: g.bullets.map((b) => [Math.round(b.x), Math.round(b.y)]) });
    case 'hotpotato':
      return Object.assign(base, { alive: g.alive, holder: g.holder, left: Math.max(0, +((g.deadline - Date.now()) / 1000).toFixed(1)), log: g.log.slice(-5) });
    default: return base;
  }
}

function gameTick() {
  if (!game) return;
  const g = game;
  tickN++;
  const dt = 0.05;
  if (!g.over) {
    if (tickN % 20 === 0) checkPresence(g);
    ({ chess: () => {}, tetris: tickTetris, megaworm: tickWorm, shooter: tickShooter, hotpotato: tickPotato }[g.type])(g, dt);
  }
  const live = g.type === 'megaworm' || g.type === 'shooter';
  if (!g.over && (live || g.dirty || (g.type === 'hotpotato' && tickN % 5 === 0))) {
    g.dirty = false;
    broadcast({ t: 'game', g: gameView() });
  }
}

function checkPresence(g) {
  const on = onlineNames();
  for (const p of g.players) {
    if (on.includes(p)) { delete g.gone[p]; continue; }
    g.gone[p] = (g.gone[p] || 0) + 1;
    if (g.type === 'chess' && g.gone[p] >= 30) {
      const other = g.players.find((x) => x !== p);
      return endGame(`${p} left the board. ${other} wins!`);
    }
    if (g.type === 'megaworm' || g.type === 'shooter') { const e = g.ents.find((x) => x.n === p); if (e) e.alive = false; }
    if (g.type === 'hotpotato' && g.alive.includes(p)) eliminatePotato(g, p, 'left the game');
  }
}

function gameInput(user, m) {
  if (!game || game.over) return;
  const g = game;
  if (g.type === 'chess') {
    if (m.a === 'resign') {
      if (!g.seats.w || ![g.seats.w, g.seats.b].includes(user)) return;
      return endGame(`${user} resigned. ${user === g.seats.w ? g.seats.b : g.seats.w} wins!`);
    }
    if (m.a !== 'move') return;
    const seat = g.st.turn === 'w' ? g.seats.w : g.seats.b;
    if (user !== seat) return;
    const promo = ['q', 'r', 'b', 'n'].includes(m.promo) ? m.promo : 'q';
    const mv = g.moves.find((x) => x.f === +m.from && x.t === +m.to && (!x.promo || x.promo === promo));
    if (!mv) return;
    g.st = chess.apply(g.st, mv);
    g.last = [mv.f, mv.t];
    g.moves = chess.legal(g.st);
    const stt = chess.status(g.st, g.moves);
    g.dirty = true;
    broadcast({ t: 'game', g: gameView() });
    if (stt === 'checkmate') endGame(`Checkmate! ${user} wins!`);
    else if (stt === 'stalemate') endGame('Stalemate. It is a draw.');
    else if (stt === 'draw') endGame('Draw by the 50-move rule.');
  } else if (g.type === 'tetris') {
    if (user !== g.players[g.turnIdx] || !g.piece) return;
    tetAction(g, m.a);
  } else if (g.type === 'megaworm' || g.type === 'shooter') {
    const e = g.ents.find((x) => x.n === user);
    if (!e || !e.alive) return;
    if (m.a === 'dir') {
      let x = clamp(m.x, -1, 1), y = clamp(m.y, -1, 1);
      const len = Math.hypot(x, y);
      if (len > 1) { x /= len; y /= len; }
      e.dx = x; e.dy = y;
      if (len > 0.15) { e.fx = x / Math.max(len, 0.001); e.fy = y / Math.max(len, 0.001); }
    } else if (m.a === 'shoot' && g.type === 'shooter') shoot(g, e);
  } else if (g.type === 'hotpotato') {
    if (m.a === 'pass' && user === g.holder) passPotato(g);
  }
}

/* ---- chess ---- */
function initChess(g) {
  g.seats = { w: g.players[0], b: g.players[1] };
  g.st = chess.init(); g.moves = chess.legal(g.st); g.last = null;
}

/* ---- tetris ---- */
const TET = { I: ['....', 'XXXX', '....', '....'], O: ['XX', 'XX'], T: ['.X.', 'XXX', '...'], S: ['.XX', 'XX.', '...'], Z: ['XX.', '.XX', '...'], J: ['X..', 'XXX', '...'], L: ['..X', 'XXX', '...'] };
const TET_KEYS = Object.keys(TET);
const tetMat = (k) => TET[k].map((row) => [...row].map((ch) => (ch === 'X' ? 1 : 0)));
const rotCW = (m) => { const n = m.length; const r = Array.from({ length: n }, () => Array(n).fill(0)); for (let i = 0; i < n; i++) for (let j = 0; j < n; j++) r[j][n - 1 - i] = m[i][j]; return r; };
function tetCells(p) { const out = []; p.m.forEach((row, r) => row.forEach((v, c) => { if (v) out.push([p.y + r, p.x + c]); })); return out; }
function tetFits(g, p) { return tetCells(p).every(([r, c]) => c >= 0 && c < 10 && r < 20 && (r < 0 || !g.board[r][c])); }
function initTetris(g) {
  g.board = Array.from({ length: 20 }, () => Array(10).fill(0));
  g.score = 0; g.lines = 0; g.turnIdx = 0; g.acc = 0;
  g.nextK = pick(TET_KEYS);
  spawnTetris(g, false);
}
function spawnTetris(g, notify) {
  const k = g.nextK; g.nextK = pick(TET_KEYS);
  const m = tetMat(k);
  g.piece = { k, m, x: m.length === 2 ? 4 : 3, y: 0 };
  if (!tetFits(g, g.piece)) { g.piece = null; return endGame(`Tetris over! Score ${g.score}, ${g.lines} lines.`); }
  if (notify) { const who = g.players[g.turnIdx]; toUser(who, { t: 'toast', text: '🧱 Your turn! Place the block!', sound: 'turn' }); }
  else toUser(g.players[g.turnIdx], { t: 'toast', text: '🧱 You start! Place the block!', sound: 'turn' });
}
function tetLock(g) {
  const idx = TET_KEYS.indexOf(g.piece.k) + 1;
  tetCells(g.piece).forEach(([r, c]) => { if (r >= 0) g.board[r][c] = idx; });
  let cleared = 0;
  for (let r = 19; r >= 0; r--) if (g.board[r].every((v) => v)) { g.board.splice(r, 1); g.board.unshift(Array(10).fill(0)); cleared++; r++; }
  g.lines += cleared; g.score += [10, 100, 300, 500, 800][cleared];
  // next online player takes the turn
  const on = onlineNames();
  for (let i = 1; i <= g.players.length; i++) {
    const j = (g.turnIdx + i) % g.players.length;
    if (on.includes(g.players[j])) { g.turnIdx = j; break; }
  }
  g.acc = 0; g.dirty = true;
  spawnTetris(g, true);
}
function tetAction(g, a) {
  const p = g.piece;
  const tryP = (np) => { if (tetFits(g, np)) { g.piece = np; g.dirty = true; return true; } return false; };
  if (a === 'left') tryP({ ...p, x: p.x - 1 });
  else if (a === 'right') tryP({ ...p, x: p.x + 1 });
  else if (a === 'down') { if (!tryP({ ...p, y: p.y + 1 })) tetLock(g); }
  else if (a === 'rot') { const m = rotCW(p.m); for (const dx of [0, -1, 1, -2, 2]) if (tryP({ ...p, m, x: p.x + dx })) break; }
  else if (a === 'drop') { let q = p; while (tetFits(g, { ...q, y: q.y + 1 })) q = { ...q, y: q.y + 1 }; g.piece = q; tetLock(g); }
}
function tickTetris(g, dt) {
  if (!g.piece) return;
  g.acc += dt;
  const iv = Math.max(0.15, 0.7 - 0.04 * g.lines);
  if (g.acc >= iv) { g.acc = 0; tetAction(g, 'down'); }
}

/* ---- arena helpers ---- */
const spawnRing = (n, i) => { const a = (i / n) * Math.PI * 2 + Math.random() * 0.3; return [W / 2 + Math.cos(a) * 220, W / 2 + Math.sin(a) * 220]; };

/* ---- megaworm ---- */
function initWorm(g) {
  g.worm = pick(g.players);
  g.cd = 3; g.t = 0; g.limit = 45; g.trail = []; g.trailTick = 0;
  const others = g.players.filter((p) => p !== g.worm);
  g.ents = g.players.map((n) => {
    const isW = n === g.worm;
    const [x, y] = isW ? [W / 2, W / 2] : spawnRing(others.length, others.indexOf(n));
    return { n, x, y, vx: 0, vy: 0, dx: 0, dy: 0, fx: 0, fy: 1, r: isW ? 46 : 16, alive: true };
  });
}
function tickWorm(g, dt) {
  if (g.cd > 0) { g.cd -= dt; return; }
  g.t += dt;
  const worm = g.ents.find((e) => e.n === g.worm);
  if (!worm.alive) return endGame('The Megaworm fled! Survivors win!');
  for (const e of g.ents) {
    if (!e.alive) continue;
    if (e.n === g.worm) {
      const sp = 270;
      e.vx += (e.dx * sp - e.vx) * Math.min(1, 3.5 * dt);
      e.vy += (e.dy * sp - e.vy) * Math.min(1, 3.5 * dt);
      e.x += e.vx * dt; e.y += e.vy * dt;
    } else { e.x += e.dx * 200 * dt; e.y += e.dy * 200 * dt; }
    e.x = Math.max(e.r, Math.min(W - e.r, e.x)); e.y = Math.max(e.r, Math.min(W - e.r, e.y));
  }
  if (++g.trailTick % 2 === 0) { g.trail.unshift([worm.x, worm.y]); if (g.trail.length > 24) g.trail.pop(); }
  for (const e of g.ents) {
    if (e.n === g.worm || !e.alive) continue;
    if (Math.hypot(e.x - worm.x, e.y - worm.y) < worm.r + e.r * 0.3) {
      e.alive = false;
      sys(`🪱 ${g.worm} ate ${e.n}!`);
      toUser(e.n, { t: 'toast', text: '🪱 You got eaten!', sound: 'boom' });
    }
  }
  const alive = g.ents.filter((e) => e.alive && e.n !== g.worm);
  if (!alive.length) endGame(`${g.worm} the Megaworm ate everyone!`);
  else if (g.t >= g.limit) endGame(`Survivors win: ${alive.map((e) => e.n).join(', ')}!`);
}

/* ---- shooter ---- */
function initShooter(g) {
  g.cd = 3; g.t = 0; g.limit = 90; g.bullets = [];
  g.ents = g.players.map((n, i) => {
    const [x, y] = spawnRing(g.players.length, i);
    return { n, x, y, dx: 0, dy: 0, fx: W / 2 - x, fy: W / 2 - y, hp: 3, alive: true, last: 0 };
  });
  g.ents.forEach((e) => { const l = Math.hypot(e.fx, e.fy) || 1; e.fx /= l; e.fy /= l; });
}
function shoot(g, e) {
  if (g.cd > 0) return;
  const now = Date.now();
  if (now - e.last < 350) return;
  e.last = now;
  g.bullets.push({ x: e.x + e.fx * 20, y: e.y + e.fy * 20, vx: e.fx * 520, vy: e.fy * 520, o: e.n, life: 1.3 });
}
function tickShooter(g, dt) {
  if (g.cd > 0) { g.cd -= dt; return; }
  g.t += dt;
  for (const e of g.ents) {
    if (!e.alive) continue;
    e.x = Math.max(16, Math.min(W - 16, e.x + e.dx * 200 * dt));
    e.y = Math.max(16, Math.min(W - 16, e.y + e.dy * 200 * dt));
  }
  g.bullets = g.bullets.filter((b) => {
    b.x += b.vx * dt; b.y += b.vy * dt; b.life -= dt;
    if (b.life <= 0 || b.x < 0 || b.y < 0 || b.x > W || b.y > W) return false;
    for (const e of g.ents) {
      if (!e.alive || e.n === b.o) continue;
      if (Math.hypot(e.x - b.x, e.y - b.y) < 21) {
        e.hp--;
        if (e.hp <= 0) { e.alive = false; sys(`🔫 ${b.o} shot ${e.n} down!`); toUser(e.n, { t: 'toast', text: '💀 You were shot!', sound: 'boom' }); }
        return false;
      }
    }
    return true;
  });
  const alive = g.ents.filter((e) => e.alive);
  if (alive.length <= 1) endGame(alive.length ? `${alive[0].n} wins the shootout!` : 'Nobody survived!');
  else if (g.t >= g.limit) {
    const best = Math.max(...alive.map((e) => e.hp));
    const top = alive.filter((e) => e.hp === best);
    endGame(top.length === 1 ? `Time! ${top[0].n} wins with ${best} HP!` : `Time! Draw between ${top.map((e) => e.n).join(', ')}.`);
  }
}

/* ---- hot potato ---- */
function initPotato(g) {
  g.alive = g.players.slice(); g.log = ['🥔 Type "pass" to throw the potato!']; g.round = 1;
  g.holder = pick(g.alive); g.deadline = Date.now() + 10000;
  notifyHolder(g);
}
function notifyHolder(g) { toUser(g.holder, { t: 'toast', text: '🥔 You have the potato! Type "pass"!', sound: 'turn' }); }
function passPotato(g) {
  const others = g.alive.filter((p) => p !== g.holder);
  if (!others.length) return;
  const from = g.holder;
  g.holder = pick(others); g.deadline = Date.now() + 10000;
  g.log.push(`${from} ➜ ${g.holder}`);
  g.dirty = true;
  notifyHolder(g);
}
function eliminatePotato(g, name, why) {
  g.alive = g.alive.filter((p) => p !== name);
  g.log.push(`💥 ${name} ${why}!`);
  sys(`💥 ${name} ${why} (hot potato)`);
  if (g.alive.length <= 1) return endGame(g.alive.length ? `${g.alive[0]} wins Hot Potato!` : 'Everyone exploded!');
  if (g.holder === name) { g.holder = pick(g.alive); g.deadline = Date.now() + 10000; notifyHolder(g); }
  g.dirty = true;
}
function tickPotato(g) { if (Date.now() > g.deadline) eliminatePotato(g, g.holder, 'exploded'); }

/* ------------------------------------------------------------------ HTTP + WS */
const server = http.createServer((req, res) => {
  const url = req.url.split('?')[0];
  if (url === '/health') { res.writeHead(200); return res.end('ok'); }
  if (url === '/' || url === '/index.html') {
    return fs.readFile(path.join(__dirname, 'index.html'), (err, buf) => {
      if (err) { res.writeHead(500); return res.end('index.html missing'); }
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-cache' });
      res.end(buf);
    });
  }
  res.writeHead(404); res.end('Not found');
});

const wss = new WebSocketServer({ server, maxPayload: 6 * 1024 * 1024 });
wss.on('connection', (ws) => {
  ws.user = null; ws.budget = 0; ws.budgetT = Date.now();
  clients.add(ws);
  ws.on('message', (raw) => {
    const now = Date.now();
    if (now - ws.budgetT > 1000) { ws.budgetT = now; ws.budget = 0; }
    if (++ws.budget > 150) return;
    let m;
    try { m = JSON.parse(raw.toString()); } catch (e) { return; }
    if (!m || typeof m.t !== 'string') return;
    try {
      if (!ws.user) { if (['login', 'signup', 'resume'].includes(m.t)) handleAuth(ws, m); return; }
      onMessage(ws, m);
    } catch (e) { console.error('handler error', e); }
  });
  ws.on('close', () => {
    clients.delete(ws);
    if (ws.user) {
      broadcast({ t: 'presence', online: onlineNames() });
      retallyAll();
    }
  });
  ws.on('error', () => {});
});

loadRemote().then(() => server.listen(PORT, () => console.log(`Retro chat running on http://localhost:${PORT}${remoteOn() ? ' (permanent storage ON)' : ' (storage is local only)'}`)));
