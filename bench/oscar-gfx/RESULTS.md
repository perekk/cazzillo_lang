# Oscar64 vs Cazzillo graphics — measured 2026-12-29

Oscar64 flags: -O3 -n. Timing: CIA2 cycle counter, VICE warp, display on. ms = cycles / 985248 (PAL). Ratio > 1 means Cazzillo slower.

| primitive | reps | Cazzillo cycles/call | Oscar cycles/call | Cazzillo ms | Oscar ms | ratio |
|---|---:|---:|---:|---:|---:|---:|
| empty loop (overhead) | 10000 | 29 | 0 | 0.03 | 0.00 | 48593.50 |
| clear bitmap+cells | 20 | 108380 | 102045 | 110.00 | 103.57 | 1.06 |
| plot / bm_set | 2000 | 530 | 75 | 0.54 | 0.08 | 7.03 |
| rawplot / bm_set | 2000 | 362 | 75 | 0.37 | 0.08 | 4.80 |
| rawplot / bm_set variable xy | 2000 | 371 | 281 | 0.38 | 0.29 | 1.32 |
| unplot / bm_clr | 2000 | 365 | 72 | 0.37 | 0.07 | 5.05 |
| point / bm_get | 2000 | 401 | 83 | 0.41 | 0.08 | 4.84 |
| line horizontal 320 | 200 | 2910 | 11604 | 2.95 | 11.78 | 0.25 |
| line vertical 200 | 100 | 8024 | 7789 | 8.14 | 7.91 | 1.03 |
| line diagonal 320x200 | 20 | 71558 | 26675 | 72.63 | 27.07 | 2.68 |
| rect outline 300x180 | 50 | 22103 | 36229 | 22.43 | 36.77 | 0.61 |
| fill-rect 320x20 | 20 | 23337 | 24368 | 23.69 | 24.73 | 0.96 |
| fill-circle r=25 | 20 | 36570 | 54781 | 37.12 | 55.60 | 0.67 |
| fill-circle r=80 | 3 | 141639 | 194107 | 143.76 | 197.01 | 0.73 |
| text 21 chars | 50 | 19146 | 19948 | 19.43 | 20.25 | 0.96 |

Oscar unclipped extras (no Cazzillo equivalent): bmu_line horizontal 10926 cycles/call, bmu_line diagonal 26002, bmu_rect_fill 24192.

Plain C Bresenham diagonal compiled by Oscar64 without the gfx library (our code, not an Oscar primitive): 47363 cycles/call. Oscar bm_line generates its loop at runtime in a RAM buffer (self-modifying, unconditional in the library; -OM/selfmod only controls compiler SMC and is off here), which our ROM design excludes.

Circle outline and ellipse: Oscar n/a (no such primitive).

Scene bitmap diff excluding text band: 45 bytes, 60 pixels: horizontal line, vertical line, rect and fill-rect byte-identical; diagonal 60 pixels (Bresenham tie-breaking, 30 each side); fill-circle bbox 0 pixels (same sqrt(r*r+r-dy*dy) r+1/2 rule both sides). Text band diff: 140 bytes, 497 pixels (different fonts by design).

Empty-loop row: Oscar optimised the loop away entirely (0 cycles); Cazzillo loop overhead is included in every row (about 26 cycles per iteration, under 4% except plot).

.prg size: Cazzillo 19589 bytes, Oscar 13625 bytes. Compile wall time: Cazzillo 787 ms (deno + compiler), Oscar 5264 ms.
