# Oscar64 vs Cazzillo graphics — measured 2026-12-29

Oscar64 flags: -O3 -n. Timing: CIA2 cycle counter, VICE warp, display on. ms = cycles / 985248 (PAL). Ratio > 1 means Cazzillo slower.

| primitive | reps | Cazzillo cycles/call | Oscar cycles/call | Cazzillo ms | Oscar ms | ratio |
|---|---:|---:|---:|---:|---:|---:|
| empty loop (overhead) | 10000 | 29 | 0 | 0.03 | 0.00 | 48543.50 |
| clear bitmap+cells | 20 | 107799 | 102122 | 109.41 | 103.65 | 1.06 |
| plot / bm_set | 2000 | 370 | 75 | 0.38 | 0.08 | 4.91 |
| rawplot / bm_set | 2000 | 320 | 75 | 0.32 | 0.08 | 4.24 |
| rawplot / bm_set variable xy | 2000 | 328 | 243 | 0.33 | 0.25 | 1.35 |
| unplot / bm_clr | 2000 | 302 | 72 | 0.31 | 0.07 | 4.17 |
| point / bm_get | 2000 | 346 | 83 | 0.35 | 0.08 | 4.18 |
| line horizontal 320 | 200 | 1723 | 11604 | 1.75 | 11.78 | 0.15 |
| line vertical 200 | 100 | 6578 | 7790 | 6.68 | 7.91 | 0.84 |
| line diagonal 320x200 | 20 | 34549 | 26660 | 35.07 | 27.06 | 1.30 |
| fill-rect 320x20 | 20 | 29879 | 24389 | 30.33 | 24.75 | 1.23 |
| fill-circle r=25 | 20 | 33256 | 54743 | 33.75 | 55.56 | 0.61 |
| fill-circle r=80 | 3 | 127562 | 194114 | 129.47 | 197.02 | 0.66 |
| text 21 chars | 50 | 17032 | 19910 | 17.29 | 20.21 | 0.86 |

Oscar unclipped extras (no Cazzillo equivalent): bmu_line horizontal 10926 cycles/call, bmu_line diagonal 25980, bmu_rect_fill 24217.

Plain C Bresenham diagonal compiled by Oscar64 without the gfx library (our code, not an Oscar primitive): 47348 cycles/call. Oscar bm_line generates its loop at runtime in a RAM buffer (self-modifying, unconditional in the library; -OM/selfmod only controls compiler SMC and is off here), which our ROM design excludes.

Circle outline and ellipse: Oscar n/a (no such primitive).

Scene bitmap diff excluding text band: 45 bytes, 60 pixels: horizontal line, vertical line and fill-rect byte-identical; diagonal 60 pixels (Bresenham tie-breaking, 30 each side); fill-circle bbox 0 pixels (same sqrt(r*r+r-dy*dy) r+1/2 rule both sides). Text band diff: 140 bytes, 497 pixels (different fonts by design).

Empty-loop row: Oscar optimised the loop away entirely (0 cycles); Cazzillo loop overhead is included in every row (about 26 cycles per iteration, under 4% except plot).

.prg size: Cazzillo 19294 bytes, Oscar 13169 bytes. Compile wall time: Cazzillo 15476 ms (deno + compiler), Oscar 19779 ms.
