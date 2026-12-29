# 100 deterministic fill-rects — measured 2026-12-29

Geometry/colour from index, identical both sides: x+=37 mod 240, y+=53 mod 140, w=20..79 (+7 mod 60), h=12..59 (+11 mod 48), pen colour 1..15 cycling. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+100 | clear+100 loop | cycles/rect (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo pen+fill-rect (cells coloured) | 2792 | 1763140 | 1762935 | 17629 |
| Oscar bm_rect_fill + cell colouring | 2007 | 1242586 | 1242120 | 12421 |
| Oscar bm_rect_fill bitmap only | 1695 | 944994 | 945107 | 9451 |

*loop column includes one clear; per-rect is loop/100, clear amortised over 100 rects.

Oscar bm_rect_fill + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar bm_rect_fill bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 716/1000 bytes.

Compile wall: Cazzillo 1463 ms, Oscar colour 1140 ms, Oscar bitmap 1070 ms (host shared, indicative only).

## Reading

Native fill-rect both sides (outline rect via four lines is a
different primitive and excluded as an indication). At equal
visual work Cazzillo loses both: +785 bytes (+39%) and 1.42x
cycles. Oscar bitmap-only is smaller and faster still.
Mean rect area ~49.5x35.5 = ~1757 px, so ~10 cycles/px
Cazzillo vs ~7.1 Oscar+cells, ~5.4 Oscar bitmap-only
(clear amortised included). Levers: on-screen unsigned fast
path in gfx-fill-rect (range analysis already proves these
coordinates; check why generic signed/clipped path remains),
span byte loop inner cost, cell-span colouring per row band.
