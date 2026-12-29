// Twin of rect100.cazz. Oscar has no outline rect
// and no pen/cell colour: four clipped bm_line per
// rect. Default build also colours every perimeter
// cell (same visual work as Cazzillo pen+rect);
// -DBITMAP_ONLY skips cell colouring (native Oscar
// library work only, cells stay 0x10).
#include <c64/memmap.h>
#include <c64/vic.h>
#include <gfx/bitmap.h>
#include <string.h>
#define Color ((char *)0xc400)
#define Hires ((char *)0xe000)
static Bitmap Screen;
static ClipRect scr = {0, 0, 320, 200};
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
	bm_fill(&Screen, 0);
	memset(Color, 0x10, 1000);
}
#ifndef BITMAP_ONLY
static void colour_cells(int x, int y, int w, int h, char v)
{
	int cx0 = x >> 3, cx1 = (x + w - 1) >> 3;
	int cy0 = y >> 3, cy1 = (y + h - 1) >> 3;
	for (int cx = cx0; cx <= cx1; cx++) {
		Color[cy0 * 40 + cx] = v;
		Color[cy1 * 40 + cx] = v;
	}
	for (int cy = cy0; cy <= cy1; cy++) {
		Color[cy * 40 + cx0] = v;
		Color[cy * 40 + cx1] = v;
	}
}
#endif
static void draw100(void)
{
	int x = 0, y = 0, w = 20, h = 12, c = 1;
	for (int i = 0; i < 100; i++) {
#ifndef BITMAP_ONLY
		colour_cells(x, y, w, h, (char)(c * 16));
#endif
		bm_line(&Screen, &scr, x, y, x + w - 1, y,
			(char)0xff, LINOP_SET);
		bm_line(&Screen, &scr, x, y + h - 1,
			x + w - 1, y + h - 1, (char)0xff, LINOP_SET);
		bm_line(&Screen, &scr, x, y, x, y + h - 1,
			(char)0xff, LINOP_SET);
		bm_line(&Screen, &scr, x + w - 1, y,
			x + w - 1, y + h - 1, (char)0xff, LINOP_SET);
		x += 37; if (x >= 240) x -= 240;
		y += 53; if (y >= 140) y -= 140;
		w += 7; if (w >= 80) w -= 60;
		h += 11; if (h >= 60) h -= 48;
		c++; if (c > 15) c = 1;
	}
}
__noinline void finished(void) { for (;;) ; }
int main(void)
{
	cia_start();
	mmap_trampoline();
	mmap_set(MMAP_RAM);
	memset(Color, 0x10, 1000);
	memset(Hires, 0x00, 8000);
	mmap_set(MMAP_NO_ROM);
	vic_setmode(VICM_HIRES, Color, Hires);
	vic.color_border = VCOL_BLUE;
	bm_init(&Screen, Hires, 40, 25);
	draw100();
	results[0] = cia_elapsed();
	cia_start();
	clear_all();
	draw100();
	results[1] = cia_elapsed();
	finished();
	return 0;
}
