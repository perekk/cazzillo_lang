# 1040 lines centre to every border pixel — measured 2026-12-29

Centre (160,100) to top x=0..319,y=0; right x=319,y=0..199; bottom x=319..0,y=199; left x=0,y=199..0 (1040 lines, corners repeated), pen colour 1..15 cycling per line, identical both sides. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+1040 | clear+1040 loop | cycles/line (loop/1040) |
|---|---:|---:|---:|---:|
| Cazzillo pen+line pure (cells coloured) | 7460 | 33666506 | 33666352 | 32371 |
| Cazzillo pen+line-smc --allow-selfmod | 15669 | 24115095 | 24109512 | 23182 |
| Oscar bm_line + cell colouring | 5513 | 42267129 | 42229686 | 40605 |
| Oscar bm_line bitmap only | 3170 | 10902106 | 10903068 | 10484 |

*loop column includes one clear; per-line is loop/1040, clear amortised.

Cazzillo pen+line-smc --allow-selfmod vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 0/1000 bytes.
Oscar bm_line + cell colouring vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 0/1000 bytes.
Oscar bm_line bitmap only vs Cazzillo: bitmap diff 51 bytes/51 pixels, cells diff 934/1000 bytes.

Compile wall: Cazzillo 813 ms, Oscar colour 1604 ms, Oscar bitmap 649 ms (host shared, indicative only).

## Reading

Pure Cazzillo vs Oscar same visual work: 0.80x cycles (win), 1.35x bytes (lose). Oscar bitmap-only is 0.32x our cycles and 0.42x our bytes but colours no cells: its generated-code bm_line walk is the meat here, ~10.5k cycles/line vs our pure ~32.4k. Colouring cells at user level costs Oscar +2343 bytes and ~+30k cycles/line (per-pixel cell poke walk); we colour only on cell entry inside the core. Bitmap diff 51 pixels is Bresenham tie-breaking; cells identical at same visual work.

SMC variant (--allow-selfmod, declared separate): 24.1M cycles, 0.72x pure, still 2.2x Oscar bitmap-only, at 15669 bytes: it carries the pure diag fallback plus build/template/buffer, many lines here are y-major or short and stay pure, and dx/dy change every line so the cache rebuilds every time. Bitmap diff vs pure is the same 51 tie-breaking pixels as Oscar. This row was invalid until the generated-loop return push was fixed: dasm reads #>label-1 as (#>label)-1, so the return address landed 256 bytes low and the first generated line never returned (tests/smc_probe).

Levers to recover diagonals, by frequency (1040 lines, ~136k pixels): (1) extend SMC y-major and shrink its carried pure fallback - most lines here are x-major but cache rebuild per line (dx/dy change every line) must be measured against Oscar rebuild; (2) pure diag core: per-pixel poke+mask+dirty+err in zp is ~247 cycles/pixel vs Oscar generated ~79 - specialise octant/direction at line entry (8 cores or generated), strength-reduce cell dirty test; (3) bytes: range analysis does not prove these loop coordinates on-screen through SNumber line params, so generic signed/clipped diag + hline + vline all stay (7460 B); proving on-screen here is the same DCE lever that won circle100.
