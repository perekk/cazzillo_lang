# 100 deterministic rects — measured 2026-12-29

Geometry/colour from index, identical both sides: x+=37 mod 240, y+=53 mod 140, w=20..79 (+7 mod 60), h=12..59 (+11 mod 48), pen colour 1..15 cycling. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+100 | clear+100 loop | cycles/rect (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo pen+rect (cells coloured) | 3872 | 988783 | 988793 | 9888 |
| Oscar 4x bm_line + cell colouring | 4332 | 1262860 | 1262787 | 12628 |
| Oscar 4x bm_line bitmap only | 3493 | 1111411 | 1111808 | 11118 |

*loop column includes one clear; per-rect is loop/100, clear amortised over 100 rects.

Oscar 4x bm_line + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar 4x bm_line bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 672/1000 bytes.

Compile wall: Cazzillo 1356 ms, Oscar colour 1724 ms, Oscar bitmap 1362 ms (host shared, indicative only).

## Reading (range analysis, Walter)

Interval analysis proves the rects on-screen and
prunes the clip tests in gfx-hline/gfx-vline:
4190 -> 3872 bytes, 1048309 -> 988783 cycles,
bitmap and cells byte-identical to Oscar colour.
