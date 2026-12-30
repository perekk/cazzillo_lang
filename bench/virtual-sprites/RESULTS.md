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
