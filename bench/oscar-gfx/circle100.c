// Twin of circle100.cazz. Oscar bm_circle_fill
// has no pen/cell colour. Default build also
// colours every cell the filled spans touch
// (same visual work as Cazzillo pen+fill-circle,
// same r+1/2 half-width rule, incremental walk);
// -DBITMAP_ONLY skips cell colouring (native
// Oscar library work only, cells stay 0x10).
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
static void colour_span(int cx, int y, int half, unsigned char v)
{
	int cx0 = (cx - half) >> 3, cx1 = (cx + half) >> 3;
	int base = (y >> 3) * 40;
	for (int c = cx0; c <= cx1; c++)
		Color[base + c] = v;
}
static void colour_cells(int cx, int cy, int r, unsigned char v)
{
	int rem = r * r + r, half = r, half2 = r * r;
	for (int dy = 0; dy <= r; dy++) {
		while (half2 > rem) {
			half--;
			half2 = half * half;
		}
		colour_span(cx, cy - dy, half, v);
		if (dy)
			colour_span(cx, cy + dy, half, v);
		rem -= dy * 2 + 1;
	}
}
#endif
static void draw100(void)
{
	int x = 40, y = 40, r = 8, c = 1;
	for (int i = 0; i < 100; i++) {
#ifndef BITMAP_ONLY
		colour_cells(x, y, r, (unsigned char)(c * 16));
#endif
		bm_circle_fill(&Screen, &scr, x, y,
			(char)r, pat);
		x += 37; if (x >= 280) x -= 240;
		y += 53; if (y >= 160) y -= 120;
		r += 7; if (r >= 38) r -= 30;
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
