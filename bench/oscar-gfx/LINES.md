# 1040 lines centre to every border pixel — measured 2026-12-29

Centre (160,100) to top x=0..319,y=0; right x=319,y=0..199; bottom x=319..0,y=199; left x=0,y=199..0 (1040 lines, corners repeated), pen colour 1..15 cycling per line, identical both sides. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+1040 | clear+1040 loop | cycles/line (loop/1040) |
|---|---:|---:|---:|---:|
| Cazzillo line pure (bitmap only) | 6507 | 31207675 | 31207129 | 30007 |
| Cazzillo line-smc --allow-selfmod | 16707 | 23101428 | 23094796 | 22207 |
| Oscar bm_line + cell colouring | 5513 | 42267345 | 42229712 | 40605 |
| Oscar bm_line bitmap only | 3170 | 10902534 | 10902787 | 10483 |
| Cazzillo rawline pure (pixels only) | 5078 | 28154090 | 28154486 | 27072 |
| Cazzillo rawline-smc --allow-selfmod (pixels only) | 14993 | 22687043 | 22680413 | 21808 |

*loop column includes one clear; per-line is loop/1040, clear amortised.

Cazzillo line-smc --allow-selfmod vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 0/1000 bytes.
Oscar bm_line + cell colouring vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 934/1000 bytes.
Oscar bm_line bitmap only vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 0/1000 bytes.
Cazzillo rawline pure (pixels only) vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 0/1000 bytes.
Cazzillo rawline-smc --allow-selfmod (pixels only) vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 2031 ms, Oscar colour 1653 ms, Oscar bitmap 650 ms (host shared, indicative only).

## Reading

Bitmap-only parity (colour refactor 2026-12-29: primitives never touch cells, colour is explicit color-box): pure line 31.2M cycles/6507 B vs Oscar bitmap-only 10.9M/3170 B; rawline (no clip) 28.2M/5078 B. The diagonal walk itself is the meat, ~270 cycles/line-thousand vs Oscar generated ~10483/line. Cells identical (clear colour) both sides; bitmap diff 51 pixels is Bresenham tie-breaking.

SMC variant (--allow-selfmod, declared separate): line-smc 23.1M cycles at 16707 bytes, rawline-smc 22.7M at 14993 bytes, still ~2.1x Oscar bitmap-only: it carries the pure diag fallback plus build/template/buffer, many lines here are y-major or short and stay pure, and dx/dy change every line so the cache rebuilds every time. Bitmap diff vs pure is the same 51 tie-breaking pixels as Oscar. This row was invalid until the generated-loop return push was fixed: dasm reads #>label-1 as (#>label)-1, so the return address landed 256 bytes low and the first generated line never returned (tests/smc_probe).

Rawline (pixels only, no clip/cell, endpoints assumed on screen like rawplot) is the honest walk comparison against Oscar bitmap-only; rawline-smc is the same generated loop with the dirty flag never armed. Cells diff for raw rows is the clear colour everywhere (no cell pokes).

Levers to recover diagonals, by frequency (1040 lines, ~136k pixels): (1) extend SMC y-major and shrink its carried pure fallback - most lines here are x-major but cache rebuild per line (dx/dy change every line) must be measured against Oscar rebuild; (2) pure diag core: per-pixel poke+mask+dirty+err in zp is ~247 cycles/pixel vs Oscar generated ~79 - specialise octant/direction at line entry (8 cores or generated), strength-reduce cell dirty test; (3) bytes: range analysis does not prove these loop coordinates on-screen through SNumber line params, so generic signed/clipped diag + hline + vline all stay (7460 B); proving on-screen here is the same DCE lever that won circle100.
