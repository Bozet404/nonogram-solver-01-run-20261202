// main.ts — nonogram solver for the make.fun bounty
// "Build the best nonogram solver, 2 December 2026".
//
// Reads every instance under /input/<id>/puzzle.txt and writes
// /output/<id>/solution.txt: one line per row, '#' for a filled cell and
// '.' for an empty one.
//
// Method (written from scratch for this entry):
//   1. Exact line solving. For each row and column, a forward/backward
//      dynamic program over the clue blocks decides, for every cell,
//      whether it can be filled, can be empty, or is forced, in some
//      placement consistent with the cells already known. Repeating
//      this over all rows and columns until nothing changes is the
//      classic constraint propagation for nonograms. Propagation is
//      incremental: only lines holding a cell that just changed are
//      re-solved, so a trial that fixes one cell costs a small cascade,
//      not a whole fresh pass.
//   2. Probing. When propagation stalls, a probing sweep tries
//      unknown cells both ways, most constrained lines first: a value
//      that contradicts forces the other one. On a small puzzle the
//      sweep covers every unknown cell; on a large one it covers only
//      the unknown cells of the eight most constrained lines, where a
//      contradiction is most likely. The sweep stops early once it has
//      forced a batch of cells, then the loop re-propagates and sweeps
//      again with a fresh order.
//   3. Search. Only when a whole sweep forces nothing does the search
//      branch: on the consistent placements of the most constrained
//      line when there are few enough to enumerate (placements that
//      contradict are dropped, a single survivor is forced), otherwise
//      on the line's unknown cell whose fill probability -- from a
//      forward/backward counting pass over its clues -- is farthest from
//      a coin flip, trying its likelier value first.
//   4. Deterministic work budget. The search is cut off by a counter of
//      line solves, never by the wall clock, so two runs on the same
//      input write byte-identical outputs. One budget is shared across
//      the whole set, so the run stays well inside the 60-second wall
//      even if the drawn set is harder than the practice set. A puzzle
//      that exhausts its budget still gets a format-valid answer (its
//      propagated grid with the remaining unknowns left empty), so
//      every instance is always answered in the stated format.
//
// Only Node's built-in modules are used; nothing is installed and no
// network, clock, environment variable or file outside /input and
// /output influences the result.

import * as fs from "node:fs";
import * as path from "node:path";

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

// The grader's container leaves both unset, and a run on this machine
// sets both; the paths only locate the mounts, they never change the
// answers computed.
const INPUT_ROOT = process.env.MAKEFUN_INPUT_DIR || "/input";
const OUTPUT_ROOT = process.env.MAKEFUN_OUTPUT_DIR || "/output";

// Placement counting stops above this: a line with more placements
// than this is never branched on by enumerating them.
const COUNT_CAP = 512;
// A line is only branched on by enumeration when it has at most this
// many consistent placements; otherwise single cells are probed.
const ENUM_CAP = 256;
// How many cells one probing sweep forces before it stops early and
// the loop re-propagates and sweeps again with a fresh order.
const PROBE_BATCH = 32;
// Search recursion depth guard (a branching decision per level).
const MAX_DEPTH = 400;

// ---------------------------------------------------------------------------
// Input parsing
// ---------------------------------------------------------------------------

// One clue line: space-separated block lengths; an empty line or a lone
// "0" means the line has no filled block at all.
function parseClue(line) {
  const t = line.trim();
  if (t === "" || t === "0") return [];
  const out = [];
  for (const part of t.split(/\s+/)) {
    const v = parseInt(part, 10);
    if (v > 0) out.push(v);
  }
  return out;
}

// puzzle.txt: "W H" on the first line, then H row-clue lines, then W
// column-clue lines. Lines are taken by position, so an empty clue line
// in the middle is read correctly.
function parsePuzzle(text) {
  const raw = text.split("\n");
  if (raw.length > 0 && raw[raw.length - 1] === "") raw.pop();
  const head = raw[0].trim().split(/\s+/);
  const W = parseInt(head[0], 10);
  const H = parseInt(head[1], 10);
  const rows = [];
  for (let r = 0; r < H; r++) rows.push(parseClue(raw[1 + r] || ""));
  const cols = [];
  for (let c = 0; c < W; c++) cols.push(parseClue(raw[1 + H + c] || ""));
  return { W, H, rows, cols };
}

// ---------------------------------------------------------------------------
// Exact line solver (dynamic programming over the clue blocks)
// ---------------------------------------------------------------------------

// Scratch buffers, reused by every line solve so the hot path allocates
// nothing. Grown on demand; the largest line here is 70 cells.
const scratch = {
  size: 0,
  pref: new Uint8Array(0),
  suff: new Uint8Array(0),
  cnt: new Int32Array(0),
  badFill: new Int32Array(0),
  canEmpty: new Uint8Array(0),
  canFill: new Uint8Array(0),
  forced: new Int8Array(0),
};

function ensureScratch(n, k) {
  const cells = (n + 1) * (k + 1);
  if (scratch.size >= cells && scratch.forced.length >= n) return;
  scratch.size = cells;
  scratch.pref = new Uint8Array(cells);
  scratch.suff = new Uint8Array(cells);
  scratch.cnt = new Int32Array(cells);
  scratch.badFill = new Int32Array(n + 1);
  scratch.canEmpty = new Uint8Array(n);
  scratch.canFill = new Uint8Array(n);
  scratch.forced = new Int8Array(n);
}

// Solves one line of length n with the given clue blocks against the
// cells already known (0 unknown, 1 filled, 2 empty).
// Returns null when no placement is consistent with the known cells,
// otherwise the forced array (0 not forced, 1 must be filled, 2 must
// be empty), which lives in reused scratch space and must be consumed
// before the next line solve.
function solveLine(n, clues, known) {
  const k = clues.length;
  ensureScratch(n, k);
  const { pref, suff, badFill, canEmpty, canFill, forced } = scratch;
  const stride = k + 1;

  // badFill[i]: number of cells in [0, i) that cannot be filled, so
  // "every cell of [a, b) can be filled" is an O(1) check.
  badFill[0] = 0;
  for (let i = 0; i < n; i++) badFill[i + 1] = badFill[i] + (known[i] === EMPTY ? 1 : 0);
  const fillable = (a, b) => badFill[b] - badFill[a] === 0;

  // pref[i * stride + j]: the first j blocks can be placed inside the
  // first i cells.
  pref.fill(0, 0, (n + 1) * stride);
  pref[0] = 1;
  for (let i = 1; i <= n; i++) {
    pref[i * stride] = pref[(i - 1) * stride] && known[i - 1] !== FILLED ? 1 : 0;
  }
  for (let j = 1; j <= k; j++) {
    const c = clues[j - 1];
    for (let i = 1; i <= n; i++) {
      let v = 0;
      // Cell i-1 stays empty.
      if (known[i - 1] !== FILLED && pref[(i - 1) * stride + j]) v = 1;
      // Or block j-1 ends exactly at i-1.
      else if (i >= c && fillable(i - c, i)) {
        if (i - c === 0) {
          if (j === 1) v = 1;
        } else if (known[i - c - 1] !== FILLED && pref[(i - c - 1) * stride + j - 1]) {
          v = 1;
        }
      }
      pref[i * stride + j] = v;
    }
  }
  if (!pref[n * stride + k]) return null;

  // suff[i * stride + j]: the last j blocks can be placed inside the
  // cells from i onwards.
  suff.fill(0, 0, (n + 1) * stride);
  suff[n * stride] = 1;
  for (let i = n - 1; i >= 0; i--) {
    suff[i * stride] = suff[(i + 1) * stride] && known[i] !== FILLED ? 1 : 0;
  }
  for (let j = 1; j <= k; j++) {
    const c = clues[k - j];
    for (let i = n - 1; i >= 0; i--) {
      let v = 0;
      // Cell i stays empty.
      if (known[i] !== FILLED && suff[(i + 1) * stride + j]) v = 1;
      // Or block k-j starts exactly at i.
      else if (i + c <= n && fillable(i, i + c)) {
        if (i + c === n) {
          if (j === 1) v = 1;
        } else if (known[i + c] !== FILLED && suff[(i + c + 1) * stride + j - 1]) {
          v = 1;
        }
      }
      suff[i * stride + j] = v;
    }
  }

  canEmpty.fill(0, 0, n);
  canFill.fill(0, 0, n);
  for (let p = 0; p < n; p++) {
    for (let j = 0; j <= k; j++) {
      if (pref[p * stride + j] && suff[(p + 1) * stride + k - j]) {
        canEmpty[p] = 1;
        break;
      }
    }
  }
  for (let b = 0; b < k; b++) {
    const c = clues[b];
    for (let s = 0; s + c <= n; s++) {
      if (!fillable(s, s + c)) continue;
      // Separator (or edge) before the block, with the first b blocks
      // placed before it.
      if (s === 0) {
        if (b !== 0) continue;
      } else if (known[s - 1] === FILLED || !pref[(s - 1) * stride + b]) {
        continue;
      }
      // Separator (or edge) after the block, with the rest placed
      // after it.
      if (s + c === n) {
        if (b !== k - 1) continue;
      } else if (known[s + c] === FILLED || !suff[(s + c + 1) * stride + k - b - 1]) {
        continue;
      }
      for (let p = s; p < s + c; p++) canFill[p] = 1;
    }
  }

  // A cell already known filled can never be empty, and one known
  // empty can never be filled; the split checks above do not look at
  // the cell itself, so apply that here.
  for (let p = 0; p < n; p++) {
    const ce = known[p] === FILLED ? 0 : canEmpty[p];
    const cf = known[p] === EMPTY ? 0 : canFill[p];
    if (!ce && !cf) return null;
    forced[p] = cf && !ce ? FILLED : ce && !cf ? EMPTY : 0;
  }
  return forced;
}

// Counts the consistent placements of one line, capped at COUNT_CAP + 1,
// by the same forward recurrence. Used to pick the line to branch on.
function countPlacements(n, clues, known) {  const k = clues.length;
  ensureScratch(n, k);
  const { cnt, badFill } = scratch;
  const stride = k + 1;
  badFill[0] = 0;
  for (let i = 0; i < n; i++) badFill[i + 1] = badFill[i] + (known[i] === EMPTY ? 1 : 0);
  const fillable = (a, b) => badFill[b] - badFill[a] === 0;
  cnt.fill(0, 0, (n + 1) * stride);
  cnt[0] = 1;
  for (let i = 1; i <= n; i++) {
    cnt[i * stride] = known[i - 1] !== FILLED ? cnt[(i - 1) * stride] : 0;
  }
  for (let j = 1; j <= k; j++) {
    const c = clues[j - 1];
    for (let i = 1; i <= n; i++) {
      let v = known[i - 1] !== FILLED ? cnt[(i - 1) * stride + j] : 0;
      if (i >= c && fillable(i - c, i)) {
        let add = 0;
        if (i - c === 0) add = j === 1 ? 1 : 0;
        else if (known[i - c - 1] !== FILLED) add = cnt[(i - c - 1) * stride + j - 1];
        v += add;
        if (v > COUNT_CAP) v = COUNT_CAP + 1;
      }
      cnt[i * stride + j] = v;
    }
  }
  return cnt[n * stride + k];
}

// For each cell of one line, the share of the line's consistent
// placements in which the cell is filled (0 to 1), from a forward and
// a backward counting pass. A heuristic only: it guides which cell to
// branch on, never whether a placement is valid. Counts are doubles;
// placement counts here stay far below 1e308, so no capping is needed.
function lineMarginals(n, clues, known) {
  const k = clues.length;
  ensureScratch(n, k);
  const { badFill } = scratch;
  const stride = k + 1;
  badFill[0] = 0;
  for (let i = 0; i < n; i++) badFill[i + 1] = badFill[i] + (known[i] === EMPTY ? 1 : 0);
  const fillable = (a, b) => badFill[b] - badFill[a] === 0;
  // fwd[i][j]: ways to place the first j blocks in the first i cells.
  const fwd = new Float64Array((n + 1) * stride);
  fwd[0] = 1;
  for (let i = 1; i <= n; i++) {
    fwd[i * stride] = known[i - 1] !== FILLED ? fwd[(i - 1) * stride] : 0;
  }
  for (let j = 1; j <= k; j++) {
    const c = clues[j - 1];
    for (let i = 1; i <= n; i++) {
      let v = known[i - 1] !== FILLED ? fwd[(i - 1) * stride + j] : 0;
      if (i >= c && fillable(i - c, i)) {
        let add = 0;
        if (i - c === 0) add = j === 1 ? 1 : 0;
        else if (known[i - c - 1] !== FILLED) add = fwd[(i - c - 1) * stride + j - 1];
        v += add;
      }
      fwd[i * stride + j] = v;
    }
  }
  // bwd[i][j]: ways to place the last j blocks in the cells from i on.
  const bwd = new Float64Array((n + 1) * stride);
  bwd[n * stride] = 1;
  for (let i = n - 1; i >= 0; i--) {
    bwd[i * stride] = known[i] !== FILLED ? bwd[(i + 1) * stride] : 0;
  }
  for (let j = 1; j <= k; j++) {
    const c = clues[k - j];
    for (let i = n - 1; i >= 0; i--) {
      let v = known[i] !== FILLED ? bwd[(i + 1) * stride + j] : 0;
      if (i + c <= n && fillable(i, i + c)) {
        let add = 0;
        if (i + c === n) add = j === 1 ? 1 : 0;
        else if (known[i + c] !== FILLED) add = bwd[(i + c + 1) * stride + j - 1];
        v += add;
      }
      bwd[i * stride + j] = v;
    }
  }
  const total = fwd[n * stride + k];
  const marg = new Float64Array(n);
  if (total === 0) return marg;
  for (let b = 0; b < k; b++) {
    const c = clues[b];
    for (let s = 0; s + c <= n; s++) {
      if (!fillable(s, s + c)) continue;
      let before;
      if (s === 0) before = b === 0 ? 1 : 0;
      else if (known[s - 1] === FILLED) continue;
      else before = fwd[(s - 1) * stride + b];
      let after;
      if (s + c === n) after = b === k - 1 ? 1 : 0;
      else if (known[s + c] === FILLED) continue;
      else after = bwd[(s + c + 1) * stride + k - b - 1];
      const w = before * after;
      if (w === 0) continue;
      for (let p = s; p < s + c; p++) marg[p] += w;
    }
  }
  for (let p = 0; p < n; p++) marg[p] /= total;
  return marg;
}

// Enumerates every placement of the line's blocks that agrees with the
// known cells, as arrays of 0 (empty) / 1 (filled), stopping at `limit`
// placements. Only called when the count is known to be small.
function enumPlacements(n, clues, known, limit) {
  const out = [];
  const line = new Uint8Array(n);
  const k = clues.length;
  const restAfter = new Int32Array(k + 1);
  for (let b = k - 1; b >= 0; b--) restAfter[b] = restAfter[b + 1] + clues[b] + 1;

  function rec(b, pos) {
    if (out.length >= limit) return;
    if (b === k) {
      for (let i = pos; i < n; i++) if (known[i] === FILLED) return;
      out.push(line.slice());
      return;
    }
    const c = clues[b];
    // Cells still needed after this block: one separator plus its
    // length for every later block.
    const rest = restAfter[b + 1];
    for (let s = pos; s + c + rest <= n; s++) {
      // Cells [pos, s) stay empty in this placement.
      let ok = true;
      for (let i = pos; i < s; i++) {
        if (known[i] === FILLED) { ok = false; break; }
      }
      if (!ok) break;
      // The block itself must be fillable.
      for (let i = s; i < s + c; i++) {
        if (known[i] === EMPTY) { ok = false; break; }
      }
      if (!ok) continue;
      // The cell right after the block stays empty (unless it is the
      // line's end), so it must not be known filled.
      if (s + c < n && known[s + c] === FILLED) continue;
      for (let i = s; i < s + c; i++) line[i] = 1;
      rec(b + 1, s + c + 1);
      for (let i = s; i < s + c; i++) line[i] = 0;
      if (out.length >= limit) return;
      // Cell s is known filled, so no later start can leave it empty.
      if (known[s] === FILLED) break;
    }
  }
  rec(0, 0);
  return out;
}

// ---------------------------------------------------------------------------
// Propagation + search
// ---------------------------------------------------------------------------

// Shared work counter, so the search budget is deterministic.
const budget = { used: 0, limit: 0 };

function rowCells(grid, W, r, buf) {
  for (let c = 0; c < W; c++) buf[c] = grid[r * W + c];
  return buf;
}

function colCells(grid, W, H, c, buf) {
  for (let r = 0; r < H; r++) buf[r] = grid[r * W + c];
  return buf;
}

function allRows(H) {
  const out = [];
  for (let r = 0; r < H; r++) out.push(r);
  return out;
}

function allCols(W) {
  const out = [];
  for (let c = 0; c < W; c++) out.push(c);
  return out;
}

// Runs line solving over the dirty rows and columns, and over every
// line a newly forced cell touches, until nothing changes. Only lines
// holding a changed cell are ever re-solved, so a trial that fixes one
// cell costs a small cascade. Returns -1 on contradiction, 1 when the
// grid is complete, 0 when it stalls with unknown cells left.
function propagate(grid, W, H, rows, cols, dirtyRows, dirtyCols) {
  const rowQ = dirtyRows.slice();
  const colQ = dirtyCols.slice();
  const rowIn = new Uint8Array(H);
  const colIn = new Uint8Array(W);
  for (const r of rowQ) rowIn[r] = 1;
  for (const c of colQ) colIn[c] = 1;
  const buf = new Int8Array(Math.max(W, H));
  let ri = 0;
  let ci = 0;
  let unknown = 0;
  for (let i = 0; i < W * H; i++) if (grid[i] === UNKNOWN) unknown++;

  while (ri < rowQ.length || ci < colQ.length) {
    while (ri < rowQ.length) {
      const r = rowQ[ri++];
      rowIn[r] = 0;
      const forced = solveLine(W, rows[r], rowCells(grid, W, r, buf));
      budget.used++;
      if (forced === null) return -1;
      for (let c = 0; c < W; c++) {
        const f = forced[c];
        if (f === 0) continue;
        const idx = r * W + c;
        if (grid[idx] === UNKNOWN) {
          grid[idx] = f;
          unknown--;
          if (!colIn[c]) { colQ.push(c); colIn[c] = 1; }
        } else if (grid[idx] !== f) {
          return -1;
        }
      }
    }
    while (ci < colQ.length) {
      const c = colQ[ci++];
      colIn[c] = 0;
      const forced = solveLine(H, cols[c], colCells(grid, W, H, c, buf));
      budget.used++;
      if (forced === null) return -1;
      for (let r = 0; r < H; r++) {
        const f = forced[r];
        if (f === 0) continue;
        const idx = r * W + c;
        if (grid[idx] === UNKNOWN) {
          grid[idx] = f;
          unknown--;
          if (!rowIn[r]) { rowQ.push(r); rowIn[r] = 1; }
        } else if (grid[idx] !== f) {
          return -1;
        }
      }
    }
  }
  return unknown === 0 ? 1 : 0;
}

// Finds the line (row or column) with the fewest unknown cells, and
// lists those cells. Returns null when the grid is complete.
function pickLine(grid, W, H) {
  let best = null;
  for (let r = 0; r < H; r++) {
    const cells = [];
    for (let c = 0; c < W; c++) if (grid[r * W + c] === UNKNOWN) cells.push([r, c]);
    if (cells.length === 0) continue;
    if (best === null || cells.length < best.cells.length) {
      best = { isRow: true, idx: r, cells };
    }
  }
  for (let c = 0; c < W; c++) {
    const cells = [];
    for (let r = 0; r < H; r++) if (grid[r * W + c] === UNKNOWN) cells.push([r, c]);
    if (cells.length === 0) continue;
    if (best === null || cells.length < best.cells.length) {
      best = { isRow: false, idx: c, cells };
    }
  }
  return best;
}

// Depth-first search with propagation and probing at every node.
// Returns a solved grid, or null when the puzzle is contradictory or
// the work budget runs out. `grid` is never mutated; each branch works
// on a copy. `dirtyRows` / `dirtyCols` are the lines holding cells
// that changed since the parent's propagation.
// Depth-first search with propagation and probing at every node.
// Returns a solved grid, or null when the puzzle is contradictory or
// the work budget runs out. `grid` is never mutated; each branch works
// on a copy. `dirtyRows` / `dirtyCols` are the lines holding cells
// that changed since the parent's propagation.
function search(grid, W, H, rows, cols, dirtyRows, dirtyCols, depth) {
  let g = grid.slice();
  let dr = dirtyRows;
  let dc = dirtyCols;
  const buf = new Int8Array(Math.max(W, H));

  for (;;) {
    const st = propagate(g, W, H, rows, cols, dr, dc);
    if (st === -1) return null;
    if (st === 1) return g;
    if (depth >= MAX_DEPTH || budget.used >= budget.limit) return null;

    // ---- Probing sweep. ----
    // Try unknown cells both ways, most constrained lines first. A
    // value that contradicts forces the other one, and the forcing is
    // sound: the grid only ever gains forced cells, so a contradiction
    // found under it stays a contradiction. The sweep stops early
    // once it has forced a batch of cells, then the loop
    // re-propagates and sweeps again with a fresh order.
    //
    // On a small puzzle the sweep covers every unknown cell. On a
    // large one (over 2,500 cells) a full sweep costs thousands of
    // trial propagations while almost never contradicting, so the
    // sweep covers only the unknown cells of the eight most
    // constrained lines, where a contradiction is most likely.
    const rowUnknown = new Int32Array(H);
    const colUnknown = new Int32Array(W);
    for (let r = 0; r < H; r++) {
      for (let c = 0; c < W; c++) {
        if (g[r * W + c] === UNKNOWN) { rowUnknown[r]++; colUnknown[c]++; }
      }
    }
    const cells = [];
    if (W * H <= 2500) {
      for (let i = 0; i < W * H; i++) {
        if (g[i] === UNKNOWN) {
          const r = (i / W) | 0;
          const c = i % W;
          const tight = rowUnknown[r] < colUnknown[c] ? rowUnknown[r] : colUnknown[c];
          cells.push([tight, i]);
        }
      }
    } else {
      const lineStats = [];
      for (let r = 0; r < H; r++) if (rowUnknown[r] > 0) lineStats.push([rowUnknown[r], true, r]);
      for (let c = 0; c < W; c++) if (colUnknown[c] > 0) lineStats.push([colUnknown[c], false, c]);
      lineStats.sort((a, b) => a[0] - b[0]);
      const inSweep = new Uint8Array(W * H);
      for (const [, isRow, idx] of lineStats.slice(0, 8)) {
        if (isRow) {
          for (let c = 0; c < W; c++) {
            const i = idx * W + c;
            if (g[i] === UNKNOWN && !inSweep[i]) {
              inSweep[i] = 1;
              cells.push([rowUnknown[idx], i]);
            }
          }
        } else {
          for (let r = 0; r < H; r++) {
            const i = r * W + idx;
            if (g[i] === UNKNOWN && !inSweep[i]) {
              inSweep[i] = 1;
              cells.push([colUnknown[idx], i]);
            }
          }
        }
      }
    }
    cells.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    let forced = 0;
    for (const [, idx] of cells) {
      if (g[idx] !== UNKNOWN) continue;
      if (budget.used >= budget.limit) return null;
      if (forced >= PROBE_BATCH) break;
      const r = (idx / W) | 0;
      const c = idx % W;
      for (const v of [FILLED, EMPTY]) {
        const t = g.slice();
        t[idx] = v;
        const tst = propagate(t, W, H, rows, cols, [r], [c]);
        if (tst === 1) return t;
        if (tst === -1) {
          g[idx] = v === FILLED ? EMPTY : FILLED;
          const st2 = propagate(g, W, H, rows, cols, [r], [c]);
          if (st2 === -1) return null;
          if (st2 === 1) return g;
          forced++;
          break;
        }
      }
    }
    if (forced > 0) {
      // Cells were forced and their consequences propagated; loop to
      // re-check for a solution and sweep again.
      dr = [];
      dc = [];
      continue;
    }

    // ---- Probing found nothing: branch on the most constrained line. ----
    const pick = pickLine(g, W, H);
    if (pick === null) return g;
    const clues = pick.isRow ? rows[pick.idx] : cols[pick.idx];
    const n = pick.isRow ? W : H;
    const known = pick.isRow
      ? rowCells(g, W, pick.idx, buf)
      : colCells(g, W, H, pick.idx, buf);
    const count = countPlacements(n, clues, known);
    if (count === 0) return null;

    if (count <= ENUM_CAP) {
      // Probe every consistent placement of the line: a placement
      // that contradicts is dropped, a single survivor is forced,
      // several survivors mean a genuine branch.
      const placements = enumPlacements(n, clues, known, ENUM_CAP);
      if (placements.length === 0) return null;
      const survivors = [];
      for (const pl of placements) {
        if (budget.used >= budget.limit) return null;
        const t = g.slice();
        const changedRows = [];
        const changedCols = [];
        if (pick.isRow) {
          changedRows.push(pick.idx);
          for (let c = 0; c < W; c++) {
            const v = pl[c] ? FILLED : EMPTY;
            if (t[pick.idx * W + c] === UNKNOWN) {
              t[pick.idx * W + c] = v;
              changedCols.push(c);
            }
          }
        } else {
          changedCols.push(pick.idx);
          for (let r = 0; r < H; r++) {
            const v = pl[r] ? FILLED : EMPTY;
            if (t[r * W + pick.idx] === UNKNOWN) {
              t[r * W + pick.idx] = v;
              changedRows.push(r);
            }
          }
        }
        const tst = propagate(t, W, H, rows, cols, changedRows, changedCols);
        if (tst === 1) return t;
        if (tst === 0) survivors.push(t);
        // -1: this placement cannot lead anywhere, drop it.
      }
      if (survivors.length === 0) return null;
      if (survivors.length === 1) {
        // Forced: adopt the survivor and keep going without a new
        // recursion level. It is already propagated to a fixpoint.
        g = survivors[0];
        dr = [];
        dc = [];
        continue;
      }
      for (const t of survivors) {
        if (budget.used >= budget.limit) return null;
        const solved = search(t, W, H, rows, cols, [], [], depth + 1);
        if (solved !== null) return solved;
      }
      return null;
    }

    // Too many placements to enumerate: branch on the unknown cell
    // of the most constrained line whose fill probability is farthest
    // from a coin flip, trying its likelier value first. The
    // probabilities come from the line's own clues (see
    // lineMarginals); a cell the clues pin down to 90% filled is a
    // far better guess than the line's first unknown cell.
    const marg = lineMarginals(n, clues, known);
    let br = -1;
    let bc = -1;
    let bestCertainty = -1;
    let bestValue = FILLED;
    for (const [r, c] of pick.cells) {
      const p = pick.isRow ? marg[c] : marg[r];
      const certainty = Math.abs(p - 0.5);
      if (certainty > bestCertainty) {
        bestCertainty = certainty;
        br = r;
        bc = c;
        bestValue = p >= 0.5 ? FILLED : EMPTY;
      }
    }
    if (br < 0) { br = pick.cells[0][0]; bc = pick.cells[0][1]; bestValue = FILLED; }
    const otherValue = bestValue === FILLED ? EMPTY : FILLED;
    for (const v of [bestValue, otherValue]) {
      const g2 = g.slice();
      g2[br * W + bc] = v;
      const solved = search(g2, W, H, rows, cols, [br], [bc], depth + 1);
      if (solved !== null) return solved;
      if (budget.used >= budget.limit) return null;
    }
    return null;
  }
}


// Work budget for one puzzle, in line solves: a fixed allowance plus an
// amount that grows with the puzzle's area, so a large puzzle gets a
// larger search than a small one. The whole set shares one global
// budget (TOTAL_WORK_LIMIT) as well: once it is spent, later puzzles
// only get a small propagation-only allowance. This bounds the whole
// run well inside the 60-second wall even if the drawn set is harder
// than the practice set, because a timeout would score nothing.
const TOTAL_WORK_LIMIT = 600000;
function workLimitFor(W, H) {
  return 60000 + 20 * W * H;
}

function solvePuzzle(W, H, rows, cols) {
  // The work counter is global across the set and never resets, so
  // the whole run stays inside TOTAL_WORK_LIMIT. A puzzle gets its
  // own allowance, or only a small propagation-only allowance once
  // the global budget is spent.
  const remaining = TOTAL_WORK_LIMIT - budget.used;
  const allowance = remaining > 0 ? Math.min(workLimitFor(W, H), remaining) : 5000;
  budget.limit = budget.used + allowance;
  const empty = new Int8Array(W * H);
  const solved = search(empty, W, H, rows, cols, allRows(H), allCols(W), 0);
  if (solved !== null) return solved;
  // Budget out (or a contradictory puzzle, which the generator says
  // cannot happen): fall back to a plain propagation pass so the
  // answer is still format-valid, with the leftovers left empty.
  budget.limit = budget.used + 5000;
  const g = new Int8Array(W * H);
  propagate(g, W, H, rows, cols, allRows(H), allCols(W));
  for (let i = 0; i < W * H; i++) if (g[i] === UNKNOWN) g[i] = EMPTY;
  return g;
}

function formatGrid(grid, W, H) {
  const lines = [];
  for (let r = 0; r < H; r++) {
    let line = "";
    for (let c = 0; c < W; c++) line += grid[r * W + c] === FILLED ? "#" : ".";
    lines.push(line);
  }
  return lines.join("\n") + "\n";
}

// ---------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------

function main() {
  let ids;
  try {
    ids = fs.readdirSync(INPUT_ROOT)
      .filter((name) => /^i\d+$/.test(name))
      .sort();
  } catch {
    ids = [];
  }
  if (ids.length === 0) {
    ids = ["i001", "i002", "i003", "i004", "i005", "i006", "i007", "i008", "i009", "i010"];
  }
  for (const id of ids) {
    const text = fs.readFileSync(path.join(INPUT_ROOT, id, "puzzle.txt"), "utf8");
    const { W, H, rows, cols } = parsePuzzle(text);
    const grid = solvePuzzle(W, H, rows, cols);
    const outDir = path.join(OUTPUT_ROOT, id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, "solution.txt"), formatGrid(grid, W, H), "utf8");
  }
}

main();
