// Oscar64 side of the graphics comparison, written
// against the public gfx/bitmap.h API the way a user
// of the library would call it: clipped bm_line /
// bm_rect_fill / bm_circle_fill with an explicit
// ClipRect, plus the unclipped bmu_ variants as extra
// rows. Same primitives, parameters, repetitions and
// bitmap layout ($E000, cells $C400) as gfx_bench.cazz.
// Timing is CIA2 timer A+B chained as a 32-bit cycle
// counter, identical poke sequence on both sides.
// Results are 32-bit cycle totals at $C800 + 4*index.
#include <c64/memmap.h>
#include <c64/vic.h>
#include <gfx/bitmap.h>
#include <string.h>

#define Color ((char *)0xc400)
#define Hires ((char *)0xe000)

static Bitmap Screen;
static ClipRect scr = {0, 0, 320, 200};
static const char pat[8] = {
	(char)0xff, (char)0xff, (char)0xff, (char)0xff,
	(char)0xff, (char)0xff, (char)0xff, (char)0xff
};
static volatile unsigned long *results =
	(volatile unsigned long *)0xc800;

static void cia_start(void)
{
	*(volatile char *)0xdd0e = 0;
	*(volatile char *)0xdd0f = 0;
	*(volatile char *)0xdd04 = (char)0xff;
	*(volatile char *)0xdd05 = (char)0xff;
	*(volatile char *)0xdd06 = (char)0xff;
	*(volatile char *)0xdd07 = (char)0xff;
	*(volatile char *)0xdd0e = 0x10;
	*(volatile char *)0xdd0f = 0x50;
	*(volatile char *)0xdd0f = 0x41;
	*(volatile char *)0xdd0e = 0x01;
}

static unsigned long cia_elapsed(void)
{
	*(volatile char *)0xdd0e = 0;
	*(volatile char *)0xdd0f = 0x40;
	unsigned ta = *(volatile unsigned char *)0xdd04
		| ((unsigned)*(volatile unsigned char *)0xdd05 << 8);
	unsigned tb = *(volatile unsigned char *)0xdd06
		| ((unsigned)*(volatile unsigned char *)0xdd07 << 8);
	return ((unsigned long)(65535u - tb) << 16)
		+ (65535u - ta);
}

static void clear_all(void)
{
	// Same work as Cazzillo clear-graphics: bitmap
	// zeroed and cells set to pen/paper 0x10.
	bm_fill(&Screen, 0);
	memset(Color, 0x10, 1000);
}


// Plain C Bresenham diagonal, our code, no gfx
// library: isolates the runtime-generated loop in
// Oscar's bm_line. In-bounds endpoints, incremental
// address/mask, cell colour on cell change, same
// work as the Cazzillo diagonal core.
static void plain_diag(int x1, int y1, int x2, int y2)
{
	int dx = x2 >= x1 ? x2 - x1 : x1 - x2;
	int dy = y2 >= y1 ? y2 - y1 : y1 - y2;
	int sx = x2 >= x1 ? 1 : -1;
	int sy = y2 >= y1 ? 1 : -1;
	int err = dx - dy;
	char *addr = Hires + (y1 & 248) * 40 + (x1 & ~7) + (y1 & 7);
	unsigned char mask = (unsigned char)(128 >> (x1 & 7));
	char *cell = Color + (y1 >> 3) * 40 + (x1 >> 3);
	char *lastcell = 0;
	int yb = y1 & 7;
	int count = (dx > dy ? dx : dy) + 1;
	while (count > 0) {
		*addr |= (char)mask;
		if (cell != lastcell) {
			*cell = 0x10;
			lastcell = cell;
		}
		count--;
		if (count > 0) {
			int err2 = err * 2;
			if (err2 >= -dy) {
				err -= dy;
				if (sx > 0) {
					mask >>= 1;
					if (!mask) { mask = 128; addr += 8; cell++; }
				} else {
					mask <<= 1;
					if (!mask) { mask = 1; addr -= 8; cell--; }
				}
			}
			if (err2 <= dx) {
				err += dx;
				if (sy > 0) {
					if (yb < 7) { yb++; addr++; }
					else { yb = 0; addr += 313; cell += 40; }
				} else {
					if (yb > 0) { yb--; addr--; }
					else { yb = 7; addr -= 313; cell -= 40; }
				}
			}
		}
	}
}

__noinline void finished(void)
{
	for (;;)
		;
}

int main(void)
{
	mmap_trampoline();
	mmap_set(MMAP_RAM);
	memset(Color, 0x10, 1000);
	memset(Hires, 0x00, 8000);
	mmap_set(MMAP_NO_ROM);
	vic_setmode(VICM_HIRES, Color, Hires);
	vic.color_border = VCOL_BLUE;
	bm_init(&Screen, Hires, 40, 25);

	// 0: empty loop overhead, 10000 iterations
	cia_start();
	for (int i = 0; i < 10000; i++)
		;
	results[0] = cia_elapsed();

	// 1: clear x20 (bitmap + cells)
	cia_start();
	for (int i = 0; i < 20; i++)
		clear_all();
	results[1] = cia_elapsed();

	// 2: plot x2000, same point (bm_set: no clip,
	// no cell colour; Cazzillo plot does both)
	clear_all();
	cia_start();
	for (int i = 0; i < 2000; i++)
		bm_set(&Screen, 10, 10);
	results[2] = cia_elapsed();

	// 3: horizontal line 0..319 x200, clipped
	clear_all();
	cia_start();
	for (int i = 0; i < 200; i++)
		bm_line(&Screen, &scr, 0, 0, 319, 0, (char)0xff, LINOP_SET);
	results[3] = cia_elapsed();

	// 4: vertical line 0..199 x100, clipped
	clear_all();
	cia_start();
	for (int i = 0; i < 100; i++)
		bm_line(&Screen, &scr, 0, 0, 0, 199, (char)0xff, LINOP_SET);
	results[4] = cia_elapsed();

	// 5: diagonal 320x200 x20, clipped
	clear_all();
	cia_start();
	for (int i = 0; i < 20; i++)
		bm_line(&Screen, &scr, 0, 0, 319, 199, (char)0xff, LINOP_SET);
	results[5] = cia_elapsed();

	// 6: rect outline 300x180 x50. Oscar has no
	// outline rect: four clipped lines, the honest
	// user-level equivalent.
	clear_all();
	cia_start();
	for (int i = 0; i < 50; i++) {
		bm_line(&Screen, &scr, 10, 10, 309, 10, (char)0xff, LINOP_SET);
		bm_line(&Screen, &scr, 10, 189, 309, 189, (char)0xff, LINOP_SET);
		bm_line(&Screen, &scr, 10, 10, 10, 189, (char)0xff, LINOP_SET);
		bm_line(&Screen, &scr, 309, 10, 309, 189, (char)0xff, LINOP_SET);
	}
	results[6] = cia_elapsed();

	// 7: fill-rect 320x20 x20, clipped
	clear_all();
	cia_start();
	for (int i = 0; i < 20; i++)
		bm_rect_fill(&Screen, &scr, 0, 0, 320, 20);
	results[7] = cia_elapsed();

	// 8: fill-circle r=25 x20
	clear_all();
	cia_start();
	for (int i = 0; i < 20; i++)
		bm_circle_fill(&Screen, &scr, 160, 100, 25, pat);
	results[8] = cia_elapsed();

	// 9: fill-circle r=80 x3
	clear_all();
	cia_start();
	for (int i = 0; i < 3; i++)
		bm_circle_fill(&Screen, &scr, 160, 100, 80, pat);
	results[9] = cia_elapsed();

	// 10: text 21 chars x50 (tinyfont proportional;
	// Cazzillo gtext is the 8x8 system font)
	clear_all();
	cia_start();
	for (int i = 0; i < 50; i++)
		bm_put_string(&Screen, &scr, 0, 0,
			"CAZZILLO GRAPHICS 207", BLTOP_COPY);
	results[10] = cia_elapsed();

	// Extra rows: unclipped variants, no Cazzillo
	// equivalent (Cazzillo always clips).
	// 11: horizontal line x200, unclipped
	clear_all();
	cia_start();
	for (int i = 0; i < 200; i++)
		bmu_line(&Screen, 0, 0, 319, 0, (char)0xff, LINOP_SET);
	results[11] = cia_elapsed();

	// 12: diagonal x20, unclipped
	clear_all();
	cia_start();
	for (int i = 0; i < 20; i++)
		bmu_line(&Screen, 0, 0, 319, 199, (char)0xff, LINOP_SET);
	results[12] = cia_elapsed();

	// 13: fill-rect 320x20 x20, unclipped
	clear_all();
	cia_start();
	for (int i = 0; i < 20; i++)
		bmu_rect_fill(&Screen, 0, 0, 320, 20);
	results[13] = cia_elapsed();

	// 14: diagonal x20, plain C Bresenham above
	clear_all();
	cia_start();
	for (int i = 0; i < 20; i++)
		plain_diag(0, 0, 319, 199);
	results[14] = cia_elapsed();

	// 15: bm_clr x2000, no clip (Cazzillo unplot clips)
	clear_all();
	bm_set(&Screen, 10, 10);
	cia_start();
	for (int i = 0; i < 2000; i++)
		bm_clr(&Screen, 10, 10);
	results[15] = cia_elapsed();

	// 16: bm_get x2000, no clip (Cazzillo point clips)
	clear_all();
	bm_set(&Screen, 10, 10);
	cia_start();
	for (int i = 0; i < 2000; i++)
		if (bm_get(&Screen, 10, 10))
			results[16]++;
	results[16] = cia_elapsed();

	// 17: bm_set x2000, variable coordinates
	{
		int px = 160 + (*(volatile char *)0xdd04 & 63);
		int py = 100 + (*(volatile char *)0xdd04 & 31);
		clear_all();
		cia_start();
		for (int i = 0; i < 2000; i++)
			bm_set(&Screen, px, py);
		results[17] = cia_elapsed();
	}

	// Scene for the bitmap byte comparison.
	clear_all();
	bm_line(&Screen, &scr, 0, 10, 319, 10, (char)0xff, LINOP_SET);
	bm_line(&Screen, &scr, 10, 20, 10, 180, (char)0xff, LINOP_SET);
	bm_line(&Screen, &scr, 20, 30, 150, 90, (char)0xff, LINOP_SET);
	bm_line(&Screen, &scr, 170, 20, 269, 20, (char)0xff, LINOP_SET);
	bm_line(&Screen, &scr, 170, 79, 269, 79, (char)0xff, LINOP_SET);
	bm_line(&Screen, &scr, 170, 20, 170, 79, (char)0xff, LINOP_SET);
	bm_line(&Screen, &scr, 269, 20, 269, 79, (char)0xff, LINOP_SET);
	bm_rect_fill(&Screen, &scr, 20, 120, 120, 30);
	bm_circle_fill(&Screen, &scr, 250, 140, 25, pat);
	bm_put_string(&Screen, &scr, 0, 184,
		"CAZZILLO GRAPHICS 207", BLTOP_COPY);

	finished();
	return 0;
}
