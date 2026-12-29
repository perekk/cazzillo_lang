# Oscar64 vs Cazzillo graphics — measured 2026-12-29

Oscar64 flags: -O3 -n. Timing: CIA2 cycle counter, VICE warp, display on. ms = cycles / 985248 (PAL). Ratio > 1 means Cazzillo slower.

| primitive | reps | Cazzillo cycles/call | Oscar cycles/call | Cazzillo ms | Oscar ms | ratio |
|---|---:|---:|---:|---:|---:|---:|
| empty loop (overhead) | 10000 | 29 | 0 | 0.03 | 0.00 | 48496.17 |
| clear bitmap+cells | 20 | 107813 | 102046 | 109.43 | 103.57 | 1.06 |
| plot / bm_set | 2000 | 530 | 76 | 0.54 | 0.08 | 7.00 |
| rawplot / bm_set | 2000 | 362 | 76 | 0.37 | 0.08 | 4.78 |
| rawplot / bm_set variable xy | 2000 | 370 | 307 | 0.38 | 0.31 | 1.21 |
| unplot / bm_clr | 2000 | 365 | 72 | 0.37 | 0.07 | 5.06 |
| point / bm_get | 2000 | 401 | 83 | 0.41 | 0.08 | 4.83 |
| line horizontal 320 | 200 | 2909 | 11605 | 2.95 | 11.78 | 0.25 |
| line vertical 200 | 100 | 8045 | 7785 | 8.17 | 7.90 | 1.03 |
| line diagonal 320x200 | 20 | 71573 | 26655 | 72.64 | 27.05 | 2.69 |
| rect outline 300x180 | 50 | 22140 | 36226 | 22.47 | 36.77 | 0.61 |
| fill-rect 320x20 | 20 | 23346 | 24395 | 23.70 | 24.76 | 0.96 |
| fill-circle r=25 | 20 | 36594 | 54762 | 37.14 | 55.58 | 0.67 |
| fill-circle r=80 | 3 | 141930 | 194288 | 144.05 | 197.20 | 0.73 |
| text 21 chars | 50 | 19131 | 19948 | 19.42 | 20.25 | 0.96 |

Oscar unclipped extras (no Cazzillo equivalent): bmu_line horizontal 10926 cycles/call, bmu_line diagonal 26011, bmu_rect_fill 24192.

Plain C Bresenham diagonal compiled by Oscar64 without the gfx library (our code, not an Oscar primitive): 47358 cycles/call. Oscar bm_line generates its loop at runtime in a RAM buffer (self-modifying, unconditional in the library; -OM/selfmod only controls compiler SMC and is off here), which our ROM design excludes.

Circle outline and ellipse: Oscar n/a (no such primitive).

Scene bitmap diff excluding text band: 45 bytes, 60 pixels: horizontal line, vertical line, rect and fill-rect byte-identical; diagonal 60 pixels (Bresenham tie-breaking, 30 each side); fill-circle bbox 0 pixels (same sqrt(r*r+r-dy*dy) r+1/2 rule both sides). Text band diff: 140 bytes, 497 pixels (different fonts by design).

Empty-loop row: Oscar optimised the loop away entirely (0 cycles); Cazzillo loop overhead is included in every row (about 26 cycles per iteration, under 4% except plot).

.prg size: Cazzillo 18555 bytes, Oscar 13625 bytes. Compile wall time: Cazzillo 5874 ms (deno + compiler), Oscar 10803 ms.
