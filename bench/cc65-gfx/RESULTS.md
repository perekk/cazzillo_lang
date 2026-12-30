# Cazzillo vs Oscar64 vs cc65/TGI graphics — measured 2026-12-29

Cazzillo head 2a304eb 2026-12-29. Oscar64 -O3 -n. cl65 V2.19 - Git 568b49d, cl65 -t c64 -Oi --static-locals, c64-hi TGI driver linked statically. Timing: CIA2 cycle counter, VICE warp PAL, display on, two runs each, max run-to-run spread 26.62%. Ratios are cycles relative to Cazzillo (>1 = slower than Cazzillo).

| primitive | reps | Cazzillo | Oscar | cc65/TGI | Oscar/Cazz | cc65/Cazz |
|---|---:|---:|---:|---:|---:|---:|
| empty loop (overhead) | 10000 | 29 | 0 | 28 | 0.00 | 0.96 |
| clear | 20 | 107795 | 102108 | 45647 | 0.95 | 0.42 |
| plot / bm_set / tgi_setpixel | 2000 | 408 | 75 | 393 | 0.18 | 0.96 |
| rawplot / bm_set / tgi_setpixel | 2000 | 357 | 75 | 393 | 0.21 | 1.10 |
| rawplot variable xy / bm_set / tgi_setpixel | 2000 | 365 | 243 | 406 | 0.66 | 1.11 |
| unplot / bm_clr / tgi_setpixel colour 0 | 2000 | 336 | 72 | 393 | 0.22 | 1.17 |
| point / bm_get / tgi_getpixel | 2000 | 376 | 83 | 398 | 0.22 | 1.06 |
| line horizontal 320 | 200 | 1747 | 11605 | 10025 | 6.64 | 5.74 |
| line vertical 200 | 100 | 6247 | 7794 | 12237 | 1.25 | 1.96 |
| line diagonal 320x200 | 20 | 63891 | 26665 | 29092 | 0.42 | 0.46 |
| fill-rect 320x20 / tgi_bar | 20 | 30327 | 24389 | 189765 | 0.80 | 6.26 |
| fill-circle r=25 / tgi_pieslice | 20 | 33082 | 54766 | n/a | 1.66 | n/a |
| fill-circle r=80 / tgi_pieslice | 3 | 126942 | 193954 | n/a | 1.53 | n/a |
| text 21 chars | 50 | 17644 | 19915 | n/a | 1.13 | n/a |

cc65 measured but not equivalent work, excluded above: tgi_pieslice r=25 123083 and r=80 146460 cycles/call draw only the arc outline plus two radii (libsrc/tgi/tgi_pieslice.c), the disc interior stays empty, so TGI has no filled-circle equivalent. tgi_outtextxy 21 chars 931 cycles/call draws nothing: the c64-hi driver OUTTEXT routine computes the character ROM pointer and returns (stub in libsrc/c64/tgi/c64-hi.s), so text is n/a for cc65/TGI on C64 without a vector font installed.

cc65 extra: tgi_circle outline r=25 115754 cycles/call (no outline row in the Cazzillo/Oscar bench; Oscar has no circle outline primitive).

Asymmetries, declared: TGI is 320x200 two-colour, no colour-cell work anywhere (bitmap against bitmap; Cazzillo hires primitives are bitmap-pure, colour is color-box, except plot/unplot/point which clip and plot also writes the cell). tgi_clear zeroes the bitmap only; Cazzillo clear-graphics and the Oscar clear also write 1000 colour cells, so the clear row gives cc65 less work. Every TGI call pays the kernel jump-table dispatch to the driver, which is what a cc65 user pays. TGI coordinates are int (16-bit); Cazzillo rows use Byte/Number as written in gfx_bench.cazz. The TGI kernel clips setpixel/getpixel/line/bar before the driver (driver comments state coordinates arrive in-bounds); Oscar bm_set/bm_clr/bm_get do not clip. Filled circle and text: n/a for cc65, see below. Run-to-run spread comes from the variable-xy row, whose coordinates are read from the running CIA timer and so differ between runs by construction.

Scene bitmap diff vs Cazzillo excluding text band: Oscar 45 bytes/60 pixels, cc65 314 bytes/2056 pixels, of which the filled-circle bbox accounts for 2026 (pieslice outline only, interior empty) and the rest is diagonal tie-breaking; Oscar circle bbox diff 0 pixels. Horizontal/vertical line and bar are byte-identical on all three sides. Text band cc65 vs Cazzillo: 133 bytes/451 pixels.

.prg size: Cazzillo 12627 bytes (whole graphics library scene program), Oscar 13169, cc65 6022 (runtime + TGI kernel + static c64-hi driver + bench). Compile wall time: Cazzillo 1279 ms, Oscar 4889 ms, cc65 49 ms.
