// Twin of pattern100.cazz. Native bm_rect_pattern
// with the same checker tile and bm_line with the
// same 0xAA dash pattern, LINOP_SET (pattern bit
// writes set or clear, like Cazzillo line-pattern).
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
static const char checker[8] =
	{0xaa, 0x55, 0xaa, 0x55, 0xaa, 0x55, 0xaa, 0x55};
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
static unsigned long fnv(void)
{
	unsigned long h = 2166136261ul;
	for (int i = 0; i < 8000; i++)
		h = (h ^ (unsigned char)Hires[i]) * 16777619ul;
	return h;
}
static void clear_all(void)
{
	bm_fill(&Screen, 0);
	memset(Color, 0x10, 1000);
}
static void fill100(void)
{
	int x = 0, y = 0, w = 20, h = 12;
	for (int i = 0; i < 100; i++) {
		bm_rect_pattern(&Screen, &scr, x, y, w, h, checker);
		x += 37; if (x >= 240) x -= 240;
		y += 53; if (y >= 140) y -= 140;
		w += 7; if (w >= 80) w -= 60;
		h += 11; if (h >= 60) h -= 48;
	}
}
static void lines100(void)
{
	for (int i = 0; i < 100; i++)
		bm_line(&Screen, &scr, 0, i * 2, 319, i * 2,
			(char)0xaa, LINOP_SET);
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
	fill100();
	results[0] = cia_elapsed();
	results[3] = fnv();
	cia_start();
	clear_all();
	fill100();
	results[1] = cia_elapsed();
	cia_start();
	clear_all();
	lines100();
	results[2] = cia_elapsed();
	finished();
	return 0;
}
