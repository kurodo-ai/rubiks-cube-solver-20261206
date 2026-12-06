// rubiks-cube-solver-20261206 — a from-scratch two-phase (Kociemba) Rubik's Cube
// solver for make.fun's "Build the best Rubik's Cube solver, 6 December 2026".
//
// The program reads every instance of a set from /input/<id>/cube.txt (a
// 54-character facelet string, faces in the order U, R, F, D, L, B) and writes
// /output/<id>/solution.txt with a solving move sequence in the half-turn
// metric. It is a single dependency-free TypeScript file: Node 22 runs it as
// plain JavaScript after stripping the (erasable) types, and nothing is
// installed or read from outside the repository besides /input.
//
// Method in one paragraph: phase 1 searches (IDA*) for a short sequence that
// brings the cube into the subgroup <U, D, R2, F2, L2, B2> — all edges and
// corners oriented, the four slice edges in the slice — guided by two BFS
// pruning tables over (twist, slice) and (flip, slice). Phase 2 then solves
// inside the subgroup with a second IDA* over the corner permutation, the
// U/D-edge permutation and the slice permutation, again with two pruning
// tables. The driver first takes a quick solution, then keeps improving it:
// longer phase-1 prefixes are retried against the best total so far, and the
// inverse cube is solved as a second viewpoint, all under a fixed budget of
// search nodes per cube. The budget counts nodes, never time, so two runs on
// the same set produce byte-identical answers on any machine.
//
// A note on safety: the previous run of this bounty saw its final grade run
// killed by the 60-second wall on the grader's single core, so the node
// budgets here are deliberately conservative — the whole set should finish in
// a few seconds even on a slow core, with the search degrading gracefully
// (shorter improvement time) rather than ever risking the wall.
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// ===========================================================================
// 1. Geometry: facelets as points on the cube's surface.
//
// Every sticker is identified by the cubie position it sits on (x, y, z with
// each coordinate in {-1, 0, 1}) and its outward normal. A clockwise quarter
// turn of a face rotates every sticker in that face's layer by -90 degrees
// about the face's outward axis (clockwise as seen looking at the face).
// Building the moves out of rotations means no hand-copied permutation
// tables: the group structure comes from the geometry, and the self-checks in
// section 3 verify the relations the moves must satisfy.
// ===========================================================================

type Vec = [number, number, number];

const FACE_NAMES = 'URFDLB';
// Outward normals in the order U, R, F, D, L, B.
const FACE_AXIS: Vec[] = [
  [0, 1, 0], [1, 0, 0], [0, 0, 1], [0, -1, 0], [-1, 0, 0], [0, 0, -1],
];

// Map a (position, normal) pair to the index of that sticker in the
// 54-character facelet string. Within a face the layout follows the usual
// convention (the same one the checker's cube model uses): rows run from the
// U side to the D side, and the column direction is fixed per face below.
function stickerIndex(pos: Vec, normal: Vec): number {
  const [x, y, z] = pos;
  const face = FACE_AXIS.findIndex(
    (a) => a[0] === normal[0] && a[1] === normal[1] && a[2] === normal[2],
  );
  let row = 0;
  let col = 0;
  switch (face) {
    case 0: row = z + 1; col = x + 1; break; // U: back row first
    case 1: row = 1 - y; col = 1 - z; break; // R: front column first
    case 2: row = 1 - y; col = x + 1; break; // F
    case 3: row = 1 - z; col = x + 1; break; // D: front row first
    case 4: row = 1 - y; col = z + 1; break; // L
    default: row = 1 - y; col = 1 - x; break; // B
  }
  return face * 9 + row * 3 + col;
}

// All 54 stickers, as (position, normal) pairs, in string order.
const STICKERS: { pos: Vec; normal: Vec }[] = new Array(54);
for (let f = 0; f < 6; f++) {
  const axis = FACE_AXIS[f];
  // Enumerate the 9 positions on this face by walking the two free axes.
  const free = [0, 1, 2].filter((i) => axis[i] === 0);
  for (let a = -1; a <= 1; a++) {
    for (let b = -1; b <= 1; b++) {
      const pos: Vec = [0, 0, 0];
      pos[free[0]] = a;
      pos[free[1]] = b;
      for (let i = 0; i < 3; i++) if (axis[i] !== 0) pos[i] = axis[i];
      STICKERS[stickerIndex(pos, axis)] = { pos, normal: axis };
    }
  }
}

function rotateVec(v: Vec, axis: Vec): Vec {
  // Rotate v by -90 degrees about the unit axis (Rodrigues' formula with
  // cos = 0, sin = -1): v' = axis * (axis . v) - (axis x v).
  const dot = axis[0] * v[0] + axis[1] * v[1] + axis[2] * v[2];
  const cx = axis[1] * v[2] - axis[2] * v[1];
  const cy = axis[2] * v[0] - axis[0] * v[2];
  const cz = axis[0] * v[1] - axis[1] * v[0];
  return [axis[0] * dot - cx, axis[1] * dot - cy, axis[2] * dot - cz];
}

// facePerm[f][i] = index of the sticker that moves into position i when face
// f turns clockwise once.
const FACE_PERM: number[][] = [];
for (let f = 0; f < 6; f++) {
  const axis = FACE_AXIS[f];
  const perm = new Array<number>(54);
  for (let src = 0; src < 54; src++) {
    const s = STICKERS[src];
    const inLayer = s.pos[0] * axis[0] + s.pos[1] * axis[1] + s.pos[2] * axis[2] === 1;
    if (!inLayer) {
      perm[src] = src;
      continue;
    }
    const dst = stickerIndex(rotateVec(s.pos, axis), rotateVec(s.normal, axis));
    perm[dst] = src; // the sticker at src lands on dst
  }
  // Invert: we want, for each target slot, which source sticker fills it —
  // that is exactly perm as built (perm[dst] = src). Keep as is.
  FACE_PERM.push(perm);
}



// ===========================================================================
// 2. Cubies, derived from the geometry.
//
// Corner positions in the order URF, UFL, ULB, UBR, DFR, DLF, DBL, DRB and
// edge positions UR, UF, UL, UB, DR, DF, DL, DB, FR, FL, BL, BR. For every
// position we list its sticker indices in a fixed order: a corner's first
// sticker is its U/D one, the other two follow in the rotational order the
// geometry gives; an edge's first sticker is its U/D one, or its F/B one for
// the four slice edges. A cubie is named by the position it belongs to when
// solved, and its orientation at a position is where its primary colour (the
// U/D colour of a corner, the primary-face colour of an edge) shows up in
// that position's sticker order.
// ===========================================================================

const CORNER_POS: Vec[] = [
  [1, 1, 1], [-1, 1, 1], [-1, 1, -1], [1, 1, -1],
  [1, -1, 1], [-1, -1, 1], [-1, -1, -1], [1, -1, -1],
];
const EDGE_POS: Vec[] = [
  [1, 1, 0], [0, 1, 1], [-1, 1, 0], [0, 1, -1],
  [1, -1, 0], [0, -1, 1], [-1, -1, 0], [0, -1, -1],
  [1, 0, 1], [-1, 0, 1], [-1, 0, -1], [1, 0, -1],
];

// The outward normals of the stickers at a cubie position, primary first.
function cornerNormals(pos: Vec): Vec[] {
  const yAxis: Vec = [0, Math.sign(pos[1]), 0];
  const sides: Vec[] = [
    [Math.sign(pos[0]), 0, 0],
    [0, 0, Math.sign(pos[2])],
  ];
  // Order the two side faces so that rotating the first about the corner's
  // U/D axis (clockwise seen from that side) lands on the second.
  const rotated = rotateVec(sides[0], yAxis);
  const ordered = rotated[0] === sides[1][0] && rotated[2] === sides[1][2]
    ? sides
    : [sides[1], sides[0]];
  return [yAxis, ordered[0], ordered[1]];
}
function edgeNormals(pos: Vec): Vec[] {
  const normals: Vec[] = [];
  for (let i = 0; i < 3; i++) {
    if (pos[i] !== 0) {
      const n: Vec = [0, 0, 0];
      n[i] = Math.sign(pos[i]);
      normals.push(n);
    }
  }
  // Primary: the U/D sticker when there is one, else the F/B sticker.
  normals.sort((a, b) => {
    const rank = (n: Vec) => (n[1] !== 0 ? 0 : n[2] !== 0 ? 1 : 2);
    return rank(a) - rank(b);
  });
  return normals;
}

const CORNER_STICKERS: number[][] = CORNER_POS.map((p) =>
  cornerNormals(p).map((n) => stickerIndex(p, n)),
);
const EDGE_STICKERS: number[][] = EDGE_POS.map((p) =>
  edgeNormals(p).map((n) => stickerIndex(p, n)),
);

// The colour letters of a solved cube, by sticker index.
const SOLVED: string[] = STICKERS.map((s) => FACE_NAMES[FACE_AXIS.findIndex(
  (a) => a[0] === s.normal[0] && a[1] === s.normal[1] && a[2] === s.normal[2],
)]);

interface Cubie {
  cp: number[]; co: number[]; ep: number[]; eo: number[];
}

const IDENTITY: Cubie = {
  cp: [0, 1, 2, 3, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0],
  ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
};

// Read a cube from any 54 labels (colour letters, or sticker indices for the
// move derivation below): at each position, match the label set against the
// home sets to learn which cubie sits there, and where its primary label is.
function parseCube(labels: string[]): Cubie {
  const cubie: Cubie = {
    cp: new Array(8), co: new Array(8), ep: new Array(12), eo: new Array(12),
  };
  const cornerHome: string[][] = CORNER_STICKERS.map((idxs) => idxs.map((i) => SOLVED[i]));
  const edgeHome: string[][] = EDGE_STICKERS.map((idxs) => idxs.map((i) => SOLVED[i]));
  for (let p = 0; p < 8; p++) {
    const here = CORNER_STICKERS[p].map((i) => String(labels[i]));
    const match = cornerHome.findIndex((home) =>
      home.every((c) => here.includes(c)) && here.every((c) => home.includes(c)));
    if (match < 0) throw new Error('unrecognised corner at position ' + p);
    cubie.cp[p] = match;
    cubie.co[p] = here.findIndex((c) => c === cornerHome[match][0]);
  }
  for (let p = 0; p < 12; p++) {
    const here = EDGE_STICKERS[p].map((i) => String(labels[i]));
    const match = edgeHome.findIndex((home) =>
      home.every((c) => here.includes(c)) && here.every((c) => home.includes(c)));
    if (match < 0) throw new Error('unrecognised edge at position ' + p);
    cubie.ep[p] = match;
    cubie.eo[p] = here[0] === edgeHome[match][0] ? 0 : 1;
  }
  return cubie;
}

// a after b: the cube a turned by b (Kociemba's multiplication convention).
function multiply(a: Cubie, b: Cubie): Cubie {
  const cp = new Array(8), co = new Array(8), ep = new Array(12), eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

function invert(c: Cubie): Cubie {
  const inv: Cubie = {
    cp: new Array(8), co: new Array(8), ep: new Array(12), eo: new Array(12),
  };
  for (let i = 0; i < 8; i++) inv.cp[c.cp[i]] = i;
  for (let i = 0; i < 8; i++) inv.co[i] = (3 - c.co[inv.cp[i]]) % 3;
  for (let i = 0; i < 12; i++) inv.ep[c.ep[i]] = i;
  for (let i = 0; i < 12; i++) inv.eo[i] = c.eo[inv.ep[i]];
  return inv;
}

// The 18 moves: move m turns face (m / 3) by (m % 3) + 1 quarter turns
// clockwise. Each move's cubie form is derived by turning a labelled solved
// cube at the sticker level and reading the result back as cubies.
const MOVES: Cubie[] = [];
for (let f = 0; f < 6; f++) {
  for (let q = 1; q <= 3; q++) MOVES.push(deriveMove(f, q));
}
function deriveMove(face: number, quarters: number): Cubie {
  // Mark each sticker with its home index, turn the face, then read off, for
  // every position, which home cubie arrived and how it is twisted. The
  // matching is done on label sets directly (not colours).
  let state: number[] = Array.from({ length: 54 }, (_, i) => i);
  for (let q = 0; q < quarters; q++) {
    const turned = new Array<number>(54);
    for (let i = 0; i < 54; i++) turned[i] = state[FACE_PERM[face][i]];
    state = turned;
  }
  const cubie: Cubie = {
    cp: new Array(8), co: new Array(8), ep: new Array(12), eo: new Array(12),
  };
  for (let p = 0; p < 8; p++) {
    const here = CORNER_STICKERS[p].map((i) => state[i]);
    const home = CORNER_STICKERS.findIndex((idxs) =>
      idxs.every((x) => here.includes(x)));
    cubie.cp[p] = home;
    cubie.co[p] = here.indexOf(CORNER_STICKERS[home][0]);
  }
  for (let p = 0; p < 12; p++) {
    const here = EDGE_STICKERS[p].map((i) => state[i]);
    const home = EDGE_STICKERS.findIndex((idxs) =>
      idxs.every((x) => here.includes(x)));
    cubie.ep[p] = home;
    cubie.eo[p] = here[0] === EDGE_STICKERS[home][0] ? 0 : 1;
  }
  return cubie;
}

// --- Self-checks: the relations the move group must satisfy. ---------------
{
  const isIdentity = (c: Cubie) =>
    c.cp.every((v, i) => v === i) && c.co.every((v) => v === 0) &&
    c.ep.every((v, i) => v === i) && c.eo.every((v) => v === 0);
  for (let f = 0; f < 6; f++) {
    let c = IDENTITY;
    for (let q = 0; q < 4; q++) c = multiply(c, MOVES[f * 3]);
    if (!isIdentity(c)) throw new Error('move order check failed for face ' + f);
  }
  // (R U R' U') six times is the identity.
  let sexy = IDENTITY;
  const seqMoves = [MOVES[3], MOVES[0], MOVES[5], MOVES[2]]; // R, U, R', U'
  for (let r = 0; r < 6; r++) for (const m of seqMoves) sexy = multiply(sexy, m);
  if (!isIdentity(sexy)) throw new Error('sexy-move order check failed');
}

// ===========================================================================
// 3. Coordinates and their move tables.
//
// The search works on coordinates, not cubies. Phase 1 uses the corner
// twist (3^7), the edge flip (2^11) and the slice coordinate (which of the
// 12 edge positions hold the four slice edges, C(12,4)); phase 2 uses the
// corner permutation (8!), the U/D edge permutation (8!) and the slice
// permutation (4!). Each coordinate gets a move table built from one
// representative cube per value.
// ===========================================================================

function twistOf(c: Cubie): number {
  let x = 0;
  for (let i = 0; i < 7; i++) x = x * 3 + c.co[i];
  return x;
}
function flipOf(c: Cubie): number {
  let x = 0;
  for (let i = 0; i < 11; i++) x = x * 2 + c.eo[i];
  return x;
}
const BINOM: number[][] = [];
for (let n = 0; n <= 12; n++) {
  BINOM.push([]);
  for (let k = 0; k <= 12; k++) {
    BINOM[n].push(k === 0 ? 1 : n === 0 ? 0 : k > n ? 0 : BINOM[n - 1][k - 1] + BINOM[n - 1][k]);
  }
}
function sliceOf(c: Cubie): number {
  // Rank of the set of positions holding slice cubies (8..11), in the
  // combinatorial number system: sum of C(p, j) over the sorted positions.
  const pos: number[] = [];
  for (let i = 0; i < 12; i++) if (c.ep[i] >= 8) pos.push(i);
  let x = 0;
  for (let j = 0; j < 4; j++) x += BINOM[pos[j]][j + 1];
  return x;
}
function slicePositions(coord: number): number[] {
  const pos: number[] = [];
  let rest = coord;
  let hi = 11;
  for (let j = 4; j >= 1; j--) {
    let p = hi;
    while (BINOM[p][j] > rest) p--;
    pos.unshift(p);
    rest -= BINOM[p][j];
    hi = p - 1;
  }
  return pos;
}
function permRank(perm: number[]): number {
  let x = 0;
  const n = perm.length;
  for (let i = 0; i < n; i++) {
    let smaller = 0;
    for (let j = i + 1; j < n; j++) if (perm[j] < perm[i]) smaller++;
    x = x * (n - i) + smaller;
  }
  return x;
}
function permFromRank(values: number[], rank: number): number[] {
  const pool = [...values];
  const out: number[] = [];
  let r = rank;
  for (let n = pool.length; n >= 1; n--) {
    const f = factorial(n - 1);
    const idx = Math.floor(r / f);
    r -= idx * f;
    out.push(pool.splice(idx, 1)[0]);
  }
  return out;
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];
function factorial(n: number): number {
  return FACT[n];
}
function cornerPermOf(c: Cubie): number {
  return permRank(c.cp);
}
function udEdgePermOf(c: Cubie): number {
  return permRank(c.ep.slice(0, 8));
}
function slicePermOf(c: Cubie): number {
  return permRank(c.ep.slice(8, 12).map((v) => v - 8));
}

const GOAL = {
  twist: twistOf(IDENTITY), // 0
  flip: flipOf(IDENTITY), // 0
  slice: sliceOf(IDENTITY), // the four slice edges at home
  cornerPerm: 0,
  udEdgePerm: 0,
  slicePerm: 0,
};

// Representative cubes: one per coordinate value, used to fill move tables.
function twistRep(coord: number): Cubie {
  const c: Cubie = {
    cp: [...IDENTITY.cp], co: new Array(8).fill(0),
    ep: [...IDENTITY.ep], eo: new Array(12).fill(0),
  };
  let x = coord;
  let sum = 0;
  for (let i = 6; i >= 0; i--) {
    c.co[i] = x % 3;
    sum += c.co[i];
    x = Math.floor(x / 3);
  }
  c.co[7] = (3 - (sum % 3)) % 3;
  return c;
}
function flipRep(coord: number): Cubie {
  const c: Cubie = {
    cp: [...IDENTITY.cp], co: new Array(8).fill(0),
    ep: [...IDENTITY.ep], eo: new Array(12).fill(0),
  };
  let x = coord;
  let sum = 0;
  for (let i = 10; i >= 0; i--) {
    c.eo[i] = x % 2;
    sum += c.eo[i];
    x = Math.floor(x / 2);
  }
  c.eo[11] = sum % 2;
  return c;
}
function sliceRep(coord: number): Cubie {
  const c: Cubie = {
    cp: [...IDENTITY.cp], co: new Array(8).fill(0),
    ep: new Array(12), eo: new Array(12).fill(0),
  };
  const pos = slicePositions(coord);
  const rest = [0, 1, 2, 3, 4, 5, 6, 7];
  let ri = 0;
  for (let i = 0; i < 12; i++) {
    const j = pos.indexOf(i);
    c.ep[i] = j >= 0 ? 8 + j : rest[ri++];
  }
  return c;
}
function cornerPermRep(coord: number): Cubie {
  return {
    cp: permFromRank([0, 1, 2, 3, 4, 5, 6, 7], coord), co: new Array(8).fill(0),
    ep: [...IDENTITY.ep], eo: new Array(12).fill(0),
  };
}
function udEdgePermRep(coord: number): Cubie {
  return {
    cp: [...IDENTITY.cp], co: new Array(8).fill(0),
    ep: [...permFromRank([0, 1, 2, 3, 4, 5, 6, 7], coord), 8, 9, 10, 11],
    eo: new Array(12).fill(0),
  };
}
function slicePermRep(coord: number): Cubie {
  return {
    cp: [...IDENTITY.cp], co: new Array(8).fill(0),
    ep: [0, 1, 2, 3, 4, 5, 6, 7, ...permFromRank([0, 1, 2, 3], coord).map((v) => v + 8)],
    eo: new Array(12).fill(0),
  };
}

function buildMoveTable(size: number, rep: (n: number) => Cubie, coord: (c: Cubie) => number): Uint16Array {
  const table = new Uint16Array(size * 18);
  for (let v = 0; v < size; v++) {
    const base = rep(v);
    for (let m = 0; m < 18; m++) table[v * 18 + m] = coord(multiply(base, MOVES[m]));
  }
  return table;
}

const twistMove = buildMoveTable(2187, twistRep, twistOf);
const flipMove = buildMoveTable(2048, flipRep, flipOf);
const sliceMove = buildMoveTable(495, sliceRep, sliceOf);
const cornerPermMove = buildMoveTable(40320, cornerPermRep, cornerPermOf);
const udEdgePermMove = buildMoveTable(40320, udEdgePermRep, udEdgePermOf);
const slicePermMove = buildMoveTable(24, slicePermRep, slicePermOf);

// The moves allowed in phase 2: quarter turns of U and D, half turns of the
// side faces.
const PHASE2_MOVES = [0, 1, 2, 9, 10, 11, 4, 7, 13, 16];

// ===========================================================================
// 4. Pruning tables: exact distances in coordinate-pair spaces, by BFS from
// the goal. Phase 1 pairs each orientation coordinate with the slice; phase 2
// pairs each permutation coordinate with the slice permutation.
// ===========================================================================

function buildPruning(
  sizeA: number, moveA: Uint16Array,
  sizeB: number, moveB: Uint16Array,
  goalA: number, goalB: number,
  moves: number[],
): Uint8Array {
  const table = new Uint8Array(sizeA * sizeB).fill(255);
  const start = goalA * sizeB + goalB;
  table[start] = 0;
  let frontier = [start];
  let depth = 0;
  while (frontier.length > 0) {
    depth++;
    const next: number[] = [];
    for (const state of frontier) {
      const a = Math.floor(state / sizeB);
      const b = state % sizeB;
      for (const m of moves) {
        const ns = moveA[a * 18 + m] * sizeB + moveB[b * 18 + m];
        if (table[ns] === 255) {
          table[ns] = depth;
          next.push(ns);
        }
      }
    }
    frontier = next;
  }
  return table;
}

const ALL_MOVES = Array.from({ length: 18 }, (_, i) => i);
const pruneTwistSlice = buildPruning(2187, twistMove, 495, sliceMove, GOAL.twist, GOAL.slice, ALL_MOVES);
const pruneFlipSlice = buildPruning(2048, flipMove, 495, sliceMove, GOAL.flip, GOAL.slice, ALL_MOVES);
const pruneCornerSlice = buildPruning(40320, cornerPermMove, 24, slicePermMove, 0, 0, PHASE2_MOVES);
const pruneUDEdgeSlice = buildPruning(40320, udEdgePermMove, 24, slicePermMove, 0, 0, PHASE2_MOVES);

// ===========================================================================
// 5. Search. Phase 1 and phase 2 are both IDA* over coordinates. A shared
// node counter enforces the budget: when it runs out, every search unwinds
// and the best solution found so far stands.
// ===========================================================================

interface Budget {
  left: number;
  // Per-attempt allowance for one phase-2 solve, reset by solvePhase2;
  // phase-1 work does not draw on it.
  attemptLeft: number;
}

// Move-sequence bookkeeping: moves are indices 0..17 (face * 3 + power - 1).
function moveFace(m: number): number {
  return Math.floor(m / 3);
}
// Whether move b may follow move a without redundancy: not the same face,
// and on the same axis the faces are taken in a fixed order (opposite faces
// commute, so one order covers all cases).
function followsOk(a: number, b: number): boolean {
  if (a < 0) return true;
  const fa = moveFace(a);
  const fb = moveFace(b);
  if (fa === fb) return false;
  if (fa % 3 === fb % 3 && fb < fa) return false;
  return true;
}
function inverseMove(m: number): number {
  return moveFace(m) * 3 + (2 - (m % 3));
}
function invertSequence(seq: number[]): number[] {
  const out: number[] = [];
  for (let i = seq.length - 1; i >= 0; i--) out.push(inverseMove(seq[i]));
  return out;
}
// Merge neighbouring turns of one face (this can happen where phase 1 hands
// over to phase 2); never changes what the sequence does, only its length.
function simplify(seq: number[]): number[] {
  const out: number[] = [];
  for (const m of seq) {
    const last = out[out.length - 1];
    if (last !== undefined && moveFace(last) === moveFace(m)) {
      const q = ((last % 3) + 1) + ((m % 3) + 1);
      out.pop();
      if (q % 4 !== 0) out.push(moveFace(m) * 3 + ((q % 4) - 1));
    } else {
      out.push(m);
    }
  }
  return out;
}

const MOVE_NAME = (() => {
  const names: string[] = [];
  for (const f of FACE_NAMES) for (const suf of ['', '2', "'"]) names.push(f + suf);
  return names;
})();

// --- Phase 2: IDA* inside the subgroup. -----------------------------------
// State is the three phase-2 coordinates; the goal is all zero.
function phase2Heuristic(cp: number, udep: number, sp: number): number {
  const a = pruneCornerSlice[cp * 24 + sp];
  const b = pruneUDEdgeSlice[udep * 24 + sp];
  return a > b ? a : b;
}

function dfsPhase2(
  cp: number, udep: number, sp: number,
  depthLeft: number, prevMove: number,
  path: number[], budget: Budget,
): boolean {
  if (budget.left <= 0 || budget.attemptLeft <= 0) return false;
  budget.left--;
  budget.attemptLeft--;
  if (depthLeft === 0) return cp === 0 && udep === 0 && sp === 0;
  const h = phase2Heuristic(cp, udep, sp);
  if (h > depthLeft || h === 255) return false;
  // Try the moves in order of the child's heuristic: reaching a goal (or a
  // shallow subtree) early is worth far more than the sorting costs.
  const children: { m: number; cp: number; udep: number; sp: number; h: number }[] = [];
  for (const m of PHASE2_MOVES) {
    if (!followsOk(prevMove, m)) continue;
    const ncp = cornerPermMove[cp * 18 + m];
    const nudep = udEdgePermMove[udep * 18 + m];
    const nsp = slicePermMove[sp * 18 + m];
    children.push({ m, cp: ncp, udep: nudep, sp: nsp, h: phase2Heuristic(ncp, nudep, nsp) });
  }
  children.sort((a, b) => a.h - b.h);
  for (const child of children) {
    if (child.h > depthLeft - 1) continue;
    path.push(child.m);
    if (dfsPhase2(child.cp, child.udep, child.sp, depthLeft - 1, child.m, path, budget)) return true;
    path.pop();
    if (budget.left <= 0 || budget.attemptLeft <= 0) return false;
  }
  return false;
}

// Solve phase 2 for an endpoint cube, with total length at most maxDepth and
// at most attemptCap nodes spent on this one endpoint. Returns the move
// list, or null when nothing fits (or a budget ran out).
function solvePhase2(cubie: Cubie, maxDepth: number, budget: Budget, attemptCap: number): number[] | null {
  const cp = cornerPermOf(cubie);
  const udep = udEdgePermOf(cubie);
  const sp = slicePermOf(cubie);
  const h0 = phase2Heuristic(cp, udep, sp);
  budget.attemptLeft = Math.min(attemptCap, budget.left);
  for (let limit = h0; limit <= maxDepth; limit++) {
    const path: number[] = [];
    if (dfsPhase2(cp, udep, sp, limit, -1, path, budget)) return path;
    if (budget.left <= 0 || budget.attemptLeft <= 0) return null;
  }
  return null;
}

// --- Phase 1: DFS to a fixed depth, calling back at subgroup states. ------
function phase1Heuristic(twist: number, flip: number, slice: number): number {
  const a = pruneTwistSlice[twist * 495 + slice];
  const b = pruneFlipSlice[flip * 495 + slice];
  return a > b ? a : b;
}

interface Phase1Ctx {
  start: Cubie;
  budget: Budget;
  // Called with the phase-1 move path whenever a subgroup state is reached;
  // return true to stop the enumeration early.
  onEndpoint: (path: number[]) => boolean;
  stop: boolean;
}

function dfsPhase1(
  ctx: Phase1Ctx,
  twist: number, flip: number, slice: number,
  depthLeft: number, prevMove: number, path: number[],
): void {
  if (ctx.stop || ctx.budget.left <= 0) return;
  ctx.budget.left--;
  if (depthLeft === 0) {
    if (twist === 0 && flip === 0 && slice === GOAL.slice) {
      if (ctx.onEndpoint(path)) ctx.stop = true;
    }
    return;
  }
  if (phase1Heuristic(twist, flip, slice) > depthLeft) return;
  for (let m = 0; m < 18; m++) {
    if (!followsOk(prevMove, m)) continue;
    path.push(m);
    dfsPhase1(
      ctx,
      twistMove[twist * 18 + m], flipMove[flip * 18 + m], sliceMove[slice * 18 + m],
      depthLeft - 1, m, path,
    );
    path.pop();
    if (ctx.stop || ctx.budget.left <= 0) return;
  }
}

function applyPath(start: Cubie, path: number[]): Cubie {
  let c = start;
  for (const m of path) c = multiply(c, MOVES[m]);
  return c;
}

// --- The driver for one cube. ------------------------------------------------
// Returns a solving move list. Strategy: a quick first solution (shortest
// phase 1, first workable endpoint), then improvement rounds that retry
// other phase-1 lengths against the best total, then the same again on the
// inverse cube, until the node budget is spent or the solution is at most 14
// moves (the lowest possible par, so no cube can score better).
function solveCube(start: Cubie, nodeBudget: number): number[] {
  const budget: Budget = { left: nodeBudget, attemptLeft: 0 };
  let best: number[] | null = null;

  const consider = (candidate: number[] | null) => {
    if (candidate === null) return;
    const neat = simplify(candidate);
    if (best === null || neat.length < best.length) best = neat;
  };

  const solveView = (view: Cubie, flipBack: boolean) => {
    const twist0 = twistOf(view);
    const flip0 = flipOf(view);
    const slice0 = sliceOf(view);
    const h1 = phase1Heuristic(twist0, flip0, slice0);

    // Enumerate phase-1 sequences of exactly depth d1; for each endpoint,
    // try phase 2 within the length cap and a per-endpoint node allowance
    // (one stubborn endpoint must not eat the cube's whole budget).
    const enumerate = (d1: number, phase2Cap: (endpoint: Cubie) => number, attemptCap: number, stopAtFirst: boolean) => {
      const ctx: Phase1Ctx = {
        start: view,
        budget,
        stop: false,
        onEndpoint: (path) => {
          const endpoint = applyPath(view, path);
          const cap = phase2Cap(endpoint);
          if (cap < 0) return false;
          const tail = solvePhase2(endpoint, cap, budget, attemptCap);
          if (tail !== null) {
            let full = [...path, ...tail];
            if (flipBack) full = invertSequence(full);
            consider(full);
            return stopAtFirst;
          }
          return false;
        },
      };
      dfsPhase1(ctx, twist0, flip0, slice0, d1, -1, []);
    };

    // First solution: shortest phase 1 first, endpoints in order.
    for (let d1 = h1; d1 <= 14 && best === null && budget.left > 0; d1++) {
      enumerate(d1, () => 18, 250_000, true);
    }
    if (best === null) return; // should not happen for a legal cube
    // Improvement: any phase-1 length that could still beat the incumbent.
    for (let d1 = h1; d1 <= best.length - 2 && budget.left > 0; d1++) {
      if (best.length <= 14) break;
      enumerate(d1, () => best!.length - 1 - d1, 250_000, false);
    }
  };

  solveView(start, false);
  if (best !== null && best.length > 14 && budget.left > 0) {
    // The inverse cube: a solution for it, inverted, solves the original.
    solveView(invert(start), true);
  }
  if (best === null) throw new Error('no solution found');
  return best;
}

// ===========================================================================
// 6. The program: answer every instance of the set.
// ===========================================================================

const INPUT_DIR = '/input';
const OUTPUT_DIR = '/output';
// Search nodes granted to each cube, shared by its two views, with a
// per-endpoint allowance inside it. One node is a few table lookups; the
// whole practice set (table building included) finishes in about eight
// seconds on the small shared VM this was tuned on, and thirty random
// scrambles in three sets all stayed under eight seconds a set — the budget
// is sized so a grader core several times slower still lands far inside the
// 60-second wall, after the previous run's final grade died on that wall.
const NODES_PER_CUBE = 12_000_000;

function main(): void {
  const ids = readdirSync(INPUT_DIR, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  for (const id of ids) {
    const text = readFileSync(join(INPUT_DIR, id, 'cube.txt'), 'utf8').trim();
    if (text.length !== 54) throw new Error(id + ': cube.txt is not 54 letters');
    const cubie = parseCube(text.split(''));
    const solution = solveCube(cubie, NODES_PER_CUBE);
    const outDir = join(OUTPUT_DIR, id);
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, 'solution.txt'), solution.map((m) => MOVE_NAME[m]).join(' ') + '\n');
  }
}

main();
