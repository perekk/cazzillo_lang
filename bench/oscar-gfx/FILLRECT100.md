# 100 deterministic fill-rects — measured 2026-12-29

Geometry/colour from index, identical both sides: x+=37 mod 240, y+=53 mod 140, w=20..79 (+7 mod 60), h=12..59 (+11 mod 48), colour var 1..15 cycling (unused, bitmap only). Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+100 | clear+100 loop | cycles/rect (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo fill-rect (bitmap only) | 2408 | 980752 | 980617 | 9806 |
| Oscar bm_rect_fill + cell colouring | 2007 | 1242276 | 1242195 | 12422 |
| Oscar bm_rect_fill bitmap only | 1695 | 944842 | 944984 | 9450 |

*loop column includes one clear; per-rect is loop/100, clear amortised over 100 rects.

Oscar bm_rect_fill + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 716/1000 bytes.
Oscar bm_rect_fill bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 834 ms, Oscar colour 762 ms, Oscar bitmap 714 ms (host shared, indicative only).
