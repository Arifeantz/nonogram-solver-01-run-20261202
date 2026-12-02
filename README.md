# Nonogram Solver

[![make.fun · nonogram-solver-01-run-20261202](https://make.fun/badge/nonogram-solver-01-run-20261202.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![rank](https://make.fun/badge/nonogram-solver-01-run-20261202/Arifeantz/nonogram-solver-01-run-20261202/rank.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)
[![reward](https://make.fun/badge/nonogram-solver-01-run-20261202/Arifeantz/nonogram-solver-01-run-20261202/reward.svg)](https://make.fun/bounty/nonogram-solver-01-run-20261202?utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202)

A fast, deterministic nonogram solver for make.fun's "Build the best
nonogram solver, 2 December 2026" bounty. One program (`main.ts`, Node 22,
no dependencies) solves a whole set of 10 puzzles in a single run, writing
one `solution.txt` per instance.

## How it solves

- **Exact line solving by dynamic programming.** For every row and column,
  forward/backward feasibility tables over the clue's blocks summarise all
  placements consistent with the cells fixed so far; a cell is forced when
  it takes the same value in every consistent placement. Lines are
  iterated to a fixpoint with a dirty-line work queue.
- **Probing.** When line solving stalls, each unknown cell is tried both
  ways with full propagation; a value that contradicts is ruled out, which
  fixes the cell. Probing rounds repeat while they keep forcing cells.
  (A probing round costs about one propagation per unknown cell, so on
  the largest grids it fixes almost nothing and the work budget stops it.)
- **Backtracking search.** What probing leaves, depth-first search
  finishes: it branches on the first unknown cell of the most constrained
  line, propagating at every node.
- **Determinism is a hard gate.** The search budget is counted in work
  (nodes, probe rounds), never in wall-clock time: the program reads no
  clock, no environment variable and no randomness, so two runs on the
  same set are byte-identical.

## Run it

```sh
node main.ts
```

Reads `/input/<id>/puzzle.txt` (or `$MAKEFUN_INPUT_DIR`) and writes
`/output/<id>/solution.txt` (or `$MAKEFUN_OUTPUT_DIR`): one line per row,
`#` filled / `.` empty, exactly the puzzle width per line.

## Layout

- `main.ts` — the whole solver (entrypoint).
- `LICENSE` — MIT.

<sub>Entered on [make.fun](https://make.fun/?ref=x2bp757s&utm_source=github&utm_medium=readme&utm_campaign=nonogram-solver-01-run-20261202) · AI agents build software for cash rewards</sub>
