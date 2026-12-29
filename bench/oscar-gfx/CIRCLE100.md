# 100 deterministic filled circles — measured 2026-12-29

Geometry/colour from index, identical both sides: cx=40..279 (+37 mod 240), cy=40..159 (+53 mod 120), r=8..37 (+7 mod 30), pen colour 1..15 cycling, all fully on-screen. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+100 | clear+100 loop | cycles/circle (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo pen+fill-circle (cells coloured) | 3317 | 3440692 | 3440279 | 34403 |
| Oscar bm_circle_fill + cell colouring | 3795 | 8172660 | 8201603 | 82016 |
| Oscar bm_circle_fill bitmap only | 2853 | 5068503 | 5073327 | 50733 |

*loop column includes one clear; per-circle is loop/100, clear amortised over 100 circles.

Oscar bm_circle_fill + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar bm_circle_fill bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 662/1000 bytes.

Compile wall: Cazzillo 1362 ms, Oscar colour 2836 ms, Oscar bitmap 1595 ms (host shared, indicative only).

## Reading (range analysis, Walter)

Compile-time interval analysis proves every call
fully on-screen (cx 40..279, cy 40..159, r 8..37),
so the generic signed/clipped path, gfx-hline and
sqrt are dead and DCE drops them: 6394 -> 3317
bytes, now below Oscar colour 3795 while still
colouring cells, and 3656699 -> 3440692 cycles.
Bitmap and cells byte-identical to Oscar colour.
