# gtext100

Same string/positions; asymmetry: Cazzillo 8x8 system font vs Oscar proportional tinyfont, bitmap diff is font design, cells 0 diff. Setup outside timing, total=clear+100.

| program | bytes | total | loop | cycles/text |
|---|---:|---:|---:|---:|
| Cazzillo gtext grid 8x8 system font | 1930 | 702896 | 702570 | 7026 |
| Oscar bm_put_chars clipped tinyfont | 2617 | 1083191 | 1083406 | 10834 |
| Oscar bmu_put_chars unclipped tinyfont | 2617 | 1083218 | 1083370 | 10834 |

*loop column includes one clear; per-text is loop/100, clear amortised over 100 texts.

Oscar bm_put_chars clipped tinyfont vs Cazzillo: bitmap diff 7193 bytes/24570 pixels, cells diff 0/1000 bytes.
Oscar bmu_put_chars unclipped tinyfont vs Cazzillo: bitmap diff 7193 bytes/24570 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 893 ms, Oscar bitmap 547 ms (host shared, indicative only).
