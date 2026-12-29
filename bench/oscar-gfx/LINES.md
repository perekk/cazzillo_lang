# 1040 lines centre to every border pixel — measured 2026-12-29

Centre (160,100) to top x=0..319,y=0; right x=319,y=0..199; bottom x=319..0,y=199; left x=0,y=199..0 (1040 lines, corners repeated), pen colour 1..15 cycling per line, identical both sides. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+1040 | clear+1040 loop | cycles/line (loop/1040) |
|---|---:|---:|---:|---:|
| Cazzillo line pure (bitmap only) | 4816 | 28142829 | 28142826 | 27060 |
| Cazzillo line-smc --allow-selfmod | 14537 | 22095568 | 22089912 | 21240 |
| Oscar bm_line + cell colouring | 5513 | 42267470 | 42229561 | 40605 |
| Oscar bm_line bitmap only | 3170 | 10901861 | 10903050 | 10484 |
| Cazzillo rawline pure (pixels only) | 4666 | 28102532 | 28102493 | 27022 |
| Cazzillo rawline-smc --allow-selfmod (pixels only) | 14525 | 22675451 | 22669075 | 21797 |

*loop column includes one clear; per-line is loop/1040, clear amortised.

Cazzillo line-smc --allow-selfmod vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar bm_line + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 934/1000 bytes.
Oscar bm_line bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Cazzillo rawline pure (pixels only) vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Cazzillo rawline-smc --allow-selfmod (pixels only) vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 1593 ms, Oscar colour 3100 ms, Oscar bitmap 1353 ms (host shared, indicative only).

## Reading

Bitmap-only parity (colour is color-box, separate): Oscar generated-code bm_line walk is the meat, ~10.5k cycles/line against our pure line/rawline ~27-29k. Guard-stamp range proof now reaches the line parameters (while x < 320), so the generic signed/clipped diagonal leaves the binary; hline/vline stay for the axis lines. Bitmap diff zero: same Bresenham tie-breaking.

SMC variant (--allow-selfmod, declared separate): still about 2.1x Oscar bitmap-only cycles at several times the bytes: pure fallback plus build/template/buffer, y-major/short lines stay pure, dx/dy change every line so the cache rebuilds every time.

Levers left: SMC y-major, cheaper rebuild, smaller carried fallback; pure diag octant/direction specialisation.
