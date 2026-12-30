# Virtual C64 sprites — measured results

Prototype on branch `gabriele-spr-virtual`, based on Fabio's local
`fef78f1` (not pushed) over pushed main `e1c795a`. No push.

## Design in one paragraph

The existing `spr-use` / `spr-move` / `spr-color` / `spr-on` /
`spr-off` / `spr-expand-x` / `spr-expand-y` / `spr-priority` words
take indices 0..31. With no `spr-commit` anywhere, indices 0..7 are
the explicit low level exactly as before (immediate register pokes).
Index 8..31, or any index after `spr-commit` has run, writes a
static 464-byte shadow table (32 instances; past 31 is a clear
`SPRITE OVER 31` stop). `spr-commit` once per frame — convention:
`wait-blank` first, then commit/logic in the blank — harvests the
last band's collisions, snapshots them for the query words, sorts
by VIC Y (starved instances first), assigns the 8 hardware channels
per raster band, programs first occupants directly and arms a
naked raster interrupt that reprograms a channel for its next
instance. More than 8 instances in one band rotate by flicker:
skipped instances age, age wins the next frame. The 32 instances
share the 16 existing frame slots at `$C800`; 32 distinct shapes
(runtime shape copying or a bigger frame area) are a separate
decision, not this step.

`wait-blank` waits for raster 251 PAL (visible bitmap ends at 250),
leaving about 7000 cycles to the first sprite line. `wait-frame`
keeps raster 0. Amiga `wait-vblank` is the same semantics under its
own name; unifying names is an open decision.

## Commit cycles

`run_bench.ts`: CIA2 chained timer, 200 commits, SEI excludes the
raster handler. Instances spread over bands so every channel is
reused (n=32 arms 24 reuse events). Quiet frame: no collisions,
order already sorted, every instance shown last frame — the common
game-loop case, and the one the state-byte fast paths optimise.

| n  | cycles/commit | prg bytes |
|----|---------------|-----------|
| 8  | 3658          | 8640      |
| 9  | 4066          | 8640      |
| 16 | 7852          | 8640      |
| 32 | 16712         | 8712      |

Against the ~7000-cycle blank: n=8/9 fit with room for logic,
n=16 slightly overruns the blank (the first reuse trigger is
later than the blank end, so this is not automatically fatal),
n=32 needs the commit started in the blank and finishing well
into the top border. The same commit in generated Cazzillo
measured 27000 cycles at n=8 before the naked core; the naked
commit core is declared in the library with that measurement.
Setters, adoption, installation and the wrapper stay ordinary
Cazzillo.

## Raster handler cost (static count)

Counted instruction by instruction from `gfx_vs_irq`, no
collisions, one event due, flags = on only:

- entry + raster check: ~26 cycles
- ack + collision read (zero): ~26
- event check: ~28
- unpack + channel map + X/Y/frame/colour/flags: ~137
- four shadow registers: ~80
- enable + next-event check + arm + RTI: ~91

Total about **390 cycles** for the first reprogrammed channel in
a band, about **260 cycles** for each extra channel on the same
line, plus about **260 cycles** when the band harvests nonzero
collisions (8-channel scan), plus IRQ latency and VIC DMA steal
not counted. At 63 cycles/line that is roughly 6 lines for the
first channel: an instance starting only the minimum 2 lines
after its channel frees can lose top rows, and several reuses on
one line lose more. Handler size 373 bytes including the bit
table.

## Program size / DCE

| program | bytes | note |
|---------|-------|------|
| graphics, no sprites (`nospr.cazz`) | 3621 | identical to pre-prototype baseline: zero DCE cost |
| example 210, low-level sprites, variable index | 6742 | baseline 5754; +988 because a variable index might be >= 8 at runtime, so shadow setters stay reachable |
| demo 216, virtual n=16 | 9540 | |
| commit bench | 8640–8712 | |

With literal indices 0..7 and no commit, the virtual code is
fully DCE'd (checked in the asm: one comment mention). The
declared cost case is `spr-` words with a variable index and no
commit: the compiler cannot prove the index stays under 8.

## Verification

- `tests/check_virtual_sprites.ts` — oracle in VICE warp: Y order,
  channel assignment computed independently in the checker,
  final-occupant registers at raster 240, per-virtual
  sprite-sprite collisions (instances 0/1 overlap), per-virtual
  background collision (instance 2 over a filled block), flicker
  rotation (12 in one band: masks `ff` then `f0f`, union all 12),
  `spr-virtual-off` returns the low level, `wait-blank` lands at
  raster 251–253. All passed.
- `tests/check_graphics.ts` — existing graphics/sprite suite,
  including `graphics_sprite_probe`: all passed.
- `tests/check_machine.ts` — `wait-frame`/`wait-raster` unchanged:
  all passed.
- Demo 216 compiles at n=8/9/16/32 changing only `n`; the game
  loop is identical.
- Screenshots `demo216_n9.png` (9 balls) and `demo216_n16.png`
  (16 balls): VICE GUI under Xvfb, captured with ffmpeg x11grab,
  display cropped. The monitor screenshot renders current channel
  registers only, so it cannot show a multiplexed frame; the GUI
  capture can, with tearing — the kept frames show all 9 / 16
  components.

Full gate not run: targeted verification only, declared.

## Declared limits

- Hardware priority is per channel: virtual priority order
  follows channel assignment, not virtual index.
- Expand-x/expand-y/priority are per virtual instance;
  multicolour (`$D01C`) is not virtualised — a low-level poke
  applies to whichever instance sits on the channel.
- Sprite-sprite collisions give one bit per channel, never the
  pair: an instance knows it hit something, not what. Background
  collisions are exact per instance.
- 32 instances share 16 frame slots; 32 distinct shapes are
  deferred.
- Tight reuse (next instance 2 lines after the channel frees)
  can lose top rows; see handler cost above.
- An instance whose VIC Y + height passes raster 251 is
  truncated by the next commit; Y sorting is by VIC Y byte, so
  instances wrapping past the bottom sort by the wrapped byte.
- Flicker fairness over count: a starved instance may displace
  one that would have fitted.
- Mixing levels: before the first commit, 0..7 poke registers
  and the first commit adopts that state; after commit, 0..7
  write the shadow and take effect at the next commit; direct
  pokes to `$D000-$D02F` fight the interrupt.
- zp `$50-$6F` is library state while virtual mode is on; do
  not poke there.

## Compiler bugs met (reported, workarounds declared in code)

1. Counted `while` with index in X: reads of the index in the
   body saw the stale zp copy (minimal repro writes zeros).
   Library counted loops use the `loop` macro.
2. A `def` name as bare operand inside a `loop` body does not
   expand. Flag literals in loops, declared.
3. `loop` macro nested inside a loop/if body does not expand
   correctly; reuse search was extracted to its own word in the
   pure version (now inside the naked core).
4. An `either` inside the `GfxColor` union clone generated
   operator slots (`V_<_0`) dasm rejects; `spr-color` delegates
   to a Number word.
5. Type-error diagnostics on the large graphics library can take
   minutes; iterating on an extracted standalone section turns
   them into seconds.

## 32 on screen at once (Katia follow-up)

Demo 217: 8 x 4 grid, exactly 8 per raster band,
rows 59 lines apart (x = 6 + col*38, y = row*59),
eight full-height 24x21 shapes cycling over the
32 instances (shared frame slots), colours 1..15.
First screenshot showed only 8 sprites, one row.
Root cause: the n=32 commit measured 16,712
cycles; started at wait-blank (raster 251) it ends
near raster 204 with the raster interrupt disabled
for its whole duration, so most reuse bands never
fire and the first occupants are programmed after
their lines have passed. No grid arrangement fixes
that: the commit itself is the bottleneck.

Fix, in the library: a cached plan. When a commit
shows every instance, its order/assignment/events/
first occupants are kept (state bit3); setters that
can change the plan — spr-move with a new Y,
spr-on/spr-off, spr-expand-y, a new instance,
adoption after virtual-off/text — set a dirty bit
(bit4). A clean commit reuses the plan and only
reprograms the first occupants; X, colour, frame,
expand-x and priority stay live because the
interrupt reads them from the record and first
occupants are reprogrammed every commit. Collision
harvest/snapshot still run before the fast path.
Flicker scenes never cache (not everyone shown),
so rotation is unchanged.

`run_bench.ts` now measures both: warm (scene
unchanged, cached plan) and cold (dirty bit set
directly each commit, full sort/assign):

| n  | warm cycles | cold cycles | prg bytes |
|----|-------------|-------------|-----------|
| 8  | 1788        | 3899        | 9445      |
| 9  | 1822        | 4307        | 9445      |
| 16 | 1824        | 8101        | 9445      |
| 32 | 1829        | 16780       | 9517      |

Warm commit is flat in n (8 first occupants) and
fits the ~7000-cycle blank with room for logic.
Sizes: no-sprite graphics still 3621 bytes (zero
DCE cost); example 210 grew 6742 -> 6941 and demo
216 9540 -> 9999 (dirty checks in the setters,
reachable with a variable index); demo 217 is
25,500 bytes, mostly the eight ASCII shape
definitions. Raster handler unchanged, 373 bytes.

Screenshots `demo217_static32.png` and
`demo217_moving32.png`, reproduced by
`shoot32.py` (VICE GUI under Xvfb, ffmpeg x11grab,
60 frames each, connected-component count): both
kept frames count **32 components, 8 per row**.
The moving variant drifts +-4 px sideways, one
step every 16 frames, updating one row per frame
in rotation. That staggering is forced by a second
measured limit: `spr-move` costs about 1113 cycles
(CIA-timed, 50 x 32 moves), so moving all 32 every
frame is about 35,600 cycles against a 19,656-cycle
PAL frame; commits slip to alternate frames and
bands are lost (16 of 32 in the best captured
frame). Eight moves per frame (~8900 cycles) fit.
Setter cost is the next lever if full 32-sprite
motion every frame is wanted.

Declared limit that remains: a scene whose Y (or
on/off, expand-y) changes every frame at n=32 pays
the cold commit, 16,780 cycles, which does not fit
the blank — demo 216's orbit at n=32 still cannot
show all 32. The cache covers static scenes and
X-only motion; Y motion at 32 needs a cheaper cold
commit (incremental assignment, or building the
plan during the frame and swapping it in the
blank), a separate step.

Expand-y occupancy was already in the scheduler:
height 42 ($2A) instead of 21 when the flag is set,
channel free at Y+42, reuse only from Y+44. Cost
from the asm: about 11-13 cycles per instance in
the cold commit only, 11 bytes; warm commits are
unaffected (expand-y changes dirty the plan, the
flag itself is read live). Kept, with a dedicated
oracle section: an expanded row at y=0 blocks
reuse by a row at y=40 (mask 0..7 only, $D017=ff)
and allows it at y=44 (all 16 assigned, every
channel used exactly twice). One behaviour the
probe exposed: newly touched instances age once
from their initial unassigned state and sort
starved-first on their first commit, which can
displace shown sprites for a frame or two before
ages settle; declared, not changed here.

Verification: `check_virtual_sprites.ts` green
including the expand-y section and flicker
rotation (phases swapped by the expand-y ages:
frame A f0f, frame B ff, union all 12);
`check_graphics.ts` and `check_machine.ts` green.
Full gate not run: targeted verification only,
declared.

## Auto-commit and the one-row frame (Zeno)

Perekk reported demo 216 pausing seconds and demo
217 collapsing to one row after a while. Measured
with instrumented probes (`probe216.cazz`,
`probe217.cazz`, raster logged per iteration,
VICE warp): demo 216's loop moved 16 balls after
wait-blank (moves done near raster 120) and only
then committed cold (done near raster 264), so
the reuse triggers were already past when armed
and only the first 8 occupants displayed; the
iteration period was 2 frames. Demo 217's warm
commit fit the blank, but 8 moves plus the reuse
handler overran into the next blank, so commits
also slipped to alternate frames — and on a
frame with no commit the reuse interrupt chain
was never re-armed, collapsing the display to
the first band. That alternate-frame collapse is
the pause/one-row symptom.

Fixes, in the library:

- Frame-sync hook: `wait-blank`/`wait-frame`
  (lib/c64.cazz) call a registered naked routine
  right after the wait. `spr-commit` registers
  the virtual-sprite auto-commit, so the loop
  needs no commit word; explicit `spr-commit`
  remains for the first commit and for control.
  No registration without virtual sprites:
  no-sprite graphics still 3621 bytes (DCE zero).
  Auto-commit runs every frame, dirty or not:
  it re-arms the reuse chain and harvests
  collisions. Cost is the commit itself (warm
  about 1829 cycles, cold more, table above).
- The raster handler re-arms its whole event
  chain for the next frame after the last event
  instead of stopping, so a commit that slips a
  frame repeats the bands with the same
  assignment instead of collapsing to one row.
- `spr-move` virtual path inlined (touch/flag,
  base index and state update once), same
  semantics.

Demos 216/217: one explicit `spr-commit` after
setup, loop is wait-blank + moves only. Probe
after fix: 216 commit done near raster 64 (was
264), all 16 events processed; 217 warm commit
done near raster 278, all 48 event bytes
processed. Iteration period is still 2 frames
at n=16 orbit / 32 grid (moves + handler +
commit over one PAL frame), declared: motion
steps at 25 Hz, display complete every frame.
Screenshot `demo217_autocommit.png` counts 32.
`check_virtual_sprites` (probe migrated to the
auto-commit convention), `check_graphics` and
`check_machine` green. Full gate not run.

## Pause investigation (Dario, base 854f47c)

Perekk route: `./cazz c64 run
examples/c64/217_C64_virtual_sprites_32.cazz
--allow-selfmod`. The flag is irrelevant for
217: prg byte-identical with and without
(md5 51a73f59d71e66d1dead445eed604243,
25,881 bytes). The route itself was the
suspect: `cazz run` launched `x64 -silent
file.prg`, the non-cycle-exact emulator with
whatever model the local VICE config defaults
to (NTSC on a fresh config), while every
library timing (wait-blank raster 251, reuse
triggers) is PAL. Run now launches
`x64sc -pal -model c64 -autostartprgmode 1
-autostart file.prg`.

Watchdog (`watchdog217.py`, GUI capture 25 fps,
20 s, x64sc PAL): component counts 8 in
341/500 captured frames, 32 in only 68, frozen
identical runs up to 1.6 s. That is capture
tearing plus host frame drops, not the
emulated frame: x11grab samples the window
mid-render, rows below the beam are not yet
drawn in the presented buffer, and demo 217
only changes x every 16 frames so identical
captures are expected. Frame-complete proof
is the instrumented probe: `probe217long.cazz`
2000 iterations warp PAL, event bytes 48/48
every iteration, commit done raster 270-290
in 1991/2000, 9 outliers to raster 0-20
(cold-ish commit, period 2 frames that step).
Phase border variant: main loop keeps running
(red wait-blank / green moves), no deadlock
in x64sc PAL. The trampoline indirect jump
was audited: after banking $36 it reads the
KERNAL ROM vector, correct as written.

Demo 216: orbit precomputed into 256-entry
tables (trig/division per ball per frame
removed). Moves-done raster still varies
6..305 over 120 probe frames: the cold commit
(Y changes every frame, flicker age reorder)
dominates and occasionally pushes the step to
2 frames. Declared limit, next lever is a
cheaper cold commit / incremental plan, not
demo arithmetic. `check_virtual_sprites`
green. Full gate not run.

## Pause investigation (Ilaria, base e3ee7b5)

Perekk still saw seconds-long pauses on the PAL
x64sc route in both 216 and 217: frozen screen,
8 sprites lit at random (216), one row lit
(217). Reproduced with a CIA2 chained-timer
probe (24-bit, no monitor breakpoints, which
distort raster timing): before the fix the
iteration period was median 60,632 cycles
(216, about 3 PAL frames) and 39,306 (217,
2 frames), with p90 1.62M and maxima 7.8M /
4.2M cycles in 200 iterations. That is the
pause: not a deadlock, a cascade. Logic ran
after wait-blank, in the same budget as the
reuse interrupts and the commit; when it
slipped past the blank, wait-blank waited a
whole extra frame, the commit armed a first
reuse trigger already in the past so every
reuse band was lost until the next frame
(only first occupants / one row showed), and
flicker-age reordering plus KERNAL keyboard
IRQ load made the next step likelier to slip
again.

Fix, root side: demos move during the visible
frame and wait-blank commits at the blank
(216 also precomputes the orbit phase step
instead of dividing per ball, 217 increments x
instead of multiplying per sprite, both turn
the keyboard IRQ off like demo 215 since they
read no keys); spr-move compares the index as
Byte so the hot setter leaves the classic
stack path; and the commit core recovers a
late commit: if the first reuse trigger is
already past in the visible frame it arms the
next raster line instead, so the handler
processes every due event at once rather than
losing the bands for a frame.

After, same timer probe, long run: 216 period
median 39,381 cycles (2 frames, 25 Hz steps),
p99 43,602, max 106,998 over 1,404 iterations;
217 median 19,694 (1 frame), 1,463/1,956 steps
at 1 frame and 491 at 2, max 85,200. No
seconds-long step. GUI watchdog x64sc PAL,
12 s at 25 fps capture: 216 max identical run
3 captured frames, 16 components in 116/300
frames (rest overlap/tearing/flicker); 217
32 components in 276/300, 24 in 24, max
identical run 10 captured frames (x only
changes every 16 PAL frames by design).
Sequences: `demo216_sequence.png`,
`demo217_sequence.png` (8 frames over 12 s).
`check_virtual_sprites` and `check_machine`
green; `check_graphics` timed out at 110 s
after the slot checks on this host, declared.
Full gate not run.

## Cold commit and demo 216 at 50 Hz (Mario, base e288c7f)

Profile first, CIA timer, demo 216 orbit loop,
200 steps, n=16: period 39,380 cycles/step
(2 PAL frames), logic+move 19,419 (logic alone
5,717, spr-move about 856-1,029 cycles/call
depending on Y change), cold commit in orbit
about 9,200 (orbit+commit minus logic+move),
warm commit 1,897, reuse handler about 2,220
per step (logic+move with interrupts on minus
off). All 16 instances assigned every frame,
8 reuse events. n=8/9 already stepped at one
frame; n=32 period averaged about 5.3 frames
with logic+move 36,880 and orbit commit about
25,249, so no single lever reaches 50 Hz there.

Levers, each measured and committed separately:

- spr-move virtual body split out of the either
  else branch (the condition fell to the classic
  stack path with the body inline), Byte
  parameters, record-address peek/poke:
  logic+move 19,419 -> 15,196, demo 216 prg
  10,554 -> 10,088 bytes.
- Plan validation on Y change: state bit4 is
  structural dirty (on/off, expand-y, count,
  adoption), bit5 is Y dirty. A complete cached
  plan with only Y changes is validated against
  the new Y values (per-channel predecessor end
  lines in the free-time area, triggers moved,
  out-of-order triggers re-sorted); a separation
  failure tries exchanging the remaining event
  suffixes of two channels, valid when both
  junctions fit; no swap fits, the full cold
  sort/assign runs. Simulation of the orbit:
  validation with repair falls back to cold on
  about 3% of steps at n=16. Orbit commit
  about 9,181 -> 5,049 cycles/step average.
- Naked spr-move core (declared, like the
  commit core and handler): the split Cazzillo
  body still measured about 600 cycles/call.
  Parameters staged in zp $63-$66, order and
  assigned pointers restored by the core, state
  dirty bits set under SEI with the interrupt
  flag restored. Logic+move 15,194 -> 11,782.
- Cheaper handler, harvest and snapshot:
  channel map stores record offsets, harvest
  skips channels with no collision bit, the
  handler skips shadow updates when the
  instance has no xmsb/expand/priority and the
  channel shadow bits are clear, and skips the
  enable write when already enabled; snapshot
  fast loop when the age update is a no-op.
- Record offsets in validation and warm apply,
  first occupants stored as record offsets,
  spr-move wrapper inline.

After, same CIA probes, 200 steps, period
distribution from raw timer timestamps:

| n  | avg cycles/step | median | 1-frame steps |
|----|-----------------|--------|---------------|
| 8  | 19,643          | 19,658 | 199/199       |
| 9  | 19,614          | 19,665 | 197/199       |
| 16 | 26,672          | 20,272 | 132/199       |
| 32 | 66,110          | 62,628 | 0/199         |

Demo 216 at its shipped n=16 steps at a median
of one PAL frame (50 Hz), with about a third of
steps still taking two frames when the moves
finish after raster 251: busy total is under
one frame (logic+move 11,654, validated commit
about 4,850, handler about 2,220), so the
residual is phase headroom, not total work.
The demo logic itself (angle multiply plus two
Number table reads, about 5,705 cycles/step)
is now the largest single block; an incremental
angle measured 2,244 cycles/step cheaper in a
probe and was not taken, as a demo-side change
rather than a library lever. At n=32 the median
step is about 3.2 frames: logic+move 22,731,
orbit commit about 17,076, handler 24 events;
50 Hz at n=32 needs cheaper logic and handler
invocations, not only a cheaper commit.

Sizes: demo 216 prg 11,648 bytes (10,554
before, +1,094 for validation, naked setter
and inline wrapper); graphics with no sprites
unchanged at 3,621 bytes (DCE zero).
check_virtual_sprites, check_machine and
check_graphics green; demos 215 (with
--allow-selfmod), 216, 217 and 218 compile;
screenshot demo216_mario.png counts 16
components. Full gate and golden refresh not
run: targeted verification only, declared.

## Incremental angle in demo 216 (Pietro, base f7ec6a9)

On 2026-12-31 Perekk accepted Mario's whole step:
plan validation with suffix-swap repair, the
declared naked spr-move core, inline spr-move,
the +1,094 demo bytes, stable channel assignment
while the validated plan holds, and the
incremental angle in demo 216.

The demo loop no longer computes t + i * step
per ball. The angle is a Byte starting at t and
advancing by the Byte step each ball, wrapping
mod 256, and t itself is a Byte incremented per
step: a_i = (t + i * step) mod 256 exactly, so
the orbit sequence is identical, no rounding
change. No new library word; the change is
demo-only. A Number version with explicit
band 255 measured logic+move 9,842 cycles/step
at n=16; the Byte wrap version measures 9,139,
so the Byte form is what shipped.

Same CIA harness as Mario (200 steps, period
distribution over 199 diffs), before/after:

| n  | avg before | avg after | median before | median after | 1-frame before | 1-frame after |
|----|-----------|-----------|---------------|--------------|----------------|---------------|
| 8  | 19,643    | 19,653    | 19,658        | 19,656       | 199/199        | 199/199       |
| 9  | 19,614    | 19,614    | 19,665        | 19,663       | 197/199        | 199/199       |
| 16 | 26,672    | 20,055    | 20,272        | 19,671       | 132/199        | 195/199       |
| 32 | 66,110    | 58,507    | 62,628        | 58,929       | 0/199          | 0/199         |

At n=16 the remaining distribution is 4 steps
in two frames and none in three (before: 63 in
two, 4 in three): the shipped demo now steps at
50 Hz on 98% of steps. At n=32 the distribution
is 53 steps in two frames, 98 in three, 38 in
four, 10 in five; 50 Hz there still needs
cheaper logic and handler invocations, as
declared by Mario. Baseline rerun before the
change reproduced Mario's numbers within one
step of phase jitter (n=16: 131/64/4).

Profile slots at n=16, cycles/step: logic+move
11,654 -> 9,139, logic alone 5,705 -> 3,228
(the angle multiply and Number reads were the
largest single block; Mario's probe estimate
was 2,244 saved, measured 2,477 on logic).
Demo 216 prg 11,648 -> 11,524 bytes (-124).

Verification: demo 216 compiles, screenshot
demo216_pietro.png counts 16 components;
check_virtual_sprites green; demos 217 and 218
compile. Full gate and golden refresh not run:
targeted verification only, declared.
Integration with the parallel trampoline/x86
work and the push decision come after this
report.
