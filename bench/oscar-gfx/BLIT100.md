# 100 deterministic 48x32 blits + 100 grabs — measured 2026-12-29

Positions identical both sides: x+=37 mod 240, y+=53 mod 140, 48x32 packed pattern, set/copy mode, bitmap only. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n. Asymmetry declared: Oscar bm_bitblit generates its loop code at runtime unconditionally (BLIT_CODE); Cazzillo blit/grab are pure compiled code and clip; Oscar side is unclipped bmu_bitblit (positions on screen; clipped bm_bitblit smeared a single test blit in this build). SMC variant: generated row loop cached per phase (8 blit + 8 grab slots, 384 B each in a 6144 B heap buffer), pure fallback off screen / wide / pattern.

| program | .prg bytes | total hires+clear+100 blit | clear+100 blit | 100 grab | cycles/blit* | cycles/grab |
|---|---:|---:|---:|---:|---:|---:|
| Cazzillo blit/grab pure | 6414 | 8191508 | 8191548 | 11047498 | 81915 | 110475 |
| Cazzillo blit-smc/grab-smc --allow-selfmod | 7055 | 1606280 | 1371967 | 1460025 | 13720 | 14600 |
| Oscar bm_bitblit (runtime-generated loop) | 3820 | 1773975 | 1773888 | 1467687 | 17739 | 14677 |

*blit column includes one clear, amortised over 100 blits.

Cazzillo blit-smc/grab-smc --allow-selfmod vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar bm_bitblit (runtime-generated loop) vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 1791 ms, Oscar bitmap 3052 ms (host shared, indicative only).
