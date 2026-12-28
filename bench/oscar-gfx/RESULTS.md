# Oscar64 vs Cazzillo graphics — measured 2026-12-28

Oscar64 flags: -O3 -n. Timing: CIA2 cycle counter, VICE warp, display on. ms = cycles / 985248 (PAL). Ratio > 1 means Cazzillo slower.

| primitive | reps | Cazzillo cycles/call | Oscar cycles/call | Cazzillo ms | Oscar ms | ratio |
|---|---:|---:|---:|---:|---:|---:|
| empty loop (overhead) | 10000 | 29 | 0 | 0.03 | 0.00 | 48550.67 |
| clear bitmap+cells | 20 | 94762 | 102047 | 96.18 | 103.57 | 0.93 |
| plot / bm_set | 2000 | 447 | 76 | 0.45 | 0.08 | 5.90 |
| rawplot / bm_set | 2000 | 284 | 76 | 0.29 | 0.08 | 3.75 |
| rawplot / bm_set variable xy | 2000 | 293 | 278 | 0.30 | 0.28 | 1.05 |
| unplot / bm_clr | 2000 | 291 | 72 | 0.30 | 0.07 | 4.04 |
| point / bm_get | 2000 | 310 | 83 | 0.32 | 0.08 | 3.74 |
| line horizontal 320 | 200 | 4854 | 11604 | 4.93 | 11.78 | 0.42 |
| line vertical 200 | 100 | 11590 | 7784 | 11.76 | 7.90 | 1.49 |
| line diagonal 320x200 | 20 | 122393 | 26666 | 124.23 | 27.06 | 4.59 |
| rect outline 300x180 | 50 | 33286 | 36230 | 33.78 | 36.77 | 0.92 |
| fill-rect 320x20 | 20 | 34702 | 24400 | 35.22 | 24.77 | 1.42 |
| fill-circle r=25 | 20 | 271320 | 54767 | 275.38 | 55.59 | 4.95 |
| fill-circle r=80 | 3 | 922800 | 194145 | 936.62 | 197.05 | 4.75 |
| text 21 chars | 50 | 25056 | 19948 | 25.43 | 20.25 | 1.26 |

Oscar unclipped extras (no Cazzillo equivalent): bmu_line horizontal 10926 cycles/call, bmu_line diagonal 25992, bmu_rect_fill 24198.

Plain C Bresenham diagonal compiled by Oscar64 without the gfx library (our code, not an Oscar primitive): 47366 cycles/call. Oscar bm_line generates its loop at runtime in a RAM buffer (self-modifying, unconditional in the library; -OM/selfmod only controls compiler SMC and is off here), which our ROM design excludes.

Circle outline and ellipse: Oscar n/a (no such primitive).

Scene bitmap diff excluding text band: 45 bytes, 60 pixels: horizontal line, vertical line, rect and fill-rect byte-identical; diagonal 60 pixels (Bresenham tie-breaking, 30 each side); fill-circle bbox 0 pixels (same sqrt(r*r+r-dy*dy) r+1/2 rule both sides). Text band diff: 140 bytes, 497 pixels (different fonts by design).

Empty-loop row: Oscar optimised the loop away entirely (0 cycles); Cazzillo loop overhead is included in every row (about 26 cycles per iteration, under 4% except plot).

.prg size: Cazzillo 22524 bytes, Oscar 13625 bytes. Compile wall time: Cazzillo 810 ms (deno + compiler), Oscar 4994 ms.
