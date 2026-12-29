# 100 deterministic filled circles — measured 2026-12-29

Geometry/colour from index, identical both sides: cx=40..279 (+37 mod 240), cy=40..159 (+53 mod 120), r=8..37 (+7 mod 30), colour var 1..15 cycling (unused, bitmap only), all fully on-screen. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+100 | clear+100 loop | cycles/circle (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo fill-circle (bitmap only) | 2616 | 3148472 | 3148082 | 31481 |
| Oscar bm_circle_fill + cell colouring | 3795 | 8172225 | 8201871 | 82019 |
| Oscar bm_circle_fill bitmap only | 2853 | 5068325 | 5073410 | 50734 |

*loop column includes one clear; per-circle is loop/100, clear amortised over 100 circles.

Oscar bm_circle_fill + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 662/1000 bytes.
Oscar bm_circle_fill bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 4708 ms, Oscar colour 2515 ms, Oscar bitmap 1878 ms (host shared, indicative only).
