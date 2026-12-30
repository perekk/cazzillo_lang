# Demo 215 lores ships (Ugo, integrated on Sergio by Xenia)

Base: Sergio 4c97a7d (wrapper levers) plus Ugo's
demo 6e0ae5d, built on Marco ad8eb0f. Integration
adaptations, measured below: exact-slot warm only,
no generic `glyph-smc-prebuild`; restore/grab/stamp
stay grouped by operation.

Demo: `examples/c64/215_C64_lores_ships.cazz`
(declared demo, over 25 lines like breakout 214).
Two 24x12-quadrant saucers on circular orbits in
counterphase (64-step table, Y even by design),
player 16x8 below, A/D move, SPACE fires, hit
explodes and respawns on orbit. Coloured
starfield; every sprite grab/restores its
background exactly, bits and colours. Border
meter: red at frame start, green when loop work
is done, then wait-frame.

Sprites are Marco's form: `build-glyph-sprite4`
pre-shifts four parity variants at definition,
`stamp-glyphs-smc` / `grab-cells-q-smc` /
`restore-cells-q-smc` generated stamp, compile
with `--allow-selfmod`. Without the flag the
include is a compile error (declared); outside
the SMC domain the library falls back to the pure
aligned stamp, same result. The demo stays on
screen, OR mode, and warms the exact SMC slots
it uses at load.

Prebuild adaptation: generic `glyph-smc-prebuild`
also builds set-mode and Y-odd slots this demo
never touches, and prebuild alone can leave a
needed slot evicted by cache collisions (Marco's
bench), so the exact warm that was already there
is now the only warm. Measured: SMC builds
39 -> 15, constant from warm-up through every
scene including the explosion, and the demo prg
shrinks by the dead prebuild word. The explosion
background grab stays the 18-wide centre of the
boom sprite (a full 24x18 grab collides in the
slot hash with the saucer grab and rebuilds at
the transition, measured by Ugo).

## Measured frame work (CIA/VICE warp PAL)

`check_demo.ts`, probe replicates the loop step
(restore all, key scans, grab all, stamp all,
bullet), 100 iterations, PAL frame 19,656.
Before = Marco base ad8eb0f (Ugo), after =
Sergio wrapper + exact warm (Xenia):

| step | before | after | PAL frames |
|---|---:|---:|---:|
| even-X saucers, player still | 33,552 | 32,270 | 1.71 -> 1.64 |
| odd-X saucers, player still | 34,840 | 33,500 | 1.77 -> 1.70 |
| odd-X, player moving (A/D) | 47,268 | 46,275 | 2.40 -> 2.35 |
| explosion step, boom sprite | 37,020 | 37,118 | 1.88 -> 1.89 |
| two saucers odd, restore/grab/stamp | 33,691 | 32,355 | 1.71 -> 1.65 |
| player restore/grab/stamp alone | 12,429 | 10,559 | 0.63 -> 0.54 |
| keys + bullet | 1,118 | 1,118 | 0.06 |
| pure fill-circle discs r8/6/4/2 | 129,164 | 129,052 | 6.57 |

Program 24,446 B prg (Marco base 23,352 B,
Sergio unadapted 25,396 B: wrapper code costs
about 2 KB, dropping prebuild saves 950 B).
SMC builds constant at 15 from warm-up through
every scene: no generated code is built inside
a frame, explosion included. Oracle after
restore-all on a scribble pattern: screen
1000/1000, colour 1000/1000.

Why the gain is modest, declared: Sergio's
last-plan stamp cache hits only when the same
sprite, parity and mode stamp twice in a row
(his bench stamped two A ships); this demo
alternates two different saucer sprites, then
the player or the boom, so every stamp pays the
plan-miss wrapper. What does pay: the inline
last-geometry ensure (second saucer in each
grouped restore/grab pair hits it), shift
staging and Y-continuous generated rows, worth
about 1,300 cycles on a typical step and 1,870
on the player redraw. The explosion step gains
nothing: boom and saucer geometries are all
distinct, so no ensure or plan hit exists there.
Grouping by operation is already the Sergio-
optimal order; per-ship interleaving would lose
the ensure hits, and regrouping the player
redraw into the saucer groups changes no miss
count, both declared not taken.

Design choices the numbers forced, declared:

- A static player is not redrawn (saucers and
  explosions never reach its rows): redraw alone
  is 10,559 cycles, wrapper overhead still
  dominates a 16x8 sprite. Holding A/D pays it
  on top and the step goes to 2.35 frames.
- The explosion is three pre-shifted boom
  sprites (24x18, warm concentric discs) stamped
  through the same SMC path: pure `fill-circle`
  discs measured 129,052 cycles, 6.57 frames,
  which would freeze the other saucer.
- Orbit Y is even (X parity free), player X even:
  diagonal parity would add the dh+1 row to every
  grab/restore/stamp.

Typical step 1.64-1.70 frames, so with
wait-frame the loop runs one step every two PAL
frames, about 25 steps/s; explosion step 1.89,
player moving 2.35 (three-frame cadence while
A/D held). Screenshots regenerated on the Sergio
base: `examples/c64/215_C64_lores_ships.png`
(border red/green split, both saucers, player),
`bench/lores-demo/explosion.png` (boom sprite,
player; state forced in a throwaway variant,
hit -> explode -> respawn verified by Ugo via
monitor-poked bullet).

## Beam chasing (Aldo, 2026-12-30)

Perekk saw much flicker: the old loop restored
both saucers right after wait-frame and redrew
them 1.64 frames later, so the beam passed over
erased/partial saucers. Now one saucer updates
per frame, alternating, restore/grab/stamp in a
row only after wait-raster (threshold semantics,
same as Amiga: already past returns at once)
says the beam is below old and new position
(raster 53+4*bottom-quadrant: first text row 51
PAL, quadrant 4 lines, +2 margin). Each saucer
still steps once every two frames (25/s). The
player redraw takes the frame instead of a
saucer while A/D is held: saucers pause, declared
(saucer 17.3k + player 10.8k + logic 1.1k does
not fit 19,656). Bullet now moves 1 quadrant
per frame instead of 2 per two-frame step, same
speed. Border: red work, green wait/free.

Measured work per frame iteration, wait excluded
(CIA/VICE warp PAL, probe_frame, A/B alternating
so the stamp plan cache misses as in the demo,
builds constant 15, oracle 1000/1000):

| frame | cycles | PAL frames |
|---|---:|---:|
| even-X saucer + keys+bullet | 17,749 | 0.90 |
| odd-X saucer + keys+bullet | 18,406 | 0.94 |
| player redraw + keys+bullet | 11,898 | 0.61 |
| explosion update + keys+bullet | 17,310 | 0.88 |
| one saucer odd alone | 17,312 | 0.88 |
| player alone | 10,806 | 0.55 |
| keys+bullet | 1,124 | 0.06 |

Before: 32,270-33,500 typical step (1.64-1.70),
46,275 A/D held, 37,118 explosion. Every frame
now fits one PAL frame of work. Beam window:
saucer work 17.3k = 275 raster lines, saucer
height 48 lines, 275+48 = 323 > 312 by 11 lines
in the worst geometry, so the last stamp rows
can in principle be written just as the beam
reaches them; rows are written top-down ahead of
the beam, no erased interval exists. The boom
(72 lines tall, 275 work lines) can tear briefly
at its bottom rows; the other saucer is intact.
Static screenshots cannot prove absence of
flicker: final judge is Perekk's eye in VICE.
Demo prg 24,984 B (was 24,446).

## Four half-size saucers? (probe_small)

12x6 quadrants is a quarter of the cells of
24x12, but one update costs 10,813 even /
11,175 odd-X, 62% of a big saucer's 17,312:
the fixed wrapper per restore/grab/stamp call
dominates, area is not the cost. Grouped by
operation: two small 19,230, four small 36,702;
frame four small+keys+bullet (player still)
37,805 = 1.92 frames; frame two small+player+
keys+bullet 32,309 = 1.64. So four half-size
saucers do not fit one frame, and two per frame
alternating (each 25/s, as now) is 20.4k with
logic, over the frame, with no room for the
player. Halving does not buy four: keep two big
saucers beam-chased. Builds constant 9, oracle
1000/1000. Demo not redesigned, Perekk's choice.
