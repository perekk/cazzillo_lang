# 100 deterministic 48x32 blits + 100 grabs — measured 2026-12-29

Positions identical both sides: x+=37 mod 240, y+=53 mod 140, 48x32 packed pattern, set/copy mode, bitmap only. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n. Asymmetry declared: Oscar bm_bitblit generates its loop code at runtime unconditionally (BLIT_CODE); Cazzillo blit/grab are pure compiled code and clip; Oscar side is unclipped bmu_bitblit (positions on screen; clipped bm_bitblit smeared a single test blit in this build).

| program | .prg bytes | total hires+clear+100 blit | clear+100 blit | 100 grab | cycles/blit* | cycles/grab |
|---|---:|---:|---:|---:|---:|---:|
| Cazzillo blit/grab pure | 6408 | 8191663 | 8191505 | 11047448 | 81915 | 110474 |
| Oscar bm_bitblit (runtime-generated loop) | 3820 | 1774658 | 1774110 | 1467349 | 17741 | 14673 |

*blit column includes one clear, amortised over 100 blits.

Oscar bm_bitblit (runtime-generated loop) vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 5474 ms, Oscar bitmap 3389 ms (host shared, indicative only).
