# 100 deterministic rects — measured 2026-12-29

Geometry/colour from index, identical both sides: x+=37 mod 240, y+=53 mod 140, w=20..79 (+7 mod 60), h=12..59 (+11 mod 48), colour var 1..15 cycling (unused, bitmap only). Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+100 | clear+100 loop | cycles/rect (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo rect (bitmap only) | 3357 | 858532 | 858264 | 8583 |
| Oscar 4x bm_line + cell colouring | 4332 | 1262646 | 1262721 | 12627 |
| Oscar 4x bm_line bitmap only | 3493 | 1111591 | 1111970 | 11120 |

*loop column includes one clear; per-rect is loop/100, clear amortised over 100 rects.

Oscar 4x bm_line + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 672/1000 bytes.
Oscar 4x bm_line bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 1931 ms, Oscar colour 810 ms, Oscar bitmap 625 ms (host shared, indicative only).
