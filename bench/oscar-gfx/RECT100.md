# 100 deterministic rects — measured 2026-12-29

Geometry/colour from index, identical both sides: x+=37 mod 240, y+=53 mod 140, w=20..79 (+7 mod 60), h=12..59 (+11 mod 48), pen colour 1..15 cycling. Hires bitmap $E000, cells $C400, CIA2 cycles, VICE warp PAL display on, Oscar -O3 -n.

| program | .prg bytes | total hires+clear+100 | clear+100 loop | cycles/rect (loop-clear approx*) |
|---|---:|---:|---:|---:|
| Cazzillo pen+rect (cells coloured) | 4190 | 1048309 | 1047626 | 10476 |
| Oscar 4x bm_line + cell colouring | 4332 | 1262586 | 1262851 | 12629 |
| Oscar 4x bm_line bitmap only | 3493 | 1112068 | 1111517 | 11115 |

*loop column includes one clear; per-rect is loop/100, clear amortised over 100 rects.

Oscar 4x bm_line + cell colouring vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.
Oscar 4x bm_line bitmap only vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 672/1000 bytes.

Compile wall: Cazzillo 13671 ms, Oscar colour 5101 ms, Oscar bitmap 4600 ms (host shared, indicative only).

## Reading

Same visual work (bitmap AND cells byte-identical):
Cazzillo wins both: 4190 vs 4332 bytes (-142, -3.3%)
and 10476 vs 12629 cycles/rect incl. amortised clear
(-17%). Subtracting the known ~107813-cycle clear,
rect proper is about 9398 vs 11551 cycles. Average
rect: perimeter about 165 pixels, about 24 perimeter
cells touched (counting corners twice).

Oscar bitmap-only is smaller (3493 bytes, -697) but
still slower (11115 cycles/rect) while colouring no
cells at all (672/1000 cells differ): the pen/cell
work is not what makes Cazzillo win speed; the
axis-aligned hline/vline cores beat four generic
clipped bm_line calls. Oscar has no outline rect and
no pen: colouring cells at user level costs Oscar
+839 bytes and about +1514 cycles/rect over its
bitmap-only form.

Byte decomposition, Oscar colour build: bm_line
1847, main (draw100+colour_cells inlined) 1831,
lmuldiv16s 191, startup 82, mul16by8 56, bitshift
table 56, memset 28, proxies 81, trampolines 61.
Cazzillo bodies (AFTER segments): gfx-vline about
906, gfx-hline about 712, gfx-rect about 378,
gfx-cell-span about 83, gfx-span-bytes about 229,
hires-on+clear about 114, pen 65, memset wrapper
65 + naked MEMSET 31, trampolines about 73, rest
main/draw100/timing helpers.

## Levers, by frequency

1. Rect on-screen fast path (100 rects/frame here,
   terrain lines once/round in lander): one unsigned
   bounds check in gfx-rect, then hline/vline cores
   without per-segment signed clipping. hline+vline
   bodies are about 1618 bytes of signed generality;
   even a partial unsigned core should cut both
   bytes and the per-rect setup paid 4x per rect.
2. vline inner loop: vertical sides are about
   2*35=70 of 165 perimeter pixels; address advance
   +320/cell-row crossing is the hot path. Measure
   cycles/pixel vline vs hline before/after any
   incremental-pointer tightening.
3. pen: 65-byte body plus call staging, paid once
   per rect (100x here, rare in lander). Cell-value
   recompute (pen*16+paper) could fold to a table
   or shift-or if paper is provably unchanged.
4. Do not chase Oscar bitmap-only size by dropping
   cell colour: that changes semantics. The honest
   size gap to close is signed-clip generality in
   hline/vline/rect, lever 1.
