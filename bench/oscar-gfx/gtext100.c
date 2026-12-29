// Twin of lines.cazz: 1040 lines centre (160,100)
// to every border pixel, pen colour 1..15 cycling.
// Oscar bm_line has no pen/cell colour. Default
// build also colours every cell the line touches
// (Bresenham walk, same visual work as Cazzillo
// pen+line); -DBITMAP_ONLY skips cell colouring.
#include <c64/memmap.h>
#include <c64/vic.h>
#include <gfx/bitmap.h>
#include <string.h>
#define Color ((unsigned char *)0xc400)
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
	*(volatile char *)0xdd0d = 0x7f;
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
static void colour_line(int x1, int y1, unsigned char v)
{
	int dx = x1 >= 160 ? x1 - 160 : 160 - x1;
	int sx = x1 >= 160 ? 1 : -1;
	int ady = y1 >= 100 ? y1 - 100 : 100 - y1;
	int sy = y1 >= 100 ? 1 : -1;
	int err = dx - ady, x = 160, y = 100;
	for (;;) {
		Color[(y >> 3) * 40 + (x >> 3)] = v;
		if (x == x1 && y == y1) break;
		int e = err;
		if (e >= -(ady >> 1)) { err -= ady; x += sx; }
		if (e <= (dx >> 1)) { err += dx; y += sy; }
	}
}
#endif
static void draw(void)
{
	int x = 0, y = 0, h = 40;
	for (int i = 0; i < 320; i++) {
		bm_line(&Screen, &scr, x, y, x, y + h - 1, 0xff, LINOP_SET);
		x += 37; if (x >= 320) x -= 320;
		y += 53; if (y >= 120) y -= 120;
		h += 11; if (h >= 80) h -= 40;
	}
}
__noinline void finished(void) { for (;;) ; }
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
	cia_start();
	clear_all();
	draw();
	results[0] = cia_elapsed();
	cia_start();
	clear_all();
	draw();
	results[1] = cia_elapsed();
	finished();
	return 0;
}
