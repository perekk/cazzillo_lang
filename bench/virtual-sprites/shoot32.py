#!/usr/bin/env python3
# Screenshot proof for demo 217 (32 virtual sprites):
# compile the moving demo and a static variant
# (step 0), run each in the VICE GUI under Xvfb,
# grab frames with ffmpeg x11grab (the monitor
# screenshot only renders current channel
# registers, so it cannot show a multiplexed
# frame), count connected non-black components
# per frame and keep the best frame cropped to
# the display. Prints the component count and
# per-row counts for the kept frames.
#
# Run: source ~/workspace/cazzillo-test-env/setup.sh
#      python3 bench/virtual-sprites/shoot32.py
import os, subprocess, sys, tempfile, time
from collections import deque
import numpy as np
from PIL import Image

root = os.path.join(os.path.dirname(__file__), "..", "..")
root = os.path.abspath(root)
demo = os.path.join(root, "examples/c64/217_C64_virtual_sprites_32.cazz")
outdir = os.path.join(root, "bench/virtual-sprites")

def run(cmd, **kw):
    subprocess.run(cmd, check=True, cwd=root, **kw)

def compile_src(src_path):
    run(["deno", "run", "--allow-all", "cazz.ts", "c64",
         "compile", src_path],
        stdout=subprocess.DEVNULL)
    return src_path.replace(".cazz", ".prg")

def components(im):
    # Exclude VICE chrome: menu above, status below.
    sub = im[110:600, :]
    mask = sub.sum(axis=2) > 60
    seen = np.zeros(mask.shape, bool)
    comps = []
    H, W = mask.shape
    ys, xs = np.where(mask)
    for y, x in zip(ys, xs):
        if seen[y, x]:
            continue
        q = deque([(y, x)]); seen[y, x] = True; pts = []
        while q:
            cy, cx = q.popleft(); pts.append((cy, cx))
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < H and 0 <= nx < W \
                            and mask[ny, nx] and not seen[ny, nx]:
                        seen[ny, nx] = True; q.append((ny, nx))
        if len(pts) >= 20:
            comps.append(pts)
    return comps

def shoot(prg, tag, tmp):
    disp = ":97"
    env = dict(os.environ, DISPLAY=disp)
    xvfb = subprocess.Popen(
        ["Xvfb", disp, "-screen", "0", "1024x768x24"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)
    vice = subprocess.Popen(
        ["x64sc", "-pal", "-model", "c64", "-sounddev", "dummy",
         "-autostartprgmode", "1", "-autostart", prg,
         "-directory", os.environ["CAZZ_VICE_DIRECTORY"]],
        env=env, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        time.sleep(7)
        run(["ffmpeg", "-y", "-loglevel", "error", "-f", "x11grab",
             "-video_size", "1024x768", "-framerate", "50",
             "-i", disp, "-frames:v", "60",
             os.path.join(tmp, tag + "_%03d.png")], env=env)
    finally:
        vice.terminate(); xvfb.terminate()
    best = None
    for i in range(1, 61):
        path = os.path.join(tmp, f"{tag}_{i:03d}.png")
        im = np.array(Image.open(path).convert("RGB")).astype(int)
        comps = components(im)
        areas = sorted(len(c) for c in comps)
        # Prefer exactly 32, then the largest smallest
        # component (least tearing/clipping).
        score = (len(comps) == 32, -abs(len(comps) - 32),
                 areas[0] if areas else 0)
        if best is None or score > best[0]:
            best = (score, path, comps)
    score, path, comps = best
    im = Image.open(path).convert("RGB")
    # Crop to the display: component bbox padded,
    # clamped inside the chrome-free band.
    pts = [p for c in comps for p in c]
    x0 = max(0, min(p[1] for p in pts) - 30)
    x1 = min(1024, max(p[1] for p in pts) + 30)
    y0 = max(100, min(p[0] for p in pts) + 110 - 25)
    y1 = min(610, max(p[0] for p in pts) + 110 + 25)
    out = os.path.join(outdir, f"demo217_{tag}.png")
    im.crop((x0, y0, x1, y1)).save(out)
    rows = {}
    for c in comps:
        r = min(p[0] for p in c) // 90
        rows[r] = rows.get(r, 0) + 1
    areas = sorted(len(c) for c in comps)
    print(f"{tag}: {len(comps)} components, per-row "
          f"{[rows[k] for k in sorted(rows)]}, area "
          f"min {areas[0]} max {areas[-1]}, frame "
          f"{os.path.basename(path)} -> {out}")
    return len(comps)

with tempfile.TemporaryDirectory(prefix="cazz-shoot32-") as tmp:
    src = open(demo).read()
    static = os.path.join(tmp, "demo217_static.cazz")
    open(static, "w").write(src.replace("'step 1", "'step 0"))
    n_static = shoot(compile_src(static), "static32", tmp)
    n_moving = shoot(compile_src(demo), "moving32", tmp)
print(f"static {n_static}/32, moving {n_moving}/32")
sys.exit(0 if n_static == 32 and n_moving == 32 else 1)
