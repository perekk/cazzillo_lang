// Screenshot subject: filled circle, centre 160,100,
// r=40, white on black. Same in circle_cazzillo_fill.cazz.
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
	vic.color_border = VCOL_BLACK;
	bm_init(&Screen, Hires, 40, 25);
	bm_circle_fill(&Screen, &scr, 160, 100, 40, pat);
	bm_circle_fill(&Screen, &scr, 48, 32, 5, pat);
	bm_circle_fill(&Screen, &scr, 272, 32, 7, pat);
	finished();
	return 0;
}
