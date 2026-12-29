# 100 deterministic filled circles — measured 2026-12-29

Geometry/colour from index, identical both sides: cx=40..279 (+37 mod 240), cy=40..159 (+53 mod 120), r=8..37 (+7 mod 30), pen colour 1..15 cycling, all fully on-screen. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+100 | clear+100 loop | cycles/circle (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo pen+fill-circle (cells coloured) | 6394 | 3656699 | 3656837 | 36568 |
| Oscar bm_circle_fill + cell colouring | 3795 | 8172668 | 8201429 | 82014 |
| Oscar bm_circle_fill bitmap only | 2853 | 5068323 | 5073470 | 50735 |

*loop column includes one clear; per-circle is loop/100, clear amortised over 100 circles.

Oscar bm_circle_fill + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar bm_circle_fill bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 662/1000 bytes.

Compile wall: Cazzillo 3999 ms, Oscar colour 10767 ms, Oscar bitmap 5466 ms (host shared, indicative only).

## Reading

Same visual work (bitmap AND cells byte-identical):
Cazzillo wins speed big, loses size big.
36568 vs 82014 cycles/circle incl. amortised
clear (0.45x, -55%); subtracting the known
~107813-cycle clear, circle proper is about
35490 vs 80936. Even Oscar bitmap-only, colouring
no cells (662/1000 cells differ), is slower:
50735 cycles/circle (Cazzillo 0.72x). Average
r about 22.5, filled area about 1600 pixels.
Manual cell colouring costs Oscar +942 bytes and
about +31279 cycles/circle over bitmap-only: it
recomputes the half-width walk and recolours span
cells every row, where Cazzillo colours only the
widest row of each cell band inside the span core.

Size is the loss: 6394 vs 3795 bytes (+2599,
+68%), vs 2853 bitmap-only. Cazzillo bodies
(AFTER segments): gfx-fill-circle generic
(clipped/signed path) about 1789, gfx-fill-circle-
onscreen about 1408, gfx-hline about 735 (only
the generic path calls it), sqrt about 361 (only
generic/ellipse paths), gfx-span-bytes 229,
gfx-cell-span 88, hires-on 113, pen 67, memset
wrapper 29 + naked 31, trampolines about 73,
timing helpers store-long/cia about 614 (bench
only, both sides pay equivalents), draw100 410,
rest main/runtime about 365. Oscar colour build:
main (draw100+colour_cells+bm_circle_fill
inlined) 3403, startup 82, mul16/mul16by8/proxy
about 142, memset 28, trampolines 61, tables/data
about 40. Oscar bitmap-only main 2485.

## Levers, by frequency

1. Size: one fill-circle carries BOTH paths here
   even though every call is fully on-screen:
   generic signed/clipped 1789 + hline 735 + sqrt
   361 is about 2885 bytes paid for generality
   this program never executes. A provably-
   on-screen call-site specialisation, or splitting
   generic path behind a separate word/library so
   DCE can drop it, is the honest size lever; in
   the lander circles are rare, so bytes matter
   more than the already-winning cycles.
2. Speed is already won by the on-screen span
   core (band-widest cell colouring, incremental
   half walk, no sqrt/multiply per row). Next
   cycle lever if circles become hot: gfx-span-
   bytes inner loop, paid 2x per row pair, about
   45 rows/circle here.
3. pen 67-byte body once per circle is noise at
   this frequency next to 35k cycles/circle.
4. Do not chase Oscar bitmap-only size by dropping
   cell colour: that changes semantics (662/1000
   cells differ). The gap to close is dead
   generality, lever 1.
