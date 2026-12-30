/* cc65/TGI side of the hi-res graphics comparison.
   Same primitives, parameters, repetitions and bitmap
   layout ($E000) as bench/oscar-gfx/gfx_bench.cazz and
   gfx_bench.c, written against the public tgi.h API
   the way a cc65 user would call it, with the c64-hi
   driver linked statically (tgi_static_stddrv).
   Timing is CIA2 timer A+B chained as a 32-bit cycle
   counter, identical poke sequence on all sides.
   Results are 32-bit cycle totals at $C800 + 4*index,
   same indices as the Cazzillo program where a TGI
   equivalent exists. */
#include <tgi.h>

static volatile unsigned long *results =
	(volatile unsigned long *)0xc800;
static volatile unsigned char sink;

static void cia_start(void)
{
	*(volatile unsigned char *)0xdd0e = 0;
	*(volatile unsigned char *)0xdd0f = 0;
	*(volatile unsigned char *)0xdd04 = 0xff;
	*(volatile unsigned char *)0xdd05 = 0xff;
	*(volatile unsigned char *)0xdd06 = 0xff;
	*(volatile unsigned char *)0xdd07 = 0xff;
	*(volatile unsigned char *)0xdd0e = 0x10;
	*(volatile unsigned char *)0xdd0f = 0x50;
	*(volatile unsigned char *)0xdd0f = 0x41;
	*(volatile unsigned char *)0xdd0e = 0x01;
}

static unsigned long cia_elapsed(void)
{
	unsigned ta, tb;
	*(volatile unsigned char *)0xdd0e = 0;
	*(volatile unsigned char *)0xdd0f = 0x40;
	ta = *(volatile unsigned char *)0xdd04
		| ((unsigned)*(volatile unsigned char *)0xdd05 << 8);
	tb = *(volatile unsigned char *)0xdd06
		| ((unsigned)*(volatile unsigned char *)0xdd07 << 8);
	return ((unsigned long)(65535u - tb) << 16)
		+ (65535u - ta);
}

void finished(void)
{
	for (;;)
		;
}

int main(void)
{
	int i;
	int px, py;

	tgi_install(tgi_static_stddrv);
	tgi_init();
	tgi_setcolor(1);

	/* 0: empty loop overhead, 10000 iterations */
	cia_start();
	for (i = 0; i < 10000; i++)
		;
	results[0] = cia_elapsed();

	/* 1: clear x20. tgi_clear zeroes the bitmap only;
	   Cazzillo/Oscar clear also writes the colour
	   cells, which TGI sets once via the palette. */
	cia_start();
	for (i = 0; i < 20; i++)
		tgi_clear();
	results[1] = cia_elapsed();

	/* 2: setpixel x2000, same point (kernel clips;
	   no cell colour work, 2-colour mode) */
	tgi_clear();
	cia_start();
	for (i = 0; i < 2000; i++)
		tgi_setpixel(10, 10);
	results[2] = cia_elapsed();

	/* 3: horizontal line 0..319 x200 */
	tgi_clear();
	cia_start();
	for (i = 0; i < 200; i++)
		tgi_line(0, 0, 319, 0);
	results[3] = cia_elapsed();

	/* 4: vertical line 0..199 x100 */
	tgi_clear();
	cia_start();
	for (i = 0; i < 100; i++)
		tgi_line(0, 0, 0, 199);
	results[4] = cia_elapsed();

	/* 5: diagonal 320x200 x20 */
	tgi_clear();
	cia_start();
	for (i = 0; i < 20; i++)
		tgi_line(0, 0, 319, 199);
	results[5] = cia_elapsed();

	/* 7: bar 320x20 x20 (tgi_bar takes inclusive
	   corners, so 0,0..319,19 is 320x20) */
	tgi_clear();
	cia_start();
	for (i = 0; i < 20; i++)
		tgi_bar(0, 0, 319, 19);
	results[7] = cia_elapsed();

	/* 8: filled circle r=25 x20. TGI has no filled
	   circle primitive; tgi_pieslice 0..360 is the
	   filled-disc equivalent a user would call. */
	tgi_clear();
	cia_start();
	for (i = 0; i < 20; i++)
		tgi_pieslice(160, 100, 25, 25, 0, 360);
	results[8] = cia_elapsed();

	/* 9: filled circle r=80 x3, same pieslice form */
	tgi_clear();
	cia_start();
	for (i = 0; i < 3; i++)
		tgi_pieslice(160, 100, 80, 80, 0, 360);
	results[9] = cia_elapsed();

	/* 18: circle outline r=25 x20 (extra row; the
	   Cazzillo/Oscar bench has no outline row) */
	tgi_clear();
	cia_start();
	for (i = 0; i < 20; i++)
		tgi_circle(160, 100, 25);
	results[18] = cia_elapsed();

	/* 10: text 21 chars x50 (driver 8x8 charset
	   font; Cazzillo gtext is the system font,
	   Oscar tinyfont proportional: fonts differ) */
	tgi_clear();
	cia_start();
	for (i = 0; i < 50; i++)
		tgi_outtextxy(0, 0, "CAZZILLO GRAPHICS 207");
	results[10] = cia_elapsed();

	/* 12: unplot x2000 (colour 0 setpixel) */
	tgi_clear();
	tgi_setpixel(10, 10);
	tgi_setcolor(0);
	cia_start();
	for (i = 0; i < 2000; i++)
		tgi_setpixel(10, 10);
	results[12] = cia_elapsed();
	tgi_setcolor(1);

	/* 13: getpixel x2000 */
	tgi_clear();
	tgi_setpixel(10, 10);
	cia_start();
	for (i = 0; i < 2000; i++)
		sink += tgi_getpixel(10, 10);
	results[13] = cia_elapsed();

	/* 14: setpixel x2000, variable coordinates from
	   the CIA timer so no compiler knows them */
	px = 160 + (*(volatile unsigned char *)0xdd04 & 63);
	py = 100 + (*(volatile unsigned char *)0xdd04 & 31);
	tgi_clear();
	cia_start();
	for (i = 0; i < 2000; i++)
		tgi_setpixel(px, py);
	results[14] = cia_elapsed();

	/* Scene for the bitmap byte comparison. Same
	   calls as gfx_bench.c/.cazz; text row excluded
	   there because the fonts differ by design. */
	tgi_clear();
	tgi_line(0, 10, 319, 10);
	tgi_line(10, 20, 10, 180);
	tgi_line(20, 30, 150, 90);
	tgi_bar(20, 120, 139, 149);
	tgi_pieslice(250, 140, 25, 25, 0, 360);
	tgi_outtextxy(0, 184, "CAZZILLO GRAPHICS 207");

	finished();
	return 0;
}
