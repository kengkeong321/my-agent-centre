// Chess rules for the office's chess table. Pure data in, data out — no Three.js and no DOM — so the
// rules can be tested with node (test/chess.test.js). Whoever draws the board only needs strings.
//
// A board is a 64-char string, rank 8 first: index 0 is a8, 7 is h8, 56 is a1, 63 is h1. White
// pieces are PNBRQK, black pnbrqk, '.' is empty. A side is 'w' or 'b'. Castling rights travel
// separately as a FEN-style 'KQkq' string, pruned by castleAfter() as kings and rooks move.
//
// En passant is left out on purpose. The game is background decoration, nobody watches closely
// enough to miss it, and keeping it would mean threading a last-move square through every caller.
// A pawn reaching the last rank may become a queen, rook, bishop or knight (never a king): each is
// its own move, with `promo` the uppercase letter. The queen is listed first, so a caller that
// matches only from/to gets the queen.

const START = 'rnbqkbnr' + 'pppppppp' + '........'.repeat(4) + 'PPPPPPPP' + 'RNBQKBNR';
const VALUE = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };
export const PROMOS = ['Q', 'R', 'B', 'N']; // what a pawn may become — every piece except the king
const FILES = 'abcdefgh';

// (file, row) deltas. Rows grow downward, toward rank 1, because index 0 is a8.
const ORTHO = [[1, 0], [-1, 0], [0, 1], [0, -1]];
const DIAG = [[1, 1], [1, -1], [-1, 1], [-1, -1]];
const ALL = [...ORTHO, ...DIAG];
const KNIGHT = [[1, 2], [2, 1], [-1, 2], [-2, 1], [1, -2], [2, -1], [-1, -2], [-2, -1]];

export const start = () => START;
export const value = (piece) => VALUE[piece.toLowerCase()] || 0;
export const sqName = (i) => FILES[i % 8] + (8 - Math.floor(i / 8));
export const sqIndex = (name) => (8 - Number(name[1])) * 8 + FILES.indexOf(name[0]);

const sideOf = (p) => (p === '.' ? null : p === p.toUpperCase() ? 'w' : 'b');
const other = (side) => (side === 'w' ? 'b' : 'w');
const own = (board, i, side) => sideOf(board[i]) === side;
const piece = (letter, side) => (side === 'w' ? letter.toUpperCase() : letter.toLowerCase());

// The square `df` files and `dr` rows away from `i`, or -1 when that leaves the board.
function step(i, df, dr) {
  const f = (i % 8) + df, r = Math.floor(i / 8) + dr;
  return f < 0 || f > 7 || r < 0 || r > 7 ? -1 : r * 8 + f;
}

// Walks a ray from `i` and tells whether the first piece met is one of `pieces`.
function ray(board, i, df, dr, pieces) {
  for (let j = step(i, df, dr); j >= 0; j = step(j, df, dr)) {
    if (board[j] !== '.') return pieces.includes(board[j]);
  }
  return false;
}

// Looks outward from the square for each kind of attacker, instead of generating every move.
export function attacked(board, sq, bySide) {
  const [P, N, B, R, Q, K] = ['p', 'n', 'b', 'r', 'q', 'k'].map((l) => piece(l, bySide));
  const pawnRow = bySide === 'w' ? 1 : -1;  // a white pawn sits one row below the square it attacks
  for (const df of [-1, 1]) if (board[step(sq, df, pawnRow)] === P) return true;
  for (const [df, dr] of KNIGHT) if (board[step(sq, df, dr)] === N) return true;
  for (const [df, dr] of ALL) if (board[step(sq, df, dr)] === K) return true;
  for (const [df, dr] of ORTHO) if (ray(board, sq, df, dr, [R, Q])) return true;
  for (const [df, dr] of DIAG) if (ray(board, sq, df, dr, [B, Q])) return true;
  return false;
}

export function inCheck(board, side) {
  const king = board.indexOf(piece('k', side));
  return king >= 0 && attacked(board, king, other(side));
}

// Every move the pieces could make if check did not matter. Castling is added separately.
function pseudo(board, side) {
  const out = [];
  const add = (from, to) => out.push({ from, to });
  for (let i = 0; i < 64; i++) {
    if (!own(board, i, side)) continue;
    const kind = board[i].toLowerCase();
    if (kind === 'p') {
      const dr = side === 'w' ? -1 : 1, home = side === 'w' ? 6 : 1, last = side === 'w' ? 0 : 7;
      const pawn = (to) => {
        if (Math.floor(to / 8) !== last) return add(i, to);
        for (const promo of PROMOS) out.push({ from: i, to, promo });
      };
      const one = step(i, 0, dr), two = step(one, 0, dr);
      if (one >= 0 && board[one] === '.') {
        pawn(one);
        if (Math.floor(i / 8) === home && board[two] === '.') pawn(two);
      }
      for (const df of [-1, 1]) {
        const j = step(i, df, dr);
        if (j >= 0 && board[j] !== '.' && !own(board, j, side)) pawn(j);
      }
    } else if (kind === 'n' || kind === 'k') {
      for (const [df, dr] of kind === 'n' ? KNIGHT : ALL) {
        const j = step(i, df, dr);
        if (j >= 0 && !own(board, j, side)) add(i, j);
      }
    } else {
      const dirs = kind === 'r' ? ORTHO : kind === 'b' ? DIAG : ALL;
      for (const [df, dr] of dirs) {
        for (let j = step(i, df, dr); j >= 0; j = step(j, df, dr)) {
          if (own(board, j, side)) break;
          add(i, j);
          if (board[j] !== '.') break;
        }
      }
    }
  }
  return out;
}

// Castling needs the right, the king and rook at home, empty squares between, and a king that is
// not in check now and does not cross or land on an attacked square.
function castling(board, side, castle, out) {
  const row = side === 'w' ? 56 : 0, king = row + 4, foe = other(side);
  if (board[king] !== piece('k', side) || attacked(board, king, foe)) return;
  const wings = [
    ['K', row + 7, [row + 5, row + 6], [row + 5, row + 6]],
    ['Q', row, [row + 1, row + 2, row + 3], [row + 3, row + 2]],
  ];
  for (const [wing, rook, empty, path] of wings) {
    if (!castle.includes(piece(wing, side)) || board[rook] !== piece('r', side)) continue;
    if (empty.some((s) => board[s] !== '.') || path.some((s) => attacked(board, s, foe))) continue;
    out.push({ from: king, to: path[1], castle: wing });
  }
}

// The piece letter a promotion becomes. `promo: true` (older callers) still means a queen.
const promoOf = (move) => (PROMOS.includes(String(move.promo).toUpperCase()) ? String(move.promo).toUpperCase() : 'Q');

export function apply(board, move) {
  const a = board.split('');
  a[move.to] = move.promo ? piece(promoOf(move), sideOf(a[move.from])) : a[move.from];
  a[move.from] = '.';
  if (move.castle) {
    const row = move.from - 4;
    const [from, to] = move.castle === 'K' ? [row + 7, row + 5] : [row, row + 3];
    a[to] = a[from];
    a[from] = '.';
  }
  return a.join('');
}

// Rights left after `move` is played on `board` (the board before the move). A king move drops
// both of its side's rights; any move touching a rook's corner — the rook leaving, or something
// capturing it there — drops that corner's right.
export function castleAfter(castle, board, move) {
  const corners = { 63: 'K', 56: 'Q', 7: 'k', 0: 'q' };
  let gone = (corners[move.from] || '') + (corners[move.to] || '');
  if (board[move.from] === 'K') gone += 'KQ';
  if (board[move.from] === 'k') gone += 'kq';
  return castle.split('').filter((r) => !gone.includes(r)).join('');
}

export function moves(board, side, castle = 'KQkq') {
  const out = pseudo(board, side);
  castling(board, side, castle, out);
  return out.filter((m) => !inCheck(apply(board, m), side));
}

export function status(board, side, castle = 'KQkq') {
  if (moves(board, side, castle).length) return 'play';
  return inCheck(board, side) ? 'mate' : 'stale';
}

// One number in 0…1 picks an entry, so callers stay reproducible without a seeded generator.
const at = (list, r) => list[Math.min(list.length - 1, Math.floor(r * list.length))];

// A greedy player: grab the most valuable capture, otherwise give check now and then, otherwise
// anything. `rnd` is one number in 0…1 from the caller, so the choice is reproducible in tests.
export function choose(board, side, rnd, castle = 'KQkq') {
  const all = moves(board, side, castle);
  if (!all.length) return null;
  const captures = all.filter((m) => board[m.to] !== '.');
  if (captures.length) {
    const best = Math.max(...captures.map((m) => value(board[m.to])));
    return at(captures.filter((m) => value(board[m.to]) === best), rnd);
  }
  if (rnd < 0.3) {
    const checks = all.filter((m) => inCheck(apply(board, m), other(side)));
    if (checks.length) return at(checks, rnd / 0.3);
  }
  return at(all, rnd);
}

// ── The searching player ────────────────────────────────────────────────────────────────────────
//
// Office workers play at different strengths, so a tier bundles everything that makes one feel
// weaker or stronger: how deep it looks, whether it resolves captures before judging a leaf, how
// often it simply plays a random move, how long it sits before moving (seconds, a range), and a node
// budget so a slow machine never freezes the room. `rating` and `name` are for the badge next to
// the player; nothing in here reads them.

export const TIERS = {
  rookie: { depth: 1, qs: false, blunder: 0.35, pause: [0, 1], nodes: 2000, rating: 800, name: 'Rookie' },
  casual: { depth: 2, qs: false, blunder: 0.15, pause: [1, 2], nodes: 10000, rating: 1100, name: 'Casual' },
  club: { depth: 2, qs: true, blunder: 0.05, pause: [1.5, 3], nodes: 30000, rating: 1400, name: 'Club' },
  expert: { depth: 3, qs: true, blunder: 0.01, pause: [2, 4], nodes: 80000, rating: 1700, name: 'Expert' },
  master: { depth: 4, qs: true, blunder: 0, pause: [2, 6], nodes: 150000, rating: 2000, name: 'Master' },
};
export const TIER_ORDER = ['rookie', 'casual', 'club', 'expert', 'master'];

// think() hands control back to the caller every this many nodes, so the renderer can spread a
// long search over animation frames instead of blocking one.
export const THINK_SLICE = 256;

const INF = 1e9;
const MATE = 1e6;
const QS_PLIES = 4;

// Centre control, in centipawns: the four middle squares and the ring around them. Only the
// pieces that like the centre read it — rooks want open files and kings want the corner.
const CENTRE = Array.from({ length: 64 }, (_, i) => {
  const f = i % 8, r = Math.floor(i / 8);
  if ((f === 3 || f === 4) && (r === 3 || r === 4)) return 10;
  return f >= 2 && f <= 5 && r >= 2 && r <= 5 ? 5 : 0;
});

// Static score from `side`'s point of view, in centipawns. Material, a nudge toward the centre
// for knights, bishops and queens, and a little for every row a pawn has advanced. One pass over
// the string because this runs at every leaf.
export function evaluate(board, side) {
  let score = 0;
  for (let i = 0; i < 64; i++) {
    const p = board[i];
    if (p === '.') continue;
    const white = p === p.toUpperCase();
    const kind = white ? p.toLowerCase() : p;
    let s = VALUE[kind] * 100;
    if (kind === 'n' || kind === 'b' || kind === 'q') s += CENTRE[i];
    else if (kind === 'p') s += 6 * (white ? 6 - (i >> 3) : (i >> 3) - 1);
    score += white === (side === 'w') ? s : -s;
  }
  return score;
}

// Most-valuable-victim, least-valuable-attacker, with promotions ahead of everything and the
// caller's `first` move (last iteration's choice) ahead of that. Searching the likely best move
// first is what makes alpha-beta prune.
function order(list, board, first) {
  const key = (m) => {
    let k = m.promo ? 100 + value(promoOf(m)) : 0;
    if (board[m.to] !== '.') k += 10 * value(board[m.to]) - value(board[m.from]);
    if (first && m.from === first.from && m.to === first.to) k += 1000;
    return k;
  };
  return list.map((m) => [key(m), m]).sort((a, b) => b[0] - a[0]).map((x) => x[1]);
}

// Iterative-deepening alpha-beta (negamax) as a generator: it yields { nodes, depth, best } every
// THINK_SLICE nodes and after each finished depth, then returns { move, score, depth, nodes,
// blunder }. The same (board, side, castle, tier, rnd) always gives the same answer; `rnd` alone
// decides the blunder and breaks root ties, so games stay reproducible in tests.
//
// Legality is tested lazily inside the search — apply the move, skip it if the mover is left in
// check — because the full moves() filter at every leaf would cost more than the search itself.
export function* think(board, side, castle = 'KQkq', tier = TIERS.club, rnd = 0.5) {
  const legal = moves(board, side, castle);
  if (!legal.length) return null;

  // A weak player sometimes just plays something. Decided up front from `rnd` so the blunder
  // costs no search at all.
  if (rnd < tier.blunder) {
    const i = Math.min(legal.length - 1, Math.floor((rnd / tier.blunder) * legal.length));
    return { move: legal[i], score: 0, depth: 0, nodes: 0, blunder: true };
  }
  const r2 = (rnd - tier.blunder) / (1 - tier.blunder);

  let nodes = 0, done = 0, best = null, aborted = false;

  // Counts the node, hands control back on the slice boundary, and reports whether the budget is
  // spent. Depth 1 is never cut short so there is always a finished depth to answer with.
  function* visit() {
    if (done >= 1 && nodes >= tier.nodes) {
      aborted = true;
      return false;
    }
    nodes++;
    if (nodes % THINK_SLICE === 0) yield { nodes, depth: done, best };
    return true;
  }

  // Captures only, so a leaf is judged after the dust settles rather than mid-exchange. Stand pat
  // lets the side to move decline every capture, and the ply cap stops long capture chains.
  function* quiesce(board, side, alpha, beta, qply) {
    if (!(yield* visit())) return 0;
    const stand = evaluate(board, side);
    if (stand >= beta || qply >= QS_PLIES) return stand;
    if (stand > alpha) alpha = stand;
    let score = stand;
    const caps = order(pseudo(board, side).filter((m) => board[m.to] !== '.'), board, null);
    for (const m of caps) {
      const next = apply(board, m);
      if (inCheck(next, side)) continue;
      const v = -(yield* quiesce(next, other(side), -beta, -alpha, qply + 1));
      if (aborted) return 0;
      if (v > score) {
        score = v;
        if (v > alpha) alpha = v;
        if (alpha >= beta) break;
      }
    }
    return score;
  }

  function* search(board, side, castle, depth, ply, alpha, beta) {
    if (depth <= 0) {
      if (tier.qs) return yield* quiesce(board, side, alpha, beta, 0);
      if (!(yield* visit())) return 0;
      return evaluate(board, side);
    }
    if (!(yield* visit())) return 0;
    const list = pseudo(board, side);
    castling(board, side, castle, list);
    let score = -INF, any = false;
    for (const m of order(list, board, null)) {
      const next = apply(board, m);
      if (inCheck(next, side)) continue;
      any = true;
      const v = -(yield* search(next, other(side), castleAfter(castle, board, m), depth - 1, ply + 1, -beta, -alpha));
      if (aborted) return 0;
      if (v > score) {
        score = v;
        if (v > alpha) alpha = v;
        if (alpha >= beta) break;
      }
    }
    // No legal reply: mated, or stalemated. Nearer mates score higher so the search prefers them.
    if (!any) return inCheck(board, side) ? -(MATE - ply) : 0;
    return score;
  }

  let score = 0;
  for (let d = 1; d <= tier.depth; d++) {
    let top = -INF, ties = [];
    for (const m of order(legal, board, best)) {
      // The window sits one point below the best so far, so a move that merely equals it comes
      // back exact instead of as a fail-low bound, and ties can be collected honestly.
      const v = -(yield* search(apply(board, m), other(side), castleAfter(castle, board, m), d - 1, 1, -INF, -(top - 1)));
      if (aborted) break;
      if (v > top) {
        top = v;
        ties = [m];
      } else if (v === top) {
        ties.push(m);
      }
    }
    if (aborted) break;
    done = d;
    score = top;
    best = at(ties, r2);
    yield { nodes, depth: d, best };
  }
  return { move: best, score, depth: done, nodes, blunder: false };
}

// think() drained in one go, for callers that do not care about slicing (and for tests).
export function bestMove(board, side, castle = 'KQkq', tier = TIERS.club, rnd = 0.5) {
  const it = think(board, side, castle, tier, rnd);
  let r = it.next();
  while (!r.done) r = it.next();
  return r.value;
}

// What changed between two boards, so a view can slide pieces instead of redrawing them:
// moves (a piece that went from one square to another; promo when a pawn became another piece),
// gone (pieces taken off: captures) and born (pieces that appeared with no source).
// hint ({ from, to }, the game's last move) is matched first, so the right twin slides.
// Returns null when the boards are too different to be one move (a new game, a reset).
export function diffBoards(before, after, hint) {
  if (typeof before !== 'string' || typeof after !== 'string' || before.length !== 64 || after.length !== 64) return null;
  const changed = [];
  for (let i = 0; i < 64; i++) if (before[i] !== after[i]) changed.push(i);
  if (changed.length > 4) return null;
  const sources = changed.filter((i) => before[i] !== '.');
  const targets = changed.filter((i) => after[i] !== '.');
  if (hint && targets.includes(hint.to)) targets.sort((a, b) => (b === hint.to) - (a === hint.to));
  const used = new Set();
  const moves = [];
  const born = [];
  const prefer = (list, t) => (hint && t === hint.to && list.includes(hint.from) ? hint.from : list[0]);
  for (const t of targets) {
    const ch = after[t];
    const same = sources.filter((s) => !used.has(s) && before[s] === ch);
    let from = same.length ? prefer(same, t) : null;
    let promo = false;
    if (from == null && (t < 8 || t >= 56) && ch.toLowerCase() !== 'p') {
      const pawn = piece('p', sideOf(ch));
      const pawns = sources.filter((s) => !used.has(s) && before[s] === pawn);
      if (pawns.length) { from = prefer(pawns, t); promo = true; }
    }
    if (from == null) { born.push({ sq: t, ch }); continue; }
    used.add(from);
    moves.push({ from, to: t, ch, promo });
  }
  return { moves, gone: sources.filter((s) => !used.has(s)), born };
}

// Seconds a player of this tier sits before moving, somewhere in the tier's range.
export function pauseFor(tier, rnd) {
  return tier.pause[0] + rnd * (tier.pause[1] - tier.pause[0]);
}
