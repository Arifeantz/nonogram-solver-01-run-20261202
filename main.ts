// Nonogram solver — deterministic, work-budgeted, no clock reads.
//
// Strategy, in order of strength:
//   1. Exact line solving by dynamic programming. For every row and column,
//      forward/backward feasibility tables over the clue's blocks summarise
//      all placements consistent with the cells fixed so far; a cell is
//      forced when it takes the same value in every consistent placement.
//      Lines are iterated to a fixpoint with a dirty-line work queue.
//   2. Probing. When line solving stalls, each unknown cell is tried both
//      ways with full propagation; a value that contradicts is ruled out,
//      which fixes the cell. Probing rounds repeat while they keep forcing
//      cells. (Only used on medium grids: a probing round costs about one
//      propagation per unknown cell, so on the largest grids it cannot pay.)
//   3. Backtracking search. It branches on the first unknown cell of the
//      most constrained line, propagating at every node.
// Determinism is a hard gate: every budget is counted in work (propagations,
// search nodes, probe rounds), never in wall-clock time. The program reads
// no clock, no environment variable and no randomness, so two runs on the
// same set are byte-identical.
//
// Usage: node main.ts  (reads $MAKEFUN_INPUT_DIR or /input, writes
// $MAKEFUN_OUTPUT_DIR or /output; one solution.txt per instance id.)
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const UNKNOWN = 0;
const FILLED = 1;
const EMPTY = 2;

const INPUT = process.env.MAKEFUN_INPUT_DIR ?? '/input';
const OUTPUT = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

// Work budgets (deterministic counts, never wall-clock). A propagation is
// one call to propagate(); a node is one branch tried by the search.
const PROP_PER_PUZZLE = 20000; // counted propagations allowed per puzzle
const PROP_GLOBAL = 40000; // counted propagations allowed for the whole set
const NODE_LIMIT = 100000; // search nodes allowed for the whole set
const PROBE_ROUNDS_MEDIUM = 10; // probing rounds for grids up to this size
const PROBE_MAX_CELLS = 5000;
const DFS_UNKNOWN_THRESHOLD = 300; // try the search once a grid is this small

let propUsed = 0; // counted propagations, whole set
let propUsedPuzzle = 0; // counted propagations, current puzzle
let nodesUsed = 0;
let searchBase = 0; // nodesUsed at the start of the current search call

/** Thrown when a work budget is spent; caught per puzzle, which then writes its partial grid. */
class WorkExhausted extends Error {}

/** Parse puzzle.txt: "width height", then one clue line per row, then per column. "0" means no blocks. */
function parsePuzzle(text) {
  const lines = text.trim().split('\n');
  const [width, height] = lines[0].split(' ').map(Number);
  const clue = (l) => (l.trim() === '0' ? [] : l.trim().split(' ').map(Number));
  return {
    width,
    height,
    rows: lines.slice(1, 1 + height).map(clue),
    cols: lines.slice(1 + height, 1 + height + width).map(clue),
  };
}

// Scratch buffers for the line solver, reused across calls (no allocation
// in the hot loop). Grown when a longer line or a longer clue shows up.
let SCRATCH = null;
function scratchFor(n, m) {
  if (!SCRATCH || SCRATCH.n < n || SCRATCH.m < m) {
    SCRATCH = {
      n,
      m,
      pref: new Uint8Array((m + 1) * (n + 1)),
      suff: new Uint8Array((m + 1) * (n + 1)),
      emptyPref: new Int32Array(n + 1),
      fillPref: new Int32Array(n + 1),
      diff: new Int32Array(n + 1),
      forced: new Int8Array(n),
    };
  }
  return SCRATCH;
}

/**
 * Solve one line exactly. The line's cells live in `grid` at
 * base + i * stride (i = 0..n-1); `blocks` is its clue. Returns the shared
 * `forced` buffer (forced[i] is FILLED / EMPTY for a cell the line forces,
 * 0 when it leaves it open; consume it before the next solveLine call), or
 * null when no placement fits the line.
 */
function solveLine(grid, base, stride, n, blocks) {
  const m = blocks.length;
  const S = scratchFor(n, m);
  const { pref, suff, emptyPref, fillPref, diff, forced } = S;
  const W = n + 1;

  // Prefix counts of known EMPTY / FILLED cells, for O(1) range tests.
  emptyPref[0] = 0;
  fillPref[0] = 0;
  for (let i = 0; i < n; i++) {
    const v = grid[base + i * stride];
    emptyPref[i + 1] = emptyPref[i] + (v === EMPTY ? 1 : 0);
    fillPref[i + 1] = fillPref[i] + (v === FILLED ? 1 : 0);
  }
  const noEmpty = (a, b) => emptyPref[b] - emptyPref[a] === 0;
  const noFill = (a, b) => fillPref[b] - fillPref[a] === 0;

  // pref[j][i]: the first j blocks fit inside the first i cells.
  for (let i = 0; i <= n; i++) pref[i] = noFill(0, i) ? 1 : 0;
  for (let j = 1; j <= m; j++) {
    const b = blocks[j - 1];
    const row = j * W;
    pref[row] = 0;
    for (let i = 1; i <= n; i++) {
      let ok = 0;
      // Cell i-1 stays empty; the first j blocks fit before it.
      if (grid[base + (i - 1) * stride] !== FILLED && pref[row + i - 1]) ok = 1;
      // Or block j-1 ends exactly at cell i-1.
      else if (i >= b && noEmpty(i - b, i)) {
        const s = i - b;
        if (s === 0) {
          if (j === 1) ok = 1;
        } else if (grid[base + (s - 1) * stride] !== FILLED && pref[(j - 1) * W + s - 1]) {
          ok = 1;
        }
      }
      pref[row + i] = ok;
    }
  }

  // suff[j][i]: blocks j..m-1 fit inside cells i..n-1.
  for (let i = 0; i <= n; i++) suff[m * W + i] = noFill(i, n) ? 1 : 0;
  for (let j = m - 1; j >= 0; j--) {
    const b = blocks[j];
    const row = j * W;
    suff[row + n] = 0;
    for (let i = n - 1; i >= 0; i--) {
      let ok = 0;
      // Cell i stays empty; blocks j.. fit after it.
      if (grid[base + i * stride] !== FILLED && suff[row + i + 1]) ok = 1;
      // Or block j starts exactly at cell i.
      else if (i + b <= n && noEmpty(i, i + b)) {
        const e = i + b;
        if (e === n) {
          if (j === m - 1) ok = 1;
        } else if (grid[base + e * stride] !== FILLED && suff[(j + 1) * W + e + 1]) {
          ok = 1;
        }
      }
      suff[row + i] = ok;
    }
  }

  if (!pref[m * W + n]) return null;

  // A cell can be filled when some block can cover it with a fitting
  // prefix before it (plus its separator) and suffix after it. Collected
  // through a difference array so marking a block costs O(1).
  diff.fill(0);
  for (let j = 0; j < m; j++) {
    const b = blocks[j];
    for (let s = 0; s + b <= n; s++) {
      const e = s + b;
      if (!noEmpty(s, e)) continue;
      const before = s === 0 ? j === 0 : grid[base + (s - 1) * stride] !== FILLED && pref[j * W + s - 1];
      if (!before) continue;
      const after = e === n ? j === m - 1 : grid[base + e * stride] !== FILLED && suff[(j + 1) * W + e + 1];
      if (!after) continue;
      diff[s]++;
      diff[e]--;
    }
  }

  let run = 0;
  for (let i = 0; i < n; i++) {
    run += diff[i];
    const canFill = run > 0;
    forced[i] = 0;
    if (grid[base + i * stride] !== UNKNOWN) continue;
    let canEmpty = 0;
    for (let j = 0; j <= m; j++) {
      if (pref[j * W + i] && suff[j * W + i + 1]) {
        canEmpty = 1;
        break;
      }
    }
    if (canFill && !canEmpty) forced[i] = FILLED;
    else if (canEmpty && !canFill) forced[i] = EMPTY;
    else if (!canFill && !canEmpty) return null;
  }
  return forced;
}

/**
 * Propagate line solving over the whole grid until nothing changes.
 * Returns 'solved', 'stuck' or 'contradiction'. Works in place on grid.
 * When `counted` is true the call spends from the work budgets.
 * `changedCell` is the index of the single cell that changed since this
 * grid was last at a fixpoint (-1 when every line is dirty, as on a fresh
 * grid): only its row and column start dirty, so a trial propagation
 * costs the cascade it actually causes, not a full sweep of every line.
 */
function propagate(puzzle, grid, counted, changedCell) {
  if (counted) {
    if (++propUsed > PROP_GLOBAL || ++propUsedPuzzle > PROP_PER_PUZZLE) throw new WorkExhausted();
  }
  const W = puzzle.width;
  const H = puzzle.height;
  const rowDirty = new Uint8Array(H);
  const colDirty = new Uint8Array(W);
  if (changedCell === undefined || changedCell < 0) {
    rowDirty.fill(1);
    colDirty.fill(1);
  } else {
    rowDirty[Math.floor(changedCell / W)] = 1;
    colDirty[changedCell % W] = 1;
  }
  let changed = true;
  while (changed) {
    changed = false;
    for (let y = 0; y < H; y++) {
      if (!rowDirty[y]) continue;
      rowDirty[y] = 0;
      const forced = solveLine(grid, y * W, 1, W, puzzle.rows[y]);
      if (forced === null) return 'contradiction';
      for (let x = 0; x < W; x++) {
        if (forced[x] !== 0 && grid[y * W + x] === UNKNOWN) {
          grid[y * W + x] = forced[x];
          colDirty[x] = 1;
          changed = true;
        }
      }
    }
    for (let x = 0; x < W; x++) {
      if (!colDirty[x]) continue;
      colDirty[x] = 0;
      const forced = solveLine(grid, x, W, H, puzzle.cols[x]);
      if (forced === null) return 'contradiction';
      for (let y = 0; y < H; y++) {
        if (forced[y] !== 0 && grid[y * W + x] === UNKNOWN) {
          grid[y * W + x] = forced[y];
          rowDirty[y] = 1;
          changed = true;
        }
      }
    }
  }
  for (let i = 0; i < W * H; i++) if (grid[i] === UNKNOWN) return 'stuck';
  return 'solved';
}

/**
 * One probing round: try every unknown cell both ways (deterministic
 * row-major order). A value that contradicts fixes the cell the other way.
 * Returns { fixed, solved, solution? }.
 */
function probeRound(puzzle, grid) {
  const W = puzzle.width;
  const H = puzzle.height;
  let fixed = 0;
  for (let i = 0; i < W * H; i++) {
    if (grid[i] !== UNKNOWN) continue;
    const trial = grid.slice();
    trial[i] = FILLED;
    const s1 = propagate(puzzle, trial, true, i);
    if (s1 === 'contradiction') {
      grid[i] = EMPTY;
      fixed++;
      const s = propagate(puzzle, grid, true, i);
      if (s === 'solved') return { fixed, solved: true };
      if (s === 'contradiction') return { fixed, solved: false };
      continue;
    }
    if (s1 === 'solved') return { fixed, solved: true, solution: trial };
    trial.set(grid);
    trial[i] = EMPTY;
    const s2 = propagate(puzzle, trial, true, i);
    if (s2 === 'contradiction') {
      grid[i] = FILLED;
      fixed++;
      const s = propagate(puzzle, grid, true, i);
      if (s === 'solved') return { fixed, solved: true };
      if (s === 'contradiction') return { fixed, solved: false };
      continue;
    }
    if (s2 === 'solved') return { fixed, solved: true, solution: trial };
  }
  return { fixed, solved: false };
}

/** Count unknown cells in a grid. */
function countUnknown(grid) {
  let n = 0;
  for (let i = 0; i < grid.length; i++) if (grid[i] === UNKNOWN) n++;
  return n;
}

/** Pick the unknown cell on the line (row or column) with the fewest unknowns. Deterministic. */
function pickBranchCell(puzzle, grid) {
  const W = puzzle.width;
  const H = puzzle.height;
  let bestCount = Infinity;
  let bestCell = -1;
  for (let y = 0; y < H; y++) {
    let count = 0;
    let first = -1;
    for (let x = 0; x < W; x++) {
      if (grid[y * W + x] === UNKNOWN) {
        count++;
        if (first < 0) first = y * W + x;
      }
    }
    if (count > 0 && count < bestCount) {
      bestCount = count;
      bestCell = first;
      if (count === 1) return bestCell;
    }
  }
  for (let x = 0; x < W; x++) {
    let count = 0;
    let first = -1;
    for (let y = 0; y < H; y++) {
      if (grid[y * W + x] === UNKNOWN) {
        count++;
        if (first < 0) first = y * W + x;
      }
    }
    if (count > 0 && count < bestCount) {
      bestCount = count;
      bestCell = first;
      if (count === 1) return bestCell;
    }
  }
  return bestCell;
}

/** Depth-first search with propagation at every node. Returns a solved grid or null. */
function search(puzzle, grid, budget) {
  const cell = pickBranchCell(puzzle, grid);
  if (cell < 0) return grid;
  for (const value of [FILLED, EMPTY]) {
    if (++nodesUsed > NODE_LIMIT || nodesUsed - searchBase > budget) return null;
    const copy = grid.slice();
    copy[cell] = value;
    const status = propagate(puzzle, copy, true, cell);
    if (status === 'solved') return copy;
    if (status === 'stuck') {
      const found = search(puzzle, copy, budget);
      if (found) return found;
    }
    if (nodesUsed > NODE_LIMIT || nodesUsed - searchBase > budget) return null;
  }
  return null;
}

/**
 * Solve one puzzle: propagate, probe (medium grids), then search.
 * Falls back to the propagated partial grid when a budget runs out.
 */
function solvePuzzle(puzzle) {
  propUsedPuzzle = 0;
  const W = puzzle.width;
  const H = puzzle.height;
  const grid = new Int8Array(W * H);
  // The search budget follows the grid size: a propagation on a large
  // grid costs several times a small one, and a 60+ grid that probing
  // cannot crack will not fall to a shallow search either, so a large grid
  // gets only a token search instead of the whole wall.
  const searchBudget = W * H <= 2600 ? 60000 : 300;
  try {
    const status = propagate(puzzle, grid, false);
    if (status === 'solved') return grid;
    if (status === 'contradiction') return grid;
    if (W * H <= PROBE_MAX_CELLS) {
      for (let round = 0; round < PROBE_ROUNDS_MEDIUM; round++) {
        const r = probeRound(puzzle, grid);
        if (r.solved) return r.solution ?? grid;
        if (r.fixed === 0) break;
        if (countUnknown(grid) <= DFS_UNKNOWN_THRESHOLD) {
          searchBase = nodesUsed;
          const found = search(puzzle, grid, searchBudget);
          if (found) return found;
        }
      }
    }
    searchBase = nodesUsed;
    return search(puzzle, grid, searchBudget) ?? grid;
  } catch (e) {
    if (e instanceof WorkExhausted) return grid;
    throw e;
  }
}

for (const id of readdirSync(INPUT).sort()) {
  const puzzle = parsePuzzle(readFileSync(join(INPUT, id, 'puzzle.txt'), 'utf8'));
  const grid = solvePuzzle(puzzle);
  const lines = [];
  for (let y = 0; y < puzzle.height; y++) {
    let row = '';
    for (let x = 0; x < puzzle.width; x++) {
      row += grid[y * puzzle.width + x] === FILLED ? '#' : '.';
    }
    lines.push(row);
  }
  mkdirSync(join(OUTPUT, id), { recursive: true });
  writeFileSync(join(OUTPUT, id, 'solution.txt'), lines.join('\n') + '\n');
}
