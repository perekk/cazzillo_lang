#!/usr/bin/env python3
"""Comparative circle screenshots, Oscar64 vs Cazzillo.

Compiles circle_fill.c / circle_cazzillo_fill.cazz /
circle_cazzillo_outline.cazz (centre 160,100, r=40, white on
black), runs each in VICE PAL warp, takes a monitor
screenshot plus a RAM dump, crops the circle area
(bitmap x 112..207, y 52..147; screenshot offset
32,35 verified byte-exact against the dump), enlarges
x6 nearest-neighbour so single pixels are visible,
and composes labelled panels. The diff panel is an
extra: red = Oscar-only pixels, blue = Cazzillo-only.

Run: source ~/workspace/cazzillo-test-env/setup.sh
     python3 bench/oscar-gfx/make_circle_shots.py
Outputs (committed as suite evidence):
  circle_oscar.png, circle_cazzillo.png,
  circle_compare.png
"""
import os
import re
import shutil
import subprocess
import sys

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, "..", ".."))
OSCAR = os.environ.get(
    "OSCAR64",
    os.path.expanduser("~/workspace/oscar64-src/bin/oscar64"))
VICE_DIR = os.environ.get("CAZZ_VICE_DIRECTORY")
if not VICE_DIR:
    sys.exit("CAZZ_VICE_DIRECTORY unset: source setup.sh")

CROP = (112, 52, 208, 148)          # bitmap coords, 96x96
SHOT_OFF = (32, 35)                 # bitmap origin in screenshot
SCALE = 6


def run(cmd, cwd=ROOT):
    p = subprocess.run(cmd, cwd=cwd, capture_output=True, text=True)
    if p.returncode != 0:
        sys.exit(f"{' '.join(cmd)} failed:\n{p.stdout}{p.stderr}")
    return p.stdout + p.stderr


def vice_shot(prg, break_addr, tag):
    shot = f"/tmp/circle_{tag}.png"
    dump = f"/tmp/circle_{tag}.bin"
    # Delete the break and step a full frame so the
    # screenshot is not torn mid-raster.
    cmds = (f'del 1\nstep 8000\nscreenshot "{shot}" 2\nbank ram\n'
            f'bsave "{dump}" 0 $0000 $ffff\nquit\n')
    subprocess.run(
        ["xvfb-run", "-a", "x64sc", "-console", "-nativemonitor",
         "-warp", "-pal", "-model", "c64", "-sounddev", "dummy",
         "-autostartprgmode", "1", "-autostart", prg,
         "-initbreak", hex(break_addr),
         "-limitcycles", "400000000", "-directory", VICE_DIR],
        input=cmds, capture_output=True, text=True, timeout=120)
    mem = open(dump, "rb").read()
    if len(mem) < 65536:
        sys.exit(f"no RAM dump for {tag}")
    return Image.open(shot).convert("RGB"), mem


def crop_panel(shot, crop=CROP, scale=SCALE):
    x0, y0, x1, y1 = crop
    box = (x0 + SHOT_OFF[0], y0 + SHOT_OFF[1],
           x1 + SHOT_OFF[0], y1 + SHOT_OFF[1])
    return shot.crop(box).resize(
        ((x1 - x0) * scale, (y1 - y0) * scale), Image.NEAREST)


def bitmap_px(mem, x, y):
    off = 0xE000 + (y & 248) * 40 + (x & 0xFFF8) + (y & 7)
    return bool(mem[off] & (128 >> (x & 7)))


def diff_panel(mem_a, mem_b):
    x0, y0, x1, y1 = CROP
    img = Image.new("RGB", (x1 - x0, y1 - y0), (0, 0, 0))
    only_a = only_b = 0
    for y in range(y0, y1):
        for x in range(x0, x1):
            a, b = bitmap_px(mem_a, x, y), bitmap_px(mem_b, x, y)
            if a and b:
                img.putpixel((x - x0, y - y0), (90, 90, 90))
            elif a:
                img.putpixel((x - x0, y - y0), (255, 40, 40))
                only_a += 1
            elif b:
                img.putpixel((x - x0, y - y0), (60, 120, 255))
                only_b += 1
    return (img.resize(((x1 - x0) * SCALE, (y1 - y0) * SCALE),
                       Image.NEAREST), only_a, only_b)


def labelled(panels):
    """panels: list of (image, title, subtitle)"""
    try:
        font = ImageFont.truetype(
            "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf", 30)
        small = ImageFont.truetype(
            "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", 22)
    except OSError:
        font = small = ImageFont.load_default()
    w = sum(p[0].width for p in panels) + 16 * (len(panels) + 1)
    h = panels[0][0].height + 120
    out = Image.new("RGB", (w, h), (24, 24, 24))
    d = ImageDraw.Draw(out)
    x = 16
    for img, title, sub in panels:
        d.text((x, 12), title, fill=(255, 255, 255), font=font)
        d.text((x, 52), sub, fill=(190, 190, 190), font=small)
        out.paste(img, (x, 96))
        x += img.width + 16
    return out


# --- compile -------------------------------------------------------
run(["deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
     "bench/oscar-gfx/circle_cazzillo_fill.cazz"])
sym = open(os.path.join(HERE, "circle_cazzillo_fill.sym")).read()
cazz_break = int(re.search(r"^END_PRG\s+([0-9a-fA-F]+)", sym, re.M).group(1), 16)
shutil.move(os.path.join(HERE, "circle_cazzillo_fill.prg"), "/tmp/circle_cazzillo.prg")

run(["deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
     "bench/oscar-gfx/circle_cazzillo_outline.cazz"])
sym = open(os.path.join(HERE, "circle_cazzillo_outline.sym")).read()
outline_break = int(re.search(r"^END_PRG\s+([0-9a-fA-F]+)", sym, re.M).group(1), 16)
shutil.move(os.path.join(HERE, "circle_cazzillo_outline.prg"), "/tmp/circle_outline.prg")

run([OSCAR, "-O3", "-n", "circle_oscar_fill.c"], cwd=HERE)
lbl = open(os.path.join(HERE, "circle_oscar_fill.lbl")).read()
oscar_break = int(re.search(r"al ([0-9a-fA-F]+) \.finished", lbl).group(1), 16)
shutil.move(os.path.join(HERE, "circle_oscar_fill.prg"), "/tmp/circle_oscar.prg")

# --- run + shoot ---------------------------------------------------
oscar_shot, oscar_mem = vice_shot("/tmp/circle_oscar.prg", oscar_break, "oscar")
cazz_shot, cazz_mem = vice_shot("/tmp/circle_cazzillo.prg", cazz_break, "cazzillo")
outline_shot, _ = vice_shot("/tmp/circle_outline.prg", outline_break, "outline")

for name, mem in [("oscar", oscar_mem), ("cazzillo", cazz_mem)]:
    n = sum(bitmap_px(mem, x, y) for y in range(200) for x in range(320))
    print(f"{name} fill-circle r=40 pixels: {n}")

diff, only_oscar, only_cazz = diff_panel(oscar_mem, cazz_mem)
print(f"diff: oscar-only {only_oscar}, cazzillo-only {only_cazz}")

labelled([(crop_panel(oscar_shot), "Oscar64",
           "bm_circle_fill r=40")]).save(
    os.path.join(HERE, "circle_oscar.png"))
labelled([(crop_panel(cazz_shot), "Cazzillo",
           "fill-circle r=40")]).save(
    os.path.join(HERE, "circle_cazzillo.png"))
labelled([
    (crop_panel(oscar_shot), "Oscar64", "bm_circle_fill r=40"),
    (crop_panel(cazz_shot), "Cazzillo", "fill-circle r=40"),
    (crop_panel(outline_shot), "Cazzillo", "circle outline r=40 (Oscar n/a)"),
    (diff, "Difference (extra)",
     f"red Oscar-only {only_oscar}, blue Cazzillo-only {only_cazz}"),
]).save(os.path.join(HERE, "circle_compare.png"))
# Small radii, where the r+1/2 rule matters most:
# r=5 at (48,32), r=7 at (272,32) in both programs.
for r, cx in [(5, 48), (7, 272)]:
    for name, mem in [("oscar", oscar_mem), ("cazzillo", cazz_mem)]:
        n = sum(bitmap_px(mem, x, y)
                for y in range(32 - r - 2, 32 + r + 3)
                for x in range(cx - r - 2, cx + r + 3))
        print(f"{name} fill-circle r={r} pixels: {n}")
labelled([
    (crop_panel(oscar_shot, (40, 24, 56, 40), 24),
     "Oscar64", "bm_circle_fill r=5"),
    (crop_panel(cazz_shot, (40, 24, 56, 40), 24),
     "Cazzillo", "fill-circle r=5"),
    (crop_panel(oscar_shot, (262, 22, 282, 42), 19),
     "Oscar64", "bm_circle_fill r=7"),
    (crop_panel(cazz_shot, (262, 22, 282, 42), 19),
     "Cazzillo", "fill-circle r=7"),
]).save(os.path.join(HERE, "circle_compare_small.png"))
print("wrote circle_oscar.png circle_cazzillo.png circle_compare.png "
      "circle_compare_small.png")
