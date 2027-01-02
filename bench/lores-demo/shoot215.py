#!/usr/bin/env python3
# Demo 215 player-visibility proof: run in VICE GUI
# under Xvfb, hold D via XTEST (key-down? reads the
# CIA matrix, the key must really go down), grab 100
# frames at 50 fps and count the largest connected
# non-black component in the player band (bottom
# text rows). Player stamped every frame => a large
# component in (almost) every grabbed frame; erased
# before the beam reaches its rows => star-sized
# components only while D is held, player back after
# release. Grab tearing can split a frame, so the
# distribution is the evidence, not one frame.
# Run: source ~/workspace/cazzillo-test-env/setup.sh
#      python3 bench/lores-demo/shoot215.py [tag]
import ctypes, os, socket, struct, subprocess, sys
import tempfile, time
from collections import Counter, deque
import numpy as np
from PIL import Image

root = os.path.abspath(os.path.join(
    os.path.dirname(__file__), "..", ".."))
prg = os.path.join(
    root, "examples/c64/215_C64_chunky_ships.prg")
tag = sys.argv[1] if len(sys.argv) > 1 else "held"
disp = ":97"

def largest(im):
    # Player band: text rows 20..23 of 25. In the
    # 1024x768 grab the display sits roughly
    # y 60..610; rows 20..23 => y ~500..588, above
    # the bottom border meter band.
    sub = im[490:552, 225:815]
    mask = sub.sum(axis=2) > 60
    seen = np.zeros(mask.shape, bool)
    best = 0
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
                    if 0 <= ny < H and 0 <= nx < W \
                            and mask[ny, nx] \
                            and not seen[ny, nx]:
                        seen[ny, nx] = True
                        q.append((ny, nx))
        best = max(best, n)
    return best

def grab(tmp, name, env, frames=100):
    subprocess.run(
        ["ffmpeg", "-y", "-loglevel", "error", "-f",
         "x11grab", "-video_size", "1024x768",
         "-framerate", "50", "-i", disp,
         "-frames:v", str(frames),
         os.path.join(tmp, name + "_%03d.png")],
        check=True, env=env)
    areas, paths = [], []
    for i in range(1, frames + 1):
        path = os.path.join(tmp, f"{name}_{i:03d}.png")
        im = np.array(Image.open(path).convert("RGB")).astype(int)
        areas.append(largest(im)); paths.append(path)
    return areas, paths

class XTest:
    def __init__(self):
        x11 = ctypes.CDLL("libX11.so.6")
        x11.XOpenDisplay.restype = ctypes.c_void_p
        dpy = x11.XOpenDisplay(disp.encode())
        assert dpy, "no display"
        self.root_win = x11.XDefaultRootWindow(
            ctypes.c_void_p(dpy))
        r, parent = ctypes.c_ulong(), ctypes.c_ulong()
        kids, nkids = ctypes.POINTER(ctypes.c_ulong)(), ctypes.c_uint()
        win, best_area = None, 0
        for _ in range(60):
            x11.XQueryTree(ctypes.c_void_p(dpy),
                           self.root_win, ctypes.byref(r),
                           ctypes.byref(parent),
                           ctypes.byref(kids),
                           ctypes.byref(nkids))
            if nkids.value:
                break
            time.sleep(0.5)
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
        self.x11, self.dpy = x11, dpy
        self.keycode = x11.XKeysymToKeycode(
            ctypes.c_void_p(dpy), ord("d"))
        x11.XFlush(ctypes.c_void_p(dpy))
        time.sleep(0.3)
        s = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        s.connect("/tmp/.X11-unix/X" + disp[1:])
        s.sendall(struct.pack("<BBHHHHH", ord("l"), 0, 11,
                              0, 0, 0, 0))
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
        self.op = rep[9]; self.s = s
        print(f"D keycode {self.keycode} via XTEST")

    def set_key(self, keysym):
        self.keycode = self.x11.XKeysymToKeycode(
            ctypes.c_void_p(self.dpy), keysym)

    def fake(self, etype):
        req = struct.pack("<BBH", self.op, 2, 9)
        req += struct.pack("<BBH", etype, self.keycode, 0)
        req += struct.pack("<I", 0)
        req += struct.pack("<I", self.root_win)
        req += struct.pack("<I", 0)
        req += struct.pack("<hh", 100, 100)
        req += struct.pack("<I", 0)
        req += struct.pack("<H", 0) + b"\0" * 6
        self.s.sendall(req)

env = dict(os.environ, DISPLAY=disp)
xvfb = subprocess.Popen(
    ["Xvfb", disp, "-screen", "0", "1024x768x24"],
    stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
time.sleep(1)
vice = subprocess.Popen(
    ["x64sc", "-pal", "-model", "c64", "-sounddev",
     "dummy", "-autostartprgmode", "1", "-autostart",
     prg, "-directory", os.environ["CAZZ_VICE_DIRECTORY"]],
    env=env, stdout=subprocess.DEVNULL,
    stderr=subprocess.DEVNULL)
try:
    with tempfile.TemporaryDirectory(
            prefix="cazz-shoot215-") as tmp:
        time.sleep(9)
        still, _ = grab(tmp, "still", env, 50)
        xt = XTest()
        # Alternate D/A every 12 frames: px reaches
        # the edge in 15 frames and then px=oldpx,
        # no erase, player visible again even in
        # the buggy order. Motion is the symptom.
        held, paths = [], []
        for cyc in range(4):
            for key in (ord("d"), ord("a")):
                xt.set_key(key); xt.fake(2)
                a, pth = grab(tmp, f"held{cyc}{key}", env, 12)
                held += a; paths += pth
                xt.fake(3); time.sleep(0.1)
        time.sleep(0.6)
        rel, _ = grab(tmp, "released", env, 50)
        # Keep a held frame with median player area.
        order = sorted(range(len(held)),
                       key=lambda i: held[i])
        med = order[len(order) // 2]
        Image.open(paths[med]).crop(
            (0, 40, 1024, 640)).save(os.path.join(
                root, "bench/lores-demo",
                f"demo215_player_{tag}.png"))
        print(f"median held frame {med + 1} area "
              f"{held[med]} -> demo215_player_{tag}.png")
finally:
    vice.terminate(); xvfb.terminate()

for name, areas in [("still", still), ("held D", held),
                    ("released", rel)]:
    big = sum(1 for a in areas if a > 800)
    print(f"{name}: player-sized component "
          f"{big}/{len(areas)} frames, area "
          f"min {min(areas)} median "
          f"{sorted(areas)[len(areas)//2]} "
          f"max {max(areas)}")
