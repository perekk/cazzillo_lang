# 320 deterministic vertical lines — measured 2026-12-29

Geometry/colour from index, identical both sides: x+=37 mod 320, y+=53 mod 120, h=40..79 (+11 mod 40), bitmap only. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+320 | clear+320 loop | cycles/line (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo line vertical (bitmap only) | 4566 | 1052204 | 1052573 | 3289 |
| Cazzillo rawline vertical (bitmap only) | 4409 | 1017384 | 1017114 | 3178 |
| Oscar bm_line bitmap only | 2617 | 1083205 | 1083432 | 3386 |

*loop column includes one clear; per-line is loop/320, clear amortised over 320 lines.

Cazzillo rawline vertical (bitmap only) vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar bm_line bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 20048 ms, Oscar bitmap 1490 ms (host shared, indicative only).

Before (per-pixel rawvline, duplicated vline loop):
line 4691 B / 1147462 loop cycles, rawline 4301 B / 2331350,
Oscar 2617 B / 1083361. After sharing the band-unrolled
column helper (fixed mask, advancing pointer, +313 cell
step): line -125 B / -8.3% cycles, rawline +108 B /
-56.4% cycles; both now below Oscar cycles, bytes still
higher (diagonal cores included in both programs).
