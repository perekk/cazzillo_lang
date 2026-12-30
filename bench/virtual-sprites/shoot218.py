#!/usr/bin/env python3
# Screenshot proof for demo 218 (8 -> 9 numbered
# circles): run the demo in the VICE GUI under
# Xvfb, grab 60 frames, count connected non-black
# components (expect 8), send SPACE as an X11 key
# event to the VICE window (key-down? reads the
# CIA matrix, so the key must really go down),
# grab 60 more frames (expect 9). Keeps the best
# frame of each phase cropped to the display and
# prints the per-frame component distribution as
# a flicker/tearing proxy: frames showing the
# full count over frames grabbed (orbit overlaps
# can merge two discs into one component, so a
# frame below the count is not by itself flicker;
# a frame above it would be tearing).
#
# Run: source ~/workspace/cazzillo-test-env/setup.sh
#      python3 bench/virtual-sprites/shoot218.py
import ctypes, os, subprocess, sys, tempfile, time
from collections import Counter, deque
import numpy as np
from PIL import Image

root = os.path.abspath(os.path.join(
    os.path.dirname(__file__), "..", ".."))
prg = os.path.join(
    root, "examples/c64/218_C64_virtual_sprites_9.prg")
outdir = os.path.join(root, "bench/virtual-sprites")
disp = ":98"

def components(im):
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

def grab(tmp, tag, env):
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-f", "x11grab",
         "-video_size", "1024x768", "-framerate", "50",
         "-i", disp, "-frames:v", "60",
         os.path.join(tmp, tag + "_%03d.png")],
        check=True, env=env)
    frames = []
    for i in range(1, 61):
        path = os.path.join(tmp, f"{tag}_{i:03d}.png")
        im = np.array(Image.open(path).convert("RGB")).astype(int)
        frames.append((path, components(im)))
    return frames

def report(frames, want, tag):
    dist = Counter(len(c) for _, c in frames)
    full = dist.get(want, 0)
    print(f"{tag}: components/frame {dict(sorted(dist.items()))}"
          f" full {full}/60")
    best = None
    for path, comps in frames:
        areas = sorted(len(c) for c in comps)
        score = (len(comps) == want, -abs(len(comps) - want),
                 areas[0] if areas else 0)
        if best is None or score > best[0]:
            best = (score, path, comps)
    _, path, comps = best
    im = Image.open(path).convert("RGB")
    pts = [p for c in comps for p in c]
    x0 = max(0, min(p[1] for p in pts) - 30)
    x1 = min(1024, max(p[1] for p in pts) + 30)
    y0 = max(100, min(p[0] for p in pts) + 110 - 25)
    y1 = min(610, max(p[0] for p in pts) + 110 + 25)
    out = os.path.join(outdir, f"demo218_{tag}.png")
    im.crop((x0, y0, x1, y1)).save(out)
    areas = sorted(len(c) for c in comps)
    print(f"{tag}: best {len(comps)} components, area "
          f"min {areas[0]} max {areas[-1]}, frame "
          f"{os.path.basename(path)} -> {out}")
    return len(comps), full

def send_space():
    # Focus the VICE window via libX11, then press
    # SPACE through the XTEST extension (raw X11
    # protocol, no libXtst here): a synthetic
    # XSendEvent key is ignored by GTK, XTEST is a
    # real device event and reaches the CIA matrix.
    import socket, struct
    x11 = ctypes.CDLL("libX11.so.6")
    x11.XOpenDisplay.restype = ctypes.c_void_p
    dpy = x11.XOpenDisplay(disp.encode())
    assert dpy, "no display"
    root_win = x11.XDefaultRootWindow(ctypes.c_void_p(dpy))
    r, parent = ctypes.c_ulong(), ctypes.c_ulong()
    kids, nkids = ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()
    x11.XQueryTree(ctypes.c_void_p(dpy), root_win,
                   ctypes.byref(r), ctypes.byref(parent),
                   ctypes.byref(kids), ctypes.byref(nkids))
    win, best_area = None, 0
    for _try in range(60):
        if nkids.value:
            break
        time.sleep(0.5)
        x11.XQueryTree(ctypes.c_void_p(dpy), root_win,
                       ctypes.byref(r), ctypes.byref(parent),
                       ctypes.byref(kids),
                       ctypes.byref(nkids))
    for i in range(nkids.value):
        x, y = ctypes.c_int(), ctypes.c_int()
        w, h = ctypes.c_uint(), ctypes.c_uint()
        bw, depth = ctypes.c_uint(), ctypes.c_uint()
        x11.XGetGeometry(ctypes.c_void_p(dpy), kids[i],
                         ctypes.byref(r), ctypes.byref(x),
                         ctypes.byref(y), ctypes.byref(w),
                         ctypes.byref(h), ctypes.byref(bw),
                         ctypes.byref(depth))
        if w.value * h.value > best_area:
            best_area, win = w.value * h.value, kids[i]
    print(f"VICE window {win:#x} area {best_area}")
    x11.XSetInputFocus(ctypes.c_void_p(dpy), win, 1, 0)
    x11.XRaiseWindow(ctypes.c_void_p(dpy), win)
    keycode = x11.XKeysymToKeycode(ctypes.c_void_p(dpy), 0x20)
    x11.XFlush(ctypes.c_void_p(dpy))
    x11.XCloseDisplay(ctypes.c_void_p(dpy))
    time.sleep(0.3)
    s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    s.connect("/tmp/.X11-unix/X" + disp[1:])
    s.sendall(struct.pack("<BBHHHHH", ord("l"), 0, 11, 0,
                          0, 0, 0))
    head = s.recv(8)
    assert head[0] == 1, head
    length = struct.unpack("<H", head[6:8])[0]
    body = b""
    while len(body) < length * 4:
        body += s.recv(length * 4 - len(body))
    name = b"XTEST"
    s.sendall(struct.pack("<BBHH", 98, 0, 4, len(name))
              + b"\0\0" + name + b"\0\0\0")
    rep = s.recv(32)
    assert rep[0] == 1 and rep[8] == 1, rep.hex()
    xtest_op = rep[9]
    def fake(etype):
        req = struct.pack("<BBH", xtest_op, 2, 9)
        req += struct.pack("<BBH", etype, keycode, 0)
        req += struct.pack("<I", 0)
        req += struct.pack("<I", root_win)
        req += struct.pack("<I", 0)
        req += struct.pack("<hh", 100, 100)
        req += struct.pack("<I", 0)
        req += struct.pack("<H", 0) + b"\0" * 6
        s.sendall(req)
    fake(2)  # KeyPress
    time.sleep(0.6)
    fake(3)  # KeyRelease
    time.sleep(0.2)
    s.close()
    print(f"SPACE keycode {keycode} sent via XTEST")

env = dict(os.environ, DISPLAY=disp)
xvfb = subprocess.Popen(
    ["Xvfb", disp, "-screen", "0", "1024x768x24"],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
vice = subprocess.Popen(
    ["x64sc", "-pal", "-model", "c64", "-sounddev", "dummy",
     "-autostartprgmode", "1", "-autostart", prg,
     "-directory", os.environ["CAZZ_VICE_DIRECTORY"]],
    env=env, stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL)
try:
    with tempfile.TemporaryDirectory(
            prefix="cazz-shoot218-") as tmp:
        time.sleep(8)
        n8, full8 = report(grab(tmp, "before8", env), 8,
                           "before8")
        send_space()
        time.sleep(1)
        n9, full9 = report(grab(tmp, "after9", env), 9,
                           "after9")
finally:
    vice.terminate(); xvfb.terminate()
print(f"before {n8}/8 (full {full8}/60), "
      f"after {n9}/9 (full {full9}/60)")
sys.exit(0 if n8 == 8 and n9 == 9 else 1)
