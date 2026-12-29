# Patterned fill-rects and dashed lines — measured 2026-12-29

Identical pattern both sides: checker tile
0xAA/0x55 for 100 fill-rects (fillrect100 geometry),
dash byte 0xAA for 100 horizontal lines
y=0..198 step 2 (diagonal tie-breaking vs Oscar
differs on some slopes, pre-existing plain-line
behaviour, so the dump-identical bench is the
horizontal dash; diagonal pattern phase is
oracle-probed in tests/check_graphics.ts). Hires bitmap $E000, cells
$C400, CIA2 cycles, VICE warp PAL display on,
Oscar -O3 -n. Fill scene compared by FNV-1a over
the bitmap (results[3]); final lines scene by dump.

| program | .prg bytes | total hires+clear+fill100 | clear+fill100 | clear+lines100 | fill FNV |
|---|---:|---:|---:|---:|---:|
| Cazzillo fill-pattern + line-pattern | 13344 | 2229373 | 2221537 | 595873 | 1776168721 |
| Oscar bm_rect_pattern + bm_line pattern | 4071 | 1037400 | 1037272 | 1632711 | 1776168721 |

Fill FNV equal: true.
Lines scene Oscar vs Cazzillo: bitmap diff 0 bytes/0 pixels, cells diff 0/1000 bytes.

Compile wall: Cazzillo 6216 ms, Oscar 2167 ms (host shared, indicative only).
