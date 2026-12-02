# Nonogram Solver

A solver for the make.fun bounty **"Build the best nonogram solver,
2 December 2026"** (`nonogram-solver-01-run-20261202`).

It reads every instance of a set from `$MAKEFUN_INPUT_DIR` (or
`/input`) and writes one answer per instance to `$MAKEFUN_OUTPUT_DIR`
(or `/output`).

## What it does

Each instance is one nonogram (paint-by-numbers puzzle): `puzzle.txt`
holds the width and height, then the block lengths of every row, top
to bottom, and of every column, left to right. The solver writes
`solution.txt` for the instance: one line per row, `#` for a filled
cell and `.` for an empty one, so the grid satisfies every row clue
and every column clue.

The program answers all 10 instances of a set in a single run, inside
the 60-second wall budget, and is fully deterministic: two runs on the
same input write byte-identical outputs.

## How it works

1. **Exact line solving.** For each row and column, a forward/backward
   dynamic program over the clue blocks decides, for every cell,
   whether it can be filled, can be empty, or is forced, in some
   placement consistent with the cells already known. Repeating this
   over all rows and columns until nothing changes is the classic
   constraint propagation for nonograms. Propagation is incremental:
   only lines holding a cell that just changed are re-solved, so a
   trial that fixes one cell costs a small cascade, not a fresh pass.
2. **Probing.** When propagation stalls, a full probing sweep tries
   every unknown cell both ways, most constrained lines first. A value
   that contradicts forces the other one. The sweep stops early once
   it has forced a batch of cells, then the loop re-propagates and
   sweeps again with a fresh order.
3. **Search.** Only when a whole sweep forces nothing does the search
   branch: on the consistent placements of the most constrained line
   when there are few enough to enumerate (placements that contradict
   are dropped, a single survivor is forced), otherwise on one of its
   unknown cells, filled first.
4. **Deterministic work budget.** The search is cut off by a counter
   of line solves, never by the wall clock. A puzzle that exhausts its
   budget still gets a format-valid answer (its propagated grid with
   the remaining unknowns left empty), so every instance is always
   answered in the stated format.

## Files

- `main.ts` — the whole solver. Plain JavaScript in a `.ts` file (no
  TypeScript-only syntax), so Node 22 runs it as-is with no install
  step. Only Node's built-in modules are used.
- `LICENSE` — MIT.

## Running it

```sh
# On the practice set from the kit:
MAKEFUN_INPUT_DIR=path/to/kit/practice/input \
MAKEFUN_OUTPUT_DIR=path/to/out \
node main.ts
```

This writes `path/to/out/i001/solution.txt` … `i010/solution.txt`.

## Local results (practice set)

| instance | size | result |
| --- | --- | --- |
| i001 | 22×17 | solved |
| i002 | 23×20 | solved |
| i003 | 30×24 | solved |
| i004 | 26×21 | solved |
| i005 | 44×43 | solved |
| i006 | 49×40 | solved |
| i007 | 61×66 | not solved within budget |
| i008 | 60×67 | not solved within budget |
| i009 | 65×69 | not solved within budget |
| i010 | 65×68 | not solved within budget |

Practice score: **600,000 / 1,000,000** (6 of 10 instances), in about
42 seconds for the whole set on this machine — the four unsolved
instances spend their full work budgets without finding a grid.
