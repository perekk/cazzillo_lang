// Twin of blit100.cazz: 100 deterministic 48x32
// bmu_bitblit BLTOP_COPY stamps (unclipped;
// positions on screen. The clipped bm_bitblit
// smeared a single test blit across the screen
// in this Oscar build, so it is not used here) + 100 grabs (screen
// rect into a 48x32 bitmap). NOTE: Oscar bm_bitblit
// generates its loop code at runtime unconditionally
// (BLIT_CODE in bitmap.c), like bm_line; the Cazzillo
// blit/grab are pure compiled code, no generated code.
#include <c64/memmap.h>
#include <c64/vic.h>
#include <gfx/bitmap.h>
#include <string.h>
#define Color ((unsigned char *)0xc400)
#define Hires ((char *)0xe000)
static Bitmap Screen, Sprite, Tmp;
static ClipRect scr = {0, 0, 320, 200};
static ClipRect small = {0, 0, 48, 32};
static char spriteData[192];
static char tmpData[192];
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
static void fill_sprite(void)
{
	for (int y = 0; y < 32; y++)
		for (int cx = 0; cx < 6; cx++)
			spriteData[(y >> 3) * 48 + cx * 8 + (y & 7)] =
				(char)((y * 37 + cx * 91 + ((y ^ cx) * 13)) & 255);
}
static void draw100(void)
{
	int x = 0, y = 0;
	for (int i = 0; i < 100; i++) {
		bmu_bitblit(&Screen, x, y, &Sprite, 0, 0, 48, 32, nullptr, BLTOP_COPY);
		x += 37; if (x >= 240) x -= 240;
		y += 53; if (y >= 140) y -= 140;
	}
}
static void grab100(void)
{
	int x = 0, y = 0;
	for (int i = 0; i < 100; i++) {
		bmu_bitblit(&Tmp, 0, 0, &Screen, x, y, 48, 32, nullptr, BLTOP_COPY);
		x += 37; if (x >= 240) x -= 240;
		y += 53; if (y >= 140) y -= 140;
	}
}
__noinline void finished(void) { for (;;) ; }
int main(void)
{
	fill_sprite();
	cia_start();
	mmap_trampoline();
	mmap_set(MMAP_RAM);
	memset(Color, 0x10, 1000);
	memset(Hires, 0x00, 8000);
	mmap_set(MMAP_NO_ROM);
	vic_setmode(VICM_HIRES, Color, Hires);
	vic.color_border = VCOL_BLUE;
	bm_init(&Screen, Hires, 40, 25);
	bm_init(&Sprite, spriteData, 6, 4);
	bm_init(&Tmp, tmpData, 6, 4);
	draw100();
	results[0] = cia_elapsed();
	cia_start();
	clear_all();
	draw100();
	results[1] = cia_elapsed();
	cia_start();
	grab100();
	results[2] = cia_elapsed();
	finished();
	return 0;
}
