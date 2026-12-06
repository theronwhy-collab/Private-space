'use strict';
// Compact legal-move chess engine: castling, en passant, promotion, check/mate/stalemate.
// Board: 64 entries, index = row*8+col, row 0 = rank 8. '' = empty, uppercase = white.
const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq -';
const KN = [[-2,-1],[-2,1],[-1,-2],[-1,2],[1,-2],[1,2],[2,-1],[2,1]];
const KG = [[-1,-1],[-1,0],[-1,1],[0,-1],[0,1],[1,-1],[1,0],[1,1]];
const BD = [[-1,-1],[-1,1],[1,-1],[1,1]];
const RD = [[-1,0],[1,0],[0,-1],[0,1]];
const isWhite = (p) => p === p.toUpperCase();

function fromFen(fen) {
  const [pos, turn, cas, ep] = fen.split(' ');
  const b = [];
  for (const ch of pos) {
    if (ch === '/') continue;
    if (/\d/.test(ch)) for (let i = 0; i < +ch; i++) b.push('');
    else b.push(ch);
  }
  return {
    b, turn,
    c: { K: cas.includes('K'), Q: cas.includes('Q'), k: cas.includes('k'), q: cas.includes('q') },
    ep: ep && ep !== '-' ? (8 - +ep[1]) * 8 + (ep.charCodeAt(0) - 97) : -1,
    hm: 0
  };
}
const init = () => fromFen(START);

function attacked(b, sq, by) {
  const r = sq >> 3, c = sq & 7, w = by === 'w';
  const pr = r + (w ? 1 : -1), P = w ? 'P' : 'p';
  if (pr >= 0 && pr < 8) {
    if (c > 0 && b[pr * 8 + c - 1] === P) return true;
    if (c < 7 && b[pr * 8 + c + 1] === P) return true;
  }
  const N = w ? 'N' : 'n', K = w ? 'K' : 'k';
  for (const [dr, dc] of KN) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === N) return true; }
  for (const [dr, dc] of KG) { const rr = r + dr, cc = c + dc; if (rr >= 0 && rr < 8 && cc >= 0 && cc < 8 && b[rr * 8 + cc] === K) return true; }
  const B = w ? 'B' : 'b', Q = w ? 'Q' : 'q', R = w ? 'R' : 'r';
  for (const [dr, dc] of BD) {
    let rr = r + dr, cc = c + dc;
    while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { const p = b[rr * 8 + cc]; if (p) { if (p === B || p === Q) return true; break; } rr += dr; cc += dc; }
  }
  for (const [dr, dc] of RD) {
    let rr = r + dr, cc = c + dc;
    while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) { const p = b[rr * 8 + cc]; if (p) { if (p === R || p === Q) return true; break; } rr += dr; cc += dc; }
  }
  return false;
}

function pseudo(st) {
  const { b, turn, c, ep } = st, w = turn === 'w', out = [];
  const addPawn = (f, t, promo) => {
    if (promo) for (const pr of ['q', 'r', 'b', 'n']) out.push({ f, t, promo: pr });
    else out.push({ f, t });
  };
  for (let i = 0; i < 64; i++) {
    const p = b[i];
    if (!p || isWhite(p) !== w) continue;
    const t = p.toLowerCase(), r = i >> 3, col = i & 7;
    if (t === 'p') {
      const dir = w ? -1 : 1, start = w ? 6 : 1, last = w ? 0 : 7, r1 = r + dir;
      if (r1 < 0 || r1 > 7) continue;
      if (!b[r1 * 8 + col]) {
        addPawn(i, r1 * 8 + col, r1 === last);
        if (r === start && !b[(r + 2 * dir) * 8 + col]) out.push({ f: i, t: (r + 2 * dir) * 8 + col });
      }
      for (const dc of [-1, 1]) {
        const cc = col + dc; if (cc < 0 || cc > 7) continue;
        const to = r1 * 8 + cc, tp = b[to];
        if (tp && isWhite(tp) !== w) addPawn(i, to, r1 === last);
        else if (!tp && to === ep) out.push({ f: i, t: to, ep: true });
      }
    } else if (t === 'n' || t === 'k') {
      for (const [dr, dc] of (t === 'n' ? KN : KG)) {
        const rr = r + dr, cc = col + dc;
        if (rr < 0 || rr > 7 || cc < 0 || cc > 7) continue;
        const tp = b[rr * 8 + cc];
        if (!tp || isWhite(tp) !== w) out.push({ f: i, t: rr * 8 + cc });
      }
    } else {
      const dirs = t === 'b' ? BD : t === 'r' ? RD : BD.concat(RD);
      for (const [dr, dc] of dirs) {
        let rr = r + dr, cc = col + dc;
        while (rr >= 0 && rr < 8 && cc >= 0 && cc < 8) {
          const tp = b[rr * 8 + cc];
          if (!tp) out.push({ f: i, t: rr * 8 + cc });
          else { if (isWhite(tp) !== w) out.push({ f: i, t: rr * 8 + cc }); break; }
          rr += dr; cc += dc;
        }
      }
    }
  }
  if (w) {
    if (c.K && b[60] === 'K' && b[63] === 'R' && !b[61] && !b[62] && !attacked(b, 60, 'b') && !attacked(b, 61, 'b') && !attacked(b, 62, 'b')) out.push({ f: 60, t: 62, castle: true });
    if (c.Q && b[60] === 'K' && b[56] === 'R' && !b[57] && !b[58] && !b[59] && !attacked(b, 60, 'b') && !attacked(b, 59, 'b') && !attacked(b, 58, 'b')) out.push({ f: 60, t: 58, castle: true });
  } else {
    if (c.k && b[4] === 'k' && b[7] === 'r' && !b[5] && !b[6] && !attacked(b, 4, 'w') && !attacked(b, 5, 'w') && !attacked(b, 6, 'w')) out.push({ f: 4, t: 6, castle: true });
    if (c.q && b[4] === 'k' && b[0] === 'r' && !b[1] && !b[2] && !b[3] && !attacked(b, 4, 'w') && !attacked(b, 3, 'w') && !attacked(b, 2, 'w')) out.push({ f: 4, t: 2, castle: true });
  }
  return out;
}

function apply(st, m) {
  const b = st.b.slice(), p = b[m.f], w = st.turn === 'w', c = { ...st.c };
  const captured = b[m.t];
  b[m.t] = m.promo ? (w ? m.promo.toUpperCase() : m.promo) : p;
  b[m.f] = '';
  if (m.ep) b[m.t + (w ? 8 : -8)] = '';
  if (m.castle) {
    if (m.t === 62) { b[61] = b[63]; b[63] = ''; }
    else if (m.t === 58) { b[59] = b[56]; b[56] = ''; }
    else if (m.t === 6) { b[5] = b[7]; b[7] = ''; }
    else if (m.t === 2) { b[3] = b[0]; b[0] = ''; }
  }
  let ep = -1;
  if ((p === 'P' || p === 'p') && Math.abs(m.t - m.f) === 16) ep = (m.f + m.t) / 2;
  if (p === 'K') { c.K = false; c.Q = false; }
  if (p === 'k') { c.k = false; c.q = false; }
  for (const sq of [m.f, m.t]) {
    if (sq === 63) c.K = false;
    if (sq === 56) c.Q = false;
    if (sq === 7) c.k = false;
    if (sq === 0) c.q = false;
  }
  return { b, turn: w ? 'b' : 'w', c, ep, hm: (p.toLowerCase() === 'p' || captured || m.ep) ? 0 : st.hm + 1 };
}

function inCheck(st, color = st.turn) {
  const k = color === 'w' ? 'K' : 'k';
  const sq = st.b.indexOf(k);
  return sq >= 0 && attacked(st.b, sq, color === 'w' ? 'b' : 'w');
}

function legal(st) {
  const res = [];
  for (const m of pseudo(st)) {
    const ns = apply(st, m);
    if (!inCheck(ns, st.turn)) res.push(m);
  }
  return res;
}

function status(st, moves = legal(st)) {
  if (!moves.length) return inCheck(st) ? 'checkmate' : 'stalemate';
  if (st.hm >= 100) return 'draw';
  return 'playing';
}

function perft(st, d) {
  if (d === 0) return 1;
  let n = 0;
  for (const m of legal(st)) n += perft(apply(st, m), d - 1);
  return n;
}

module.exports = { init, fromFen, legal, apply, inCheck, status, perft, START };
