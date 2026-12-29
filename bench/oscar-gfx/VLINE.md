# 320 deterministic vertical lines — measured 2026-12-29

Geometry/colour from index, identical both sides: x+=37 mod 320, y+=53 mod 120, h=40..79 (+11 mod 40), bitmap only. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+320 | clear+320 loop | cycles/line (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo line vertical (bitmap only) | 4570 | 1052209 | 1052020 | 3288 |
| Cazzillo rawline vertical (bitmap only) | 4413 | 1017384 | 1017531 | 3180 |
| Oscar bm_line bitmap only | 2617 | 1083367 | 1083415 | 3386 |

*loop column includes one clear; per-line is loop/320, clear amortised over 320 lines.

Cazzillo rawline vertical (bitmap only) vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar bm_line bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 4936 ms, Oscar bitmap 1135 ms (host shared, indicative only).
