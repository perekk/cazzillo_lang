# Oscar64 vs Cazzillo graphics — measured 2026-12-29

Oscar64 flags: -O3 -n. Timing: CIA2 cycle counter, VICE warp, display on. ms = cycles / 985248 (PAL). Ratio > 1 means Cazzillo slower.

| primitive | reps | Cazzillo cycles/call | Oscar cycles/call | Cazzillo ms | Oscar ms | ratio |
|---|---:|---:|---:|---:|---:|---:|
| empty loop (overhead) | 10000 | 29 | 0 | 0.03 | 0.00 | 48549.83 |
| clear bitmap+cells | 20 | 108386 | 102040 | 110.01 | 103.57 | 1.06 |
| plot / bm_set | 2000 | 502 | 76 | 0.51 | 0.08 | 6.64 |
| rawplot / bm_set | 2000 | 330 | 76 | 0.33 | 0.08 | 4.36 |
| rawplot / bm_set variable xy | 2000 | 338 | 307 | 0.34 | 0.31 | 1.10 |
| unplot / bm_clr | 2000 | 335 | 72 | 0.34 | 0.07 | 4.63 |
| point / bm_get | 2000 | 376 | 83 | 0.38 | 0.08 | 4.54 |
| line horizontal 320 | 200 | 3130 | 11604 | 3.18 | 11.78 | 0.27 |
| line vertical 200 | 100 | 8821 | 7787 | 8.95 | 7.90 | 1.13 |
| line diagonal 320x200 | 20 | 127196 | 26669 | 129.10 | 27.07 | 4.77 |
| rect outline 300x180 | 50 | 24891 | 36225 | 25.26 | 36.77 | 0.69 |
| fill-rect 320x20 | 20 | 26550 | 24373 | 26.95 | 24.74 | 1.09 |
| fill-circle r=25 | 20 | 187917 | 54776 | 190.73 | 55.60 | 3.43 |
| fill-circle r=80 | 3 | 662015 | 194176 | 671.93 | 197.08 | 3.41 |
| text 21 chars | 50 | 19901 | 19948 | 20.20 | 20.25 | 1.00 |

Oscar unclipped extras (no Cazzillo equivalent): bmu_line horizontal 10926 cycles/call, bmu_line diagonal 26010, bmu_rect_fill 24181.

Plain C Bresenham diagonal compiled by Oscar64 without the gfx library (our code, not an Oscar primitive): 47364 cycles/call. Oscar bm_line generates its loop at runtime in a RAM buffer (self-modifying, unconditional in the library; -OM/selfmod only controls compiler SMC and is off here), which our ROM design excludes.

Circle outline and ellipse: Oscar n/a (no such primitive).

Scene bitmap diff excluding text band: 45 bytes, 60 pixels: horizontal line, vertical line, rect and fill-rect byte-identical; diagonal 60 pixels (Bresenham tie-breaking, 30 each side); fill-circle bbox 0 pixels (same sqrt(r*r+r-dy*dy) r+1/2 rule both sides). Text band diff: 140 bytes, 497 pixels (different fonts by design).

Empty-loop row: Oscar optimised the loop away entirely (0 cycles); Cazzillo loop overhead is included in every row (about 26 cycles per iteration, under 4% except plot).

.prg size: Cazzillo 17564 bytes, Oscar 13625 bytes. Compile wall time: Cazzillo 3821 ms (deno + compiler), Oscar 17473 ms.
