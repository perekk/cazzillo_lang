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

## Wrapper lever (Dario, 2026-12-30)

Profile first (`probe_profile.cazz`, CIA/VICE warp
PAL, 100 iterations, A/B alternating so the old
stamp plan cache missed as in the demo, generated
bodies alone by staging zp once and subtracting
staging): a 12x6 update was 10,828 cycles of which
the three generated bodies are 2,259 (grab 625,
restore 625, stamp OR 1,009); isolated wrappers
were restore 1,861, grab 1,033, stamp 3,730
(plan-hit stamp still 2,230), and in the
restore+grab+stamp sequence each op evicted the
single last-geometry ensure entry, adding about
648 cycles per call of slow ensure. The wrapper,
not the area, was the cost, as probe_small said.

Lever taken: naked staging cores in
`lib/c64-lores-smc.cazz`. The Cazzillo words stage
arguments in zp $10-$16 and call one void naked
core; it computes geometry, hash-validates the
slot against one 128-byte cache table
(valid/key/kdw/kdh planes, zeroed at first staging
because heap arrays are not zero-filled) and calls
the same generated body with the same pointers, or
bails to the previous Cazzillo wrapper as slow
path (slot miss/rebuild, outside domain, pure
fallback). Buffer/cache bases stay staged in zp
$0e/$0f/$1c/$1d behind a first-call flag. No plan
cache: naked geometry+ensure replaces it. Inline
wrappers rejected measured: static layout passed
$C000 in the profile probe. Two bugs found and
fixed on the way, both in the new core: domain
bail RTS popped the domain subroutine return and
continued out of domain; stamp buf computation
overwrote the screen pointer, so fast stamps
wrote to slot*640 instead of the screen (oracle
still passed because backgrounds restored; the
update probe's cold/set/out-of-domain sequence
exposed it).

Measured after (same probes):

| step | before | after |
|---|---:|---:|
| small 12x6 one even | 10,813 | 5,556 |
| small 12x6 one odd-X | 11,173 | 6,043 |
| four small grouped | 36,702 | 20,876 |
| frame four small+keys+bullet | 37,805 | 21,976 (1.12 fr) |
| frame two small+player+keys | 32,309 | 18,306 (0.93 fr) |
| frame even saucer+keys+bullet | 17,748 | 11,624 (0.59 fr) |
| frame odd saucer+keys+bullet | 18,405 | 12,416 (0.63 fr) |
| player frame | 11,897 | 7,890 |
| explosion update frame | 17,310 | 13,614 |
| one saucer odd alone | 17,312 | 11,321 |
| player alone | 10,806 | 6,789 |

Residual small wrapper is still 890-1,172 cycles
per call over the body (Cazzillo call ABI, staging
pokes, flag check, naked geometry/ensure);
bodies are now 41% of a small update. Demo prg
24,984 -> 25,985 B (+1,001: naked core plus slow
paths kept); including the library unused still
DCEs to the same 668 B as the pure glyph library,
and without `--allow-selfmod` the demo error row
is unchanged. Builds constant 15 demo / 9 small,
oracle screen+colour 1000/1000 in check_demo,
check_glyph_smc and check_lores.

`update-glyphs-smc bg spr x y` (name candidate
declared for Perekk) is the three phases in one
naked call, bail result per phase, slow word
completes only the remaining phases. Measured
(`probe_update.cazz`, cold/set/odd-size/out-of-
domain exercised, oracle 1000/1000): alternating
fixed position it is a wash (small 5,805 vs 5,695
three calls, big odd 11,558 vs 11,535); moving
small sprite it pays (6,046 vs 6,652). Demo not
switched to it pending the name decision.

Fusion restore+grab rejected with numbers: a
dual-destination generated body saves at most
12 cycles per overlap cell (36 vs 48) plus strip
calls for the non-overlap, about 180 cycles on a
moving 12x6 and 792 on a 24x12, for a new
generated op, slot-cache pressure and a wide
oracle surface (partial/total/no overlap, other
ship intact). Next lever if four small saucers
are wanted: frame four small is 1.12 frames, and
fusion plus update-word adoption is the measured
path under one frame.

## Update word adopted in demo (Elena, 2026-12-30)

Perekk adopted `update-glyphs-smc bg spr x y`.
Demo 215 switches saucer and player updates to
it; explosion keeps restore/grab/stamp because
its background grab is the 18-wide centre while
the boom sprite is 24 wide, so the update word
(sprite-size grab) is not the same operation.
Frame probe `one` also uses the word; fixed
position numbers move slightly against it
(even saucer frame 11,624 -> 12,143, odd
12,416 -> 12,911, player 7,890 -> 8,389),
consistent with Dario's fixed-position wash.
New separate `probe_ad.cazz` (probe_frame heap
plus SMC buffer is near $A000; adding the A/D
benches there hung VICE) measures saucer+player
both moving, keys+bullet included: even-X
19,930 and odd-X 19,940 cycles = 1.01 PAL
frames, over 19,656, so the A/D saucer pause
stays, declared. Oracle probe_ad/frame/small
screen+colour 1000/1000, builds constant 15.

## Demo anomalies: bullet trail, saucer jump (Olivia, 2026-12-30)

Two anomalies Perekk saw, both clear causes, both
fixed in the demo (no compiler or library change).

Saucer jump: `orbit-y` held 62 entries, not 64
(one 14 missing at index 33, one at the end; with
both restored every pair is equal and opposite
steps sum to 28). Steps 62 and 63 read past the
table into `star-col`, Y 1 and 3, so the right
saucer jumped to the top exactly when the two
were aligned at mid-screen (Y 14). Deterministic
repro: the old table in a probe reads
`orbit-y at 62` = 1, `at 63` = 3 in VICE; after
the fix a breakpoint sequence over 72 demo frames
shows `sy` [14, 14] through the aligned passage,
no jump. `check_demo.ts` now asserts both orbit
tables hold 64 entries, Y pairs even, opposite
sums 28.

Bullet trail: the bullet is two quadrants tall
and saved one cell. With odd `by` the quadrants
straddle two cells, so the lower quadrant (and
its yellow colour) was never restored: a trail
cell every other row. Repro probe with the old
logic over a star column: 4 leftover cells after
8 steps and a final erase. Fix: both cells are
saved, coloured and restored when `by` is odd
(erase runs before `by` moves, so its parity is
the drawn one). `baddr` is now incremental, set
at spawn (row 19) and stepped up one cell exactly
when `by` turns odd, instead of recomputing
`1024 + by/2*40 + bx/2` per frame, and the bullet
is poked as a solid left-half quadrant glyph
(97/123/126; `bx` is even by construction)
instead of two `plot` calls: the right half of
its cell is occluded for the frame and restored
exact with the rest, declared. The probes mirror
this bullet walking up at x 76, alternating
parity, and no longer redraw the scribble pattern
at the end, so the oracle sees the restored
pattern and a trail would fail it.

Measured (`check_demo.ts`, before = base e979487
probe with the old even-X constant-cell bullet,
after = walking bullet, both parities):

| frame | before | after |
|---|---:|---:|
| even-X saucer+keys+bullet | 11,907 | 11,496 |
| odd-X saucer+keys+bullet | 12,694 | 12,263 |
| player frame | 8,210 | 7,749 |
| explosion update | 13,518 | 13,125 |
| keys+bullet | 1,127 | 681 |
| A/D saucer+player even-X | 19,619 | 19,078 |
| A/D saucer+player odd-X | 19,627 | 19,084 |

Oracle screen+colour 1000/1000 in probe_frame,
probe_ad and probe_small, builds constant 15/15/9.
Demo prg 25,828 -> 26,054 B. A/D saucer+player
now measures under one PAL frame (19,084 <
19,656): the saucer pause while A/D is held could
be revisited, but the beam window, not just the
cycle count, decides that; not changed here.

Didactic refactor (Rosa): demo 215 has no peek/poke
left. Keyboard is library words in lib/c64.cazz:
key-down? KEY_A/KEY_D/KEY_SPACE (KEY_* are the
matrix codes, PA*8+PB, the location-197 numbering;
each scan restores $DC00 to $FF), which-key-code
(first pressed, 64 = none) and which-key (its
unshifted PETSCII, 0 = none/no PETSCII). Border
meter is border GREEN/RED. The bullet is
stamp-domino/restore-domino in lib/c64-lores.cazz
(set-cell-mask/save-cell/restore-cell/
stamp-cell-mask beside them), and its erase moved
into the behind-the-beam section: erasing at the
loop top, right after the draw and before any
wait, took it off screen before the beam reached
its row, so the bullet was effectively invisible.
The A/D pause is removed: saucer and player update
in the same iteration. Measured check_demo.ts
before (5883c6d) -> after: keys+bullet 686 ->
1,707 cycles (library words cost more than the
inline pokes, declared), A/D saucer+player+keys+
bullet 19,082 -> 20,002, just over one PAL frame
(19,656): while A/D is held that iteration spans
two frames when the saucer is high and one when
the beam anchor absorbs it, saucers keep moving,
player steps at half rate in the two-frame case.
Oracle screen+colour 1000/1000 in probe_frame,
probe_ad and probe_small, builds constant 15/15/9.
Demo prg 26,054 -> 26,432 B. DCE: example 213
(lores, no new words) 5,430 B and 53 (KEY_* from
the library now) 566 B, both unchanged.

Reduced saucers 18x10 (Ugo, Perekk redirect:
try smaller ships before wrapper work) +
invisible warm-up. Saucer shape/colours redrawn
18x10, orbit/hit/explosion centre adjusted;
probes probe_frame/probe_ad mirror the geometry.
New library words screen-off/screen-on in
lib/c64.cazz (DEN bit of $D011): demo hides the
display before the SMC warm stamps/grabs and
shows it once the scene is primed, so startup
generation is not visible; zero peek/poke in
demo stays. Measured check_demo.ts, 24x12
before -> 18x10 after: A/D saucer+player+keys+
bullet 20,095/20,102 -> 17,728/17,731 cycles
(0.90 PAL frame, under the 19,000 target);
one saucer+keys+bullet 12,491/13,284 ->
10,261/10,778; player frame 8,769 -> 8,818
(noise); keys+bullet 1,693 -> 1,701 (library
keyboard cost unchanged, not attacked here).
Oracle screen+colour 1000/1000 probe_frame,
probe_ad, probe_small. Demo prg 26,309 ->
26,166 B. Screenshot demo215_18x10.png (VICE
GUI): both saucers whole, border meter split.
Declared: explosion update builds one extra
SMC slot in probe_frame (16 vs 15) with the
new geometry; demo cadence claim is the A/D
frame measure, final flicker eye is Perekk's.

Wrapper optimisation (Valentina, Perekk: can the
wrapper be optimised?): profile showed staging
zp in update-glyphs-smc dominated by poke forms
the compiler did not lower: poke 16 arr !addr !<
and poke 17 [arr !addr shr 8] !< went through
the TOS pointer (~180 cycles each) because
compileByteExprToAccumulator had no !addr form.
Generic compiler lever: !addr low/high byte into
accumulator (pair slot load, scalar slot
immediate), so known-address poke is LDA/STA.
Measured A/D 18x10 17,728 -> 17,008, demo
26,166 -> 25,487 B before the domino lever.
Bullet domino: colour address computed once
(caddr) in stamp/restore-domino instead of
addr+54272 per access: keys+bullet 1,698 ->
1,570, A/D 18x10 16,880/16,889 (0.86 frame).
Rejected measured: inline key-down? +173
cycles keys+bullet, inline update-glyphs-smc
-10 cycles +310 B, domino change/at +153,
staged-init at load (compile did not close).
Large 24x12 variant (bench/wrapper-valentina,
demo+probe_ad from 3340f2f + screen-off/on
warm): A/D 19,702 with lever 1 alone, 19,282/
19,289 with domino caddr, under one PAL frame
19,656 with ~370 margin, oracle 1000/1000,
screenshot demo215_24x12.png both saucers
whole. Returning to large saucers is now a
visual choice, not a frame necessity; 18x10
keeps ~2,770 margin. Demo zero peek/poke stays.

## Elena: bullet trail + A/D cadence (2026-12-30)

Perekk screenshot: many persistent yellow bullet
dominoes; holding A/D slowed the saucers a
little (before: stopped). Two root causes.

Trail: the bullet was erased after the saucer
update, so a bullet crossing a saucer
destination rectangle was grabbed into the
saved background and fossilised on restore
after the saucer moved away. Fix: update-ship
waits below the bullet row too and erases the
bullet there, after a full frame shown, before
any background grab (saucer or player).

Cadence: the loop had no frame pacing. Still,
one iteration was work-speed (~0.55 frame);
A/D held, the player wait below row 48
stretched the period, so saucers slowed even
though work is 16,882 cycles. Beam windows of
saucer and player in sequence do not fit one
frame (probe A/D period 2.000 frames with the
old order). Fix: every iteration starts at
raster 90; player erase/grab there, saucer
behind the beam, player stamp after, bullet
last. probe_trail: period still 19,709 and
A/D 19,706 cycles/iteration over 50, both
1.003 PAL frames; oracle bad cells 0 after
long crossing sequence and final restore.

Keyboard IRQ hypothesis (Perekk): KERNAL IRQ
scans keyboard and queues buffer; held key
fills it (VICE -keybuf: buffer count 10) and
drives the same CIA lines key-down? reads.
New library words keyboard-irq-off/on (CIA1
mask $DC0D, jiffy/cursor stop declared); demo
switches it off, direct scan unaffected. IRQ
cost itself is not the period doubling: probe
period was 2 frames with no key held, from
beam-window scheduling. Correlation for
virtual sprites: their raster IRQ plus KERNAL
keyboard IRQ share the line; keyboard-irq-off
is the declared way to remove that jitter.

## Gabriele: player invisible while A/D held (2026-12-30)

Perekk: holding A/D the player ship disappears,
on release it returns, displaced. Root cause in
Elena's split player update: erase/grab at
raster 90 erased the player before the beam
reached its rows (raster 211..243), stamp after
the saucer landed after the beam had passed, so
while moving the player was never in screen
memory when its rows were shown. At the px edge
px=oldpx, no erase, visible again.

Reproduced with shoot215.py (VICE GUI Xvfb,
XTEST D/A alternating every 12 frames so px
never reaches the edge, 96 grabbed frames,
largest component in the player band): still
50/50 player-sized, moving 48/96, released
50/50. Fix: player updates whole
(update-glyphs-smc) after the saucer, bullet
still last; stamp lands before the beam reaches
row 211 or just after it next frame, next erase
a full period later. After: moving 96/96,
still/released 50/50, screenshot
demo215_player_after.png.

check_demo OK: trail bad 0, oracle screen and
colour 1000/1000, A/D work 16,882/16,890.
Period probe prints half-period (CIA total for
50 iterations divided by 100): still 9,775 and
A/D 9,897 printed, i.e. period 19,550 still /
19,794 A/D cycles, one PAL frame either way
(baseline e3ee7b5 prints the same still value).
