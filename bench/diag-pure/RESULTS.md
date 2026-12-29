# Pure diagonal bench — measured 2026-12-29 (Giorgio)

CIA2 cycles, VICE warp PAL, same harness shape as
`bench/oscar-gfx/gfx_bench.cazz`. Before = Fabio
`242f8e8` library, after = octant-specialised
rawdiag bodies (err biased by 511+major, minor
step test `err < 512`, x-major bits accumulated per
byte column and flushed on y-step/column end, full
columns/bands unrolled with literal masks, partial
head/tail columns in a loop). Scene bitmap (all
octants from centre, clipped diagonals, shallow/
steep both signs, line-pattern dash diagonals,
rawline) byte-identical before/after: 0 bytes,
0 pixels differ.

| line | before | after | ratio |
|---|---:|---:|---:|
| diag 320x200 | 66364 | 35131 | 0.53 |
| shallow 320x40 | 56694 | 22645 | 0.40 |
| steep 40x200 | 38454 | 20085 | 0.52 |
| reverse diag 319,199->0,0 | 67860 | 36963 | 0.54 |
| negative slope 0,199->319,0 | 68105 | 36880 | 0.54 |
| rawline diag | 65804 | 34597 | 0.53 |
| diag 160x100 | 34121 | 18775 | 0.55 |
| shallow 320x8 | 54740 | 20060 | 0.37 |

Reference points on the 320x200 diagonal (Fabio's
same-session three-way bench): Oscar generated
loop 26665, cc65/TGI assembly Bresenham 29092,
Cazzillo pure before 63891 in that program's
allocation. After, in that same gfx_bench program:
34549 cycles, about 108 cycles/pixel, 1.30x Oscar
(26660 rerun), 1.19x cc65. Centre-to-borders 1040
lines: 27061 -> 14500 cycles/line pure (Oscar
bitmap-only 10483, our line-smc behind
--allow-selfmod 13424), bitmap diff 0.

Byte cost, declared: the four unrolled bodies are
large. Example 207 .prg 20659 -> 28156 (+7497),
gfx_bench .prg 12627 -> 19294 (+6667), lines
program 4816 -> 11711. Measured alternatives:
column/band Byte-loop bodies (no unroll) diag
~43343, shallow ~30837, steep ~26132, example 207
24107 (+3448); x-major unroll with y-major loop
steep 29517, example 207 25449. Parity with cc65
(~29k) would likely need a naked core in the
library; that is Perekk's choice with these
numbers, not implemented here.
