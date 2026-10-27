// The chess table's rules (renderer/chess.js): legal moves, check, mate, and the greedy player.
const test = require('node:test');
const assert = require('node:assert/strict');

const load = () => import('../renderer/chess.js');
const sq = (name) => (8 - Number(name[1])) * 8 + 'abcdefgh'.indexOf(name[0]);

// A board from 'Ke1'-style placements, everything else empty.
const place = (...pieces) => {
  const a = Array(64).fill('.');
  for (const p of pieces) a[sq(p.slice(1))] = p[0];
  return a.join('');
};
const has = (moves, from, to) => moves.some((m) => m.from === sq(from) && m.to === sq(to));

test('the opening has 20 legal moves for white, and 20 for black after e2e4', async () => {
  const c = await load();
  const board = c.start();
  assert.equal(c.moves(board, 'w').length, 20);
  const after = c.apply(board, { from: c.sqIndex('e2'), to: c.sqIndex('e4') });
  assert.equal(after[c.sqIndex('e4')], 'P');
  assert.equal(after[c.sqIndex('e2')], '.');
  assert.equal(c.moves(after, 'b').length, 20);
});

test('square names round-trip', async () => {
  const c = await load();
  assert.equal(c.sqName(0), 'a8');
  assert.equal(c.sqName(63), 'h1');
  assert.equal(c.sqIndex('e4'), 36);
  assert.equal(c.sqName(c.sqIndex('e4')), 'e4');
});

test('a king in check may only make moves that resolve it', async () => {
  const c = await load();
  const board = place('Ke1', 're8', 'ka8');
  assert.equal(c.inCheck(board, 'w'), true);
  const legal = c.moves(board, 'w', '');
  assert.ok(legal.length > 0);
  assert.equal(has(legal, 'e1', 'e2'), false, 'staying on the rook file is not allowed');
  for (const m of legal) assert.equal(c.inCheck(c.apply(board, m), 'w'), false);
});

test('a white pawn on the 7th rank promotes to a queen', async () => {
  const c = await load();
  const board = place('Ke1', 'Pb7', 'kh8');
  const push = c.moves(board, 'w', '').find((m) => m.from === sq('b7') && m.to === sq('b8'));
  assert.equal(push.promo, 'Q');
  assert.equal(c.apply(board, push)[sq('b8')], 'Q');
});

test('a pawn reaching the last rank may become any piece except a king', async () => {
  const c = await load();
  const white = place('Ke1', 'Pb7', 'kh8');
  const pushes = c.moves(white, 'w', '').filter((m) => m.from === sq('b7') && m.to === sq('b8'));
  assert.deepEqual(pushes.map((m) => m.promo), ['Q', 'R', 'B', 'N']);
  assert.deepEqual(pushes.map((m) => c.apply(white, m)[sq('b8')]), ['Q', 'R', 'B', 'N']);
  const black = place('ke8', 'pg2', 'Ka1');
  const blackPushes = c.moves(black, 'b', '').filter((m) => m.from === sq('g2') && m.to === sq('g1'));
  assert.deepEqual(blackPushes.map((m) => c.apply(black, m)[sq('g1')]), ['q', 'r', 'b', 'n']);
  // Older callers passing promo: true still get a queen.
  assert.equal(c.apply(white, { from: sq('b7'), to: sq('b8'), promo: true })[sq('b8')], 'Q');
});

test('the search under-promotes to a knight when only the knight mates', async () => {
  const c = await load();
  // Black king h7 boxed in by its own pieces; f8=N checks it and nothing can take the knight.
  // f8=Q gives no check (the g7 pawn and g8 bishop block it), so only the knight mates.
  const board = place('Kb1', 'Pf7', 'kh7', 'bg8', 'nh8', 'pg7', 'pg6', 'ph6');
  const r = c.bestMove(board, 'w', '', c.TIERS.master, 0.5);
  assert.equal(r.move.from, sq('f7'));
  assert.equal(r.move.promo, 'N');
});

test("fool's mate is mate for white", async () => {
  const c = await load();
  let board = c.start();
  for (const [from, to] of [['f2', 'f3'], ['e7', 'e5'], ['g2', 'g4'], ['d8', 'h4']]) {
    board = c.apply(board, { from: sq(from), to: sq(to) });
  }
  assert.equal(c.status(board, 'w'), 'mate');
  assert.equal(c.choose(board, 'w', 0.5), null);
});

test('a cornered king with no moves and no check is stalemate', async () => {
  const c = await load();
  const board = place('ka8', 'Kb6', 'Qc7');
  assert.equal(c.inCheck(board, 'b'), false);
  assert.equal(c.status(board, 'b', ''), 'stale');
});

test('choose takes a free queen over a pawn', async () => {
  const c = await load();
  const board = place('Kh1', 'Ra1', 'Nc3', 'qa8', 'pd5', 'kh8');
  for (const rnd of [0, 0.5, 0.999]) {
    const m = c.choose(board, 'w', rnd, '');
    assert.equal(m.from, sq('a1'));
    assert.equal(m.to, sq('a8'));
  }
});

test('castling appears when the squares between are empty and vanishes when one is occupied', async () => {
  const c = await load();
  const open = c.start().split('');
  open[sq('f1')] = '.';
  open[sq('g1')] = '.';
  const castle = c.moves(open.join(''), 'w').find((m) => m.castle === 'K');
  assert.ok(castle);
  assert.equal(castle.from, sq('e1'));
  assert.equal(castle.to, sq('g1'));
  const after = c.apply(open.join(''), castle);
  assert.equal(after[sq('g1')], 'K');
  assert.equal(after[sq('f1')], 'R');
  assert.equal(after[sq('h1')], '.');
  assert.equal(c.moves(open.join(''), 'w', 'Qkq').some((m) => m.castle), false, 'no right, no castling');
  open[sq('g1')] = 'N';
  assert.equal(c.moves(open.join(''), 'w').some((m) => m.castle), false);
});

test('castleAfter drops K and Q once the white king moves', async () => {
  const c = await load();
  const board = place('Ke1', 'Rh1', 'Ra1', 'ke8');
  assert.equal(c.castleAfter('KQkq', board, { from: sq('e1'), to: sq('e2') }), 'kq');
  assert.equal(c.castleAfter('KQkq', board, { from: sq('h1'), to: sq('h5') }), 'Qkq');
});

// ── The searching player ──────────────────────────────────────────────────────────────────────

const name = (m) => 'abcdefgh'[m.from % 8] + (8 - Math.floor(m.from / 8)) + 'abcdefgh'[m.to % 8] + (8 - Math.floor(m.to / 8));

// White material minus black, in pawns.
const material = (c, board) => {
  let m = 0;
  for (const p of board) if (p !== '.') m += p === p.toUpperCase() ? c.value(p) : -c.value(p);
  return m;
};

// A tiny LCG so self-play games are the same every run.
const lcg = (seed) => {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
};

// Plays white against black from the opening until mate, stalemate, or `maxPlies`.
// Returns the final board and status for the side to move.
const selfPlay = (c, white, black, rnd, maxPlies) => {
  let board = c.start(), side = 'w', castle = 'KQkq', result = 'play';
  for (let ply = 0; ply < maxPlies; ply++) {
    result = c.status(board, side, castle);
    if (result !== 'play') break;
    const r = c.bestMove(board, side, castle, side === 'w' ? white : black, rnd());
    castle = c.castleAfter(castle, board, r.move);
    board = c.apply(board, r.move);
    side = side === 'w' ? 'b' : 'w';
  }
  return { board, side, result };
};

test('evaluate is material plus centre and pawn advance, from the given side', async () => {
  const c = await load();
  assert.equal(c.evaluate(c.start(), 'w'), 0);
  assert.equal(c.evaluate(c.start(), 'b'), 0);
  const board = place('Ke1', 'Nd4', 'Pe4', 'ke8');
  assert.equal(c.evaluate(board, 'w'), 300 + 10 + 100 + 12);
  assert.equal(c.evaluate(board, 'b'), -(300 + 10 + 100 + 12));
});

test('bestMove is deterministic for the same inputs', async () => {
  const c = await load();
  const a = c.bestMove(c.start(), 'w', 'KQkq', c.TIERS.club, 0.37);
  const b = c.bestMove(c.start(), 'w', 'KQkq', c.TIERS.club, 0.37);
  assert.deepEqual(a.move, b.move);
  assert.equal(a.nodes, b.nodes);
  assert.equal(a.blunder, false);
});

test('rnd breaks ties between equally good root moves', async () => {
  const c = await load();
  // King against king: every move scores exactly 0 at every depth, so all five are tied.
  const board = place('Ke1', 'ke8');
  const low = c.bestMove(board, 'w', '', c.TIERS.master, 0.1);
  const high = c.bestMove(board, 'w', '', c.TIERS.master, 0.9);
  assert.equal(low.score, 0);
  assert.equal(high.score, 0);
  assert.notDeepEqual(low.move, high.move);
});

test('casual finds mate in one', async () => {
  const c = await load();
  const board = place('Kg1', 'Re1', 'kh8', 'pg7', 'ph7');
  const r = c.bestMove(board, 'w', '', c.TIERS.casual, 0.9);
  assert.equal(name(r.move), 'e1e8');
  assert.equal(r.blunder, false);
  assert.equal(c.status(c.apply(board, r.move), 'b', ''), 'mate');
});

test('master captures a hanging rook', async () => {
  const c = await load();
  const board = place('Kg1', 'Qd1', 'Pa2', 'kh8', 'rd7', 'pg7', 'ph7');
  const r = c.bestMove(board, 'w', '', c.TIERS.master, 0.5);
  assert.equal(name(r.move), 'd1d7');
});

test('master does not take a pawn defended by a pawn with its queen', async () => {
  const c = await load();
  const board = place('Kg1', 'Qd1', 'Pa2', 'Ph2', 'kg8', 'pd5', 'pe6', 'pf7', 'pg7', 'ph7');
  const r = c.bestMove(board, 'w', '', c.TIERS.master, 0.5);
  assert.notEqual(name(r.move), 'd1d5');
  // The same position with no search depth to see the recapture would grab it.
  const greedy = c.bestMove(board, 'w', '', { ...c.TIERS.rookie, blunder: 0 }, 0.5);
  assert.equal(name(greedy.move), 'd1d5');
});

test('expert beats rookie in at least two of three seeded games', async () => {
  const c = await load();
  let wins = 0;
  for (const seed of [1, 2, 3]) {
    const g = selfPlay(c, c.TIERS.expert, c.TIERS.rookie, lcg(seed), 120);
    const mated = g.result === 'mate' && g.side === 'b';
    if (mated || material(c, g.board) >= 3) wins++;
  }
  assert.ok(wins >= 2, `expert won ${wins} of 3`);
});

test('master is never behind rookie in material after 80 plies', async () => {
  const c = await load();
  const g = selfPlay(c, c.TIERS.master, c.TIERS.rookie, lcg(7), 80);
  assert.ok(material(c, g.board) >= 0, `master is ${material(c, g.board)} down`);
  assert.notEqual(g.result === 'mate' && g.side === 'w', true, 'master was mated');
});

test('think yields progress slices and master stays inside its node budget', async () => {
  const c = await load();
  const it = c.think(c.start(), 'w', 'KQkq', c.TIERS.master, 0.5);
  let yields = 0, r = it.next();
  while (!r.done) {
    assert.ok(r.value.nodes > 0);
    yields++;
    r = it.next();
  }
  assert.ok(yields >= 2, `yielded ${yields} times`);
  assert.equal(r.value.depth, 4);
  assert.ok(r.value.nodes < 150000, `used ${r.value.nodes} nodes`);
});

test('a rookie with a low rnd blunders a random legal move', async () => {
  const c = await load();
  const r = c.bestMove(c.start(), 'w', 'KQkq', c.TIERS.rookie, 0.1);
  assert.equal(r.blunder, true);
  assert.equal(r.nodes, 0);
  assert.ok(c.moves(c.start(), 'w').some((m) => m.from === r.move.from && m.to === r.move.to));
});

test('pauseFor sits inside the tier range and think returns null with no moves', async () => {
  const c = await load();
  assert.equal(c.pauseFor(c.TIERS.master, 0), 2);
  assert.equal(c.pauseFor(c.TIERS.master, 1), 6);
  assert.equal(c.pauseFor(c.TIERS.casual, 0.5), 1.5);
  assert.deepEqual(c.TIER_ORDER, ['rookie', 'casual', 'club', 'expert', 'master']);
  const mated = place('ka8', 'Kb6', 'Qa7');
  assert.equal(c.bestMove(mated, 'b', '', c.TIERS.club, 0.5), null);
});

test('diffBoards turns one move into slides, captures and promotions', async () => {
  const c = await load();
  const s = c.start();
  // A plain move.
  const e4 = c.apply(s, { from: sq('e2'), to: sq('e4') });
  assert.deepEqual(c.diffBoards(s, e4), { moves: [{ from: sq('e2'), to: sq('e4'), ch: 'P', promo: false }], gone: [], born: [] });
  // A capture: the taken piece (on the target square) is gone, the taker slides.
  const before = place('Ke1', 'ke8', 'Nd4', 'pe6');
  const after = c.apply(before, { from: sq('d4'), to: sq('e6') });
  assert.deepEqual(c.diffBoards(before, after), { moves: [{ from: sq('d4'), to: sq('e6'), ch: 'N', promo: false }], gone: [sq('e6')], born: [] });
  // Castling: king and rook both slide.
  const pre = place('Ke1', 'Rh1', 'ke8');
  const post = c.apply(pre, { from: sq('e1'), to: sq('g1'), castle: 'K' });
  const d = c.diffBoards(pre, post, { from: sq('e1'), to: sq('g1') });
  assert.deepEqual(d.moves.map((m) => [m.from, m.to]), [[sq('e1'), sq('g1')], [sq('h1'), sq('f1')]]);
  assert.deepEqual(d.gone, []);
  // En passant shape: the passed pawn is gone, not on the target square.
  const ep0 = place('Ke1', 'ke8', 'Pe5', 'pd5');
  const ep1 = place('Ke1', 'ke8', 'Pd6');
  assert.deepEqual(c.diffBoards(ep0, ep1), { moves: [{ from: sq('e5'), to: sq('d6'), ch: 'P', promo: false }], gone: [sq('d5')], born: [] });
  // Promotion, with a capture on the promotion square.
  const pr0 = place('Ke1', 'ke8', 'Pb7', 'ra8');
  const pr1 = c.apply(pr0, { from: sq('b7'), to: sq('a8'), promo: true });
  assert.deepEqual(c.diffBoards(pr0, pr1), { moves: [{ from: sq('b7'), to: sq('a8'), ch: 'Q', promo: true }], gone: [sq('a8')], born: [] });
  // The hint picks the right twin when two rooks could have made the move.
  const tw0 = place('Ke2', 'ke8', 'Ra1', 'Rh1');
  const tw1 = place('Ke2', 'ke8', 'Rd1', 'Rh1');
  assert.equal(c.diffBoards(tw0, tw1, { from: sq('a1'), to: sq('d1') }).moves[0].from, sq('a1'));
  // No change, and a reset (too many squares) gives null.
  assert.deepEqual(c.diffBoards(s, s), { moves: [], gone: [], born: [] });
  const mid = c.apply(c.apply(c.apply(e4, { from: sq('e7'), to: sq('e5') }), { from: sq('g1'), to: sq('f3') }), { from: sq('b8'), to: sq('c6') });
  assert.equal(c.diffBoards(mid, s), null);
  assert.equal(c.diffBoards(null, s), null);
});
