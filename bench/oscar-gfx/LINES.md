# 1040 lines centre to every border pixel — measured 2026-12-29

Centre (160,100) to top x=0..319,y=0; right x=319,y=0..199; bottom x=319..0,y=199; left x=0,y=199..0 (1040 lines, corners repeated), pen colour 1..15 cycling per line, identical both sides. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+1040 | clear+1040 loop | cycles/line (loop/1040) |
|---|---:|---:|---:|---:|
| Cazzillo line pure (bitmap only) | 4816 | 28143395 | 28142998 | 27061 |
| Cazzillo line-smc --allow-selfmod | 14641 | 14108769 | 14105116 | 13563 |
| Oscar bm_line + cell colouring | 5513 | 42267326 | 42229574 | 40605 |
| Oscar bm_line bitmap only | 3170 | 10902338 | 10902493 | 10483 |
| Cazzillo rawline pure (pixels only) | 4666 | 28102682 | 28102519 | 27022 |
| Cazzillo rawline-smc --allow-selfmod (pixels only) | 14513 | 14039931 | 14035493 | 13496 |

*loop column includes one clear; per-line is loop/1040, clear amortised.

Cazzillo line-smc --allow-selfmod vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar bm_line + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 934/1000 bytes.
Oscar bm_line bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Cazzillo rawline pure (pixels only) vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Cazzillo rawline-smc --allow-selfmod (pixels only) vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 885 ms, Oscar colour 1482 ms, Oscar bitmap 626 ms (host shared, indicative only).

## Reading

Bitmap-only parity (colour is color-box, separate): Oscar generated-code bm_line walk is the meat, ~10.5k cycles/line against our pure line/rawline ~27-29k. Guard-stamp range proof now reaches the line parameters (while x < 320), so the generic signed/clipped diagonal leaves the binary; hline/vline stay for the axis lines. Bitmap diff zero: same Bresenham tie-breaking.

SMC variant (--allow-selfmod, declared separate): generated loop for either major axis, no cell/dirty logic, template copy skipped when major/directions are unchanged (only immediates patched). About 1.3x Oscar bitmap-only cycles at several times the bytes: pure fallback plus templates/buffer carried.

Levers left: smaller carried fallback, cheaper patching, pure diag octant/direction specialisation.
