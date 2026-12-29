# 1040 lines centre to every border pixel — measured 2026-12-29

Centre (160,100) to top x=0..319,y=0; right x=319,y=0..199; bottom x=319..0,y=199; left x=0,y=199..0 (1040 lines, corners repeated), pen colour 1..15 cycling per line, identical both sides. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+1040 | clear+1040 loop | cycles/line (loop/1040) |
|---|---:|---:|---:|---:|
| Cazzillo pen+line pure (cells coloured) | 7460 | 33666085 | 33666384 | 32372 |
| Cazzillo pen+line-smc --allow-selfmod | 15797 | 23990796 | 23984090 | 23062 |
| Oscar bm_line + cell colouring | 5513 | 42267450 | 42229658 | 40605 |
| Oscar bm_line bitmap only | 3170 | 10902691 | 10902596 | 10483 |
| Cazzillo rawline pure (pixels only) | 5207 | 28154955 | 28154267 | 27071 |
| Cazzillo rawline-smc --allow-selfmod (pixels only) | 15136 | 22763168 | 22756861 | 21882 |

*loop column includes one clear; per-line is loop/1040, clear amortised.

Cazzillo pen+line-smc --allow-selfmod vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 0/1000 bytes.
Oscar bm_line + cell colouring vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 0/1000 bytes.
Oscar bm_line bitmap only vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 934/1000 bytes.
Cazzillo rawline pure (pixels only) vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 934/1000 bytes.
Cazzillo rawline-smc --allow-selfmod (pixels only) vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 934/1000 bytes.

Compile wall: Cazzillo 2105 ms, Oscar colour 1570 ms, Oscar bitmap 662 ms (host shared, indicative only).

## Reading

Pure Cazzillo vs Oscar same visual work: 0.80x cycles (win), 1.35x bytes (lose). Oscar bitmap-only is 0.32x our cycles and 0.42x our bytes but colours no cells: its generated-code bm_line walk is the meat here, ~10.5k cycles/line vs our pure ~32.4k. Colouring cells at user level costs Oscar +2343 bytes and ~+30k cycles/line (per-pixel cell poke walk); we colour only on cell entry inside the core. Bitmap diff 51 pixels is Bresenham tie-breaking; cells identical at same visual work.

SMC variant (--allow-selfmod, declared separate): 24.1M cycles, 0.72x pure, still 2.2x Oscar bitmap-only, at 15669 bytes: it carries the pure diag fallback plus build/template/buffer, many lines here are y-major or short and stay pure, and dx/dy change every line so the cache rebuilds every time. Bitmap diff vs pure is the same 51 tie-breaking pixels as Oscar. This row was invalid until the generated-loop return push was fixed: dasm reads #>label-1 as (#>label)-1, so the return address landed 256 bytes low and the first generated line never returned (tests/smc_probe).

Rawline (pixels only, no clip/cell, endpoints assumed on screen like rawplot) is the honest walk comparison against Oscar bitmap-only; rawline-smc is the same generated loop with the dirty flag never armed. Cells diff for raw rows is the clear colour everywhere (no cell pokes).

Levers to recover diagonals, by frequency (1040 lines, ~136k pixels): (1) extend SMC y-major and shrink its carried pure fallback - most lines here are x-major but cache rebuild per line (dx/dy change every line) must be measured against Oscar rebuild; (2) pure diag core: per-pixel poke+mask+dirty+err in zp is ~247 cycles/pixel vs Oscar generated ~79 - specialise octant/direction at line entry (8 cores or generated), strength-reduce cell dirty test; (3) bytes: range analysis does not prove these loop coordinates on-screen through SNumber line params, so generic signed/clipped diag + hline + vline all stay (7460 B); proving on-screen here is the same DCE lever that won circle100.

## Rawline reading (Aldo)

Rawline pure: 5207 B, 28.15M cycles (27071/line) vs Oscar
bitmap-only 3170 B, 10.90M (10483/line): 1.64x bytes,
2.58x cycles at identical bitmap (0 pixel diff vs Oscar;
51 tie pixels vs our cell-colouring line). Rawline-smc:
15136 B, 22.76M (21882/line), bitmap identical to rawline
pure. Removing cell colour/dirty from the walk saves
2253 B and 5.5M cycles against pen+line pure, but the
pure Bresenham walk itself (~207 cycles/pixel) and the
SMC carried fallback/rebuild remain the meat against
Oscar's generated ~79 cycles/pixel.

Compiler bug exposed, not hidden: the range-analysis
dead-branch prune removes the endpoint swap in a
Number/SNumber raw vertical/horizontal core when it is
reached through one constant-coordinate call chain
(probe: rawline 160 100 160 y in a loop hangs, count
wraps). The library therefore computes lo/hi
arithmetically via gfx-abs; that costs bytes here and
the prune needs a root fix before the swap form returns.
