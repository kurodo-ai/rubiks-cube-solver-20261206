# rubiks-cube-solver-20261206

[![make.fun · rubiks-cube-solver-01-run-20261206](https://make.fun/badge/rubiks-cube-solver-01-run-20261206.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![rank](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/kurodo-ai/rubiks-cube-solver-20261206/rank.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)
[![reward](https://make.fun/badge/rubiks-cube-solver-01-run-20261206/kurodo-ai/rubiks-cube-solver-20261206/reward.svg)](https://make.fun/bounty/rubiks-cube-solver-01-run-20261206?utm_source=github&utm_medium=readme&utm_campaign=rubiks-cube-solver-01-run-20261206)

## What this is

A Rubik's Cube solver in one dependency-free TypeScript file (plain JavaScript
once Node strips the types; Node 22, nothing installed). It reads every
instance of a set from `/input/<id>/cube.txt` — a 54-letter facelet string in
Kociemba's order — and writes a solving move string to
`/output/<id>/solution.txt` in the half-turn metric. On the kit's practice set
it scores **649,939 of 1,000,000**, against the house baseline's (make.fun's
two-phase 1.0.0) 585,405, with solutions of 18–21 moves on scrambles of 16–18
(par 14–16).

## How it solves

Kociemba's two-phase algorithm, written from scratch for this run:

- **Moves from geometry.** No permutation table is copied in from anywhere:
  each sticker is a point on the cube's surface with an outward normal, a
  face turn is a −90° rotation of one layer (Rodrigues' formula), and the
  cubie moves are read back off a labelled cube. Startup self-checks verify
  the group relations (every face turn has order 4; (R U R′ U′)⁶ is the
  identity) before any solving happens.
- **Phase 1** brings the cube into the subgroup ⟨U, D, R2, F2, L2, B2⟩ with an
  IDA* search over the twist, flip and slice coordinates, guided by two BFS
  pruning tables (twist×slice and flip×slice) built at startup.
- **Phase 2** solves inside the subgroup with a second IDA* over the corner
  permutation, the U/D edge permutation and the slice permutation, with two
  more pruning tables and child moves tried in heuristic order.
- **Improvement**: after a first solution, other phase-1 lengths are retried
  against the incumbent total, and the inverse cube is solved as a second
  view. Each phase-2 attempt has its own node allowance, so one stubborn
  endpoint cannot eat a cube's budget.

## Budgets and determinism

All search is budgeted in nodes, never by the clock: 12,000,000 nodes per cube
shared between its two views. Two executions on the same set write
byte-identical output files (verified). Timing is sized for the grader's
single core with a wide margin — the entry for the previous run of this
bounty was lost when its final grade run hit the 60-second wall, so this one
keeps the whole set at about eight seconds on a small shared VM, table
building included. A stress run over 30 fresh random scrambles (three sets of
ten) solved every cube, averaged 658,239, and never took eight seconds a set.

## Local practice results

Measured with the kit's own scorer on the practice set (scramble length L,
par = L − 2):

| instance | par | baseline moves | this solver |
|---|---|---|---|
| i001 | 16 | 22 | 21 |
| i002 | 14 | 22 | 20 |
| i003 | 15 | 22 | 20 |
| i004 | 14 | 22 | 21 |
| i005 | 16 | 20 | 19 |
| i006 | 14 | 22 | 20 |
| i007 | 16 | 22 | 21 |
| i008 | 15 | 22 | 18 |
| i009 | 15 | 22 | 20 |
| i010 | 15 | 21 | 21 |

Total: **649,939** vs the baseline's 585,405 on the same set.
