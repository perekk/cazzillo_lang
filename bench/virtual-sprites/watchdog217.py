#!/usr/bin/env python3
# Watchdog: run demo 217 via Perekk's route binary
# (x64 -silent file.prg), capture GUI frames for
# SECONDS, count sprite components per frame and
# identical-frame runs (frozen screen detection).
import os, subprocess, sys, time, hashlib
from collections import deque
import numpy as np
from PIL import Image

root = os.path.abspath(os.path.join(os.path.dirname(__file__), "..", ".."))
prg = os.environ.get("PRG", os.path.join(root, "examples/c64/217_C64_virtual_sprites_32.prg"))
seconds = int(sys.argv[1]) if len(sys.argv) > 1 else 20
binary = sys.argv[2] if len(sys.argv) > 2 else "x64"
tmp = "/tmp/watchdog217"
os.makedirs(tmp, exist_ok=True)
disp = ":98"
env = dict(os.environ, DISPLAY=disp)
xvfb = subprocess.Popen(["Xvfb", disp, "-screen", "0", "1024x768x24"],
                        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
args = [binary, "-silent", prg] if binary == "x64" else \
    [binary, "-pal", "-model", "c64", "-sounddev", "dummy",
     "-autostartprgmode", os.environ.get("AUTOSTARTMODE","1"), "-autostart", prg]
vice = subprocess.Popen(args + ["-directory",
                         os.environ["CAZZ_VICE_DIRECTORY"]],
                        env=env, stdout=subprocess.DEVNULL,
                        stderr=subprocess.DEVNULL)
try:
    time.sleep(4)
    subprocess.run(["ffmpeg", "-y", "-loglevel", "error", "-f", "x11grab",
                    "-video_size", "1024x768", "-framerate", "25",
                    "-i", disp, "-t", str(seconds),
                    os.path.join(tmp, "f_%04d.png")],
                   env=env, check=True)
finally:
    vice.terminate(); xvfb.terminate()

def components(im):
    sub = im[110:600, :]
    mask = sub.sum(axis=2) > 60
    seen = np.zeros(mask.shape, bool)
    comps = 0
    H, W = mask.shape
    ys, xs = np.where(mask)
    for y, x in zip(ys, xs):
        if seen[y, x]:
            continue
        q = deque([(y, x)]); seen[y, x] = True; n = 0
        while q:
            cy, cx = q.popleft(); n += 1
            for dy in (-1, 0, 1):
                for dx in (-1, 0, 1):
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < H and 0 <= nx < W and mask[ny, nx] \
                            and not seen[ny, nx]:
                        seen[ny, nx] = True; q.append((ny, nx))
        if n >= 20:
            comps += 1
    return comps

files = sorted(f for f in os.listdir(tmp) if f.startswith("f_"))
counts, hashes = [], []
for f in files:
    im = Image.open(os.path.join(tmp, f)).convert("RGB")
    counts.append(0 if os.environ.get("FAST") else components(np.array(im).astype(int)))
    hashes.append(hashlib.md5(im.tobytes()).hexdigest())
print(f"frames {len(files)} at 25fps = {len(files)/25:.1f}s binary={binary}")
from collections import Counter
print("component counts:", dict(sorted(Counter(counts).items())))
# identical runs
run = 1
for i in range(1, len(hashes) + 1):
    if i < len(hashes) and hashes[i] == hashes[i - 1]:
        run += 1
    else:
        if run >= 5:
            print(f"frozen run {run} frames ({run/25:.2f}s) ending frame {i} "
                  f"components {counts[i-1]}")
        run = 1
print("counts timeline (per second):")
for s in range(0, len(counts), 25):
    print(s // 25, counts[s:s + 25])
