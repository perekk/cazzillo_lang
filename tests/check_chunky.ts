// Chunky 80x50 check: one probe program, one compile,
// one VICE warp run, RAM dump compared against an
// oracle computed here independently of the library:
// text screen $0400 (1000 bytes) and color RAM $D800
// (1000 bytes, low nibble). Bench CIA cycles stored
// by the probe at $C800 are printed, not asserted.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/check_chunky.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-chunky-" });

async function run(cmd: string[]): Promise<string> {
  const p = new Deno.Command(cmd[0], {
    args: cmd.slice(1), cwd: root, stdout: "piped", stderr: "piped",
  });
  const out = await p.output();
  const text = new TextDecoder().decode(out.stdout) +
    new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd.join(" ")} failed:\n${text}`);
  return text;
}

const compileOut = await run([
  "deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
  "tests/graphics_chunky_probe.cazz",
]);
console.log(compileOut.trim().split("\n").pop());
const sym = await Deno.readTextFile(`${root}tests/graphics_chunky_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/chunky.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/graphics_chunky_probe.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "200000000",
    "-directory", viceDir,
  ],
  stdin: "piped", stdout: "piped", stderr: "piped",
});
const child = vice.spawn();
const writer = child.stdin.getWriter();
await writer.write(new TextEncoder().encode([
  "bank ram", `bsave "${dump}" 0 $0000 $ffff`, "quit", "",
].join("\n")));
await writer.close();
await child.output();
const mem = await Deno.readFile(dump);
if (mem.length < 65536) throw new Error("no RAM dump: probe did not reach END_PRG");

// ---- oracle -------------------------------------------------
const QUAD = [32,126,124,226,123,97,255,236,108,127,225,251,98,252,254,160];
const grid = new Uint8Array(80 * 50);
const cells = new Uint8Array(1000).fill(1);
const WHITE = 1, RED = 2, CYAN = 3, PURPLE = 4, GREEN = 5, BLUE = 6, YELLOW = 7;
let cur = WHITE;
function plot(x: number, y: number, raw = false) {
  if (x < 0 || x >= 80 || y < 0 || y >= 50) return;
  grid[y * 80 + x] = 1;
  if (!raw) cells[(y >> 1) * 40 + (x >> 1)] = cur;
}
function unplot(x: number, y: number) {
  if (x < 0 || x >= 80 || y < 0 || y >= 50) return;
  grid[y * 80 + x] = 0;
}
function line(x1: number, y1: number, x2: number, y2: number, raw = false) {
  let x = x1, y = y1;
  const dx = Math.abs(x2 - x1), sx = x1 < x2 ? 1 : -1;
  const dy = -Math.abs(y2 - y1), sy = y1 < y2 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    plot(x, y, raw);
    if (x === x2 && y === y2) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
}
function hline(x1: number, x2: number, y: number) {
  for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) plot(x, y);
}
function vline(x: number, y1: number, y2: number) {
  for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) plot(x, y);
}
function rect(x: number, y: number, w: number, h: number) {
  hline(x, x + w - 1, y); hline(x, x + w - 1, y + h - 1);
  vline(x, y, y + h - 1); vline(x + w - 1, y, y + h - 1);
}
function fillRect(x: number, y: number, w: number, h: number) {
  for (let r = y; r < y + h; r++) hline(x, x + w - 1, r);
}
function circle(cx: number, cy: number, r: number) {
  let x = r, y = 0, err = 1 - r;
  while (x >= y) {
    plot(cx + x, cy + y); plot(cx - x, cy + y);
    plot(cx + x, cy - y); plot(cx - x, cy - y);
    plot(cx + y, cy + x); plot(cx - y, cy + x);
    plot(cx + y, cy - x); plot(cx - y, cy - x);
    y++;
    if (err < 0) err += y * 2 + 1;
    else { x--; err += (y - x) * 2 + 1; }
  }
}
function fillCircle(cx: number, cy: number, r: number) {
  for (let dy = 0; dy <= r; dy++) {
    const half = Math.floor(Math.sqrt(r * r + r - dy * dy));
    hline(cx - half, cx + half, cy + dy);
    if (dy > 0) hline(cx - half, cx + half, cy - dy);
  }
}
// scene, same order as the probe
cur = WHITE; cells.fill(cur);
cur = YELLOW;
line(0, 0, 79, 49);
cur = CYAN;
line(79, 0, 0, 49);
line(-10, 60, 90, -10);
cur = WHITE;
rect(4, 4, 72, 42);
cur = GREEN;
fillRect(10, 30, 16, 12);
cur = WHITE;
circle(24, 16, 10);
cur = RED;
fillCircle(56, 16, 9);
plot(1, 1, true);
line(2, 47, 20, 40, true);
cur = PURPLE;
plot(70, 5);
unplot(40, 25);
// blit/grab oracle, from the documented array format:
// bit plane ceil(w/8)*h bytes MSB-left, then one
// colour byte per touched screen cell, row by row.
type Plane = { bits: Uint8Array; colors: Uint8Array; stride: number };
function grab(x: number, y: number, w: number, h: number): Plane {
  const stride = Math.ceil(w / 8);
  const bits = new Uint8Array(stride * h);
  const cx0 = Math.floor(x / 2), cx1 = Math.floor((x + w - 1) / 2);
  const cy0 = Math.floor(y / 2), cy1 = Math.floor((y + h - 1) / 2);
  const colors = new Uint8Array((cx1 - cx0 + 1) * (cy1 - cy0 + 1));
  for (let r = 0; r < h; r++)
    for (let c = 0; c < w; c++) {
      const qx = x + c, qy = y + r;
      if (qx >= 0 && qx < 80 && qy >= 0 && qy < 50 && grid[qy * 80 + qx])
        bits[r * stride + (c >> 3)] |= 128 >> (c & 7);
    }
  let ci = 0;
  for (let cy = cy0; cy <= cy1; cy++)
    for (let cx = cx0; cx <= cx1; cx++, ci++)
      colors[ci] = cx >= 0 && cx < 40 && cy >= 0 && cy < 25
        ? cells[cy * 40 + cx] : 0;
  return { bits, colors, stride };
}
function blit(p: Plane, x: number, y: number, w: number, h: number,
    mode: "set" | "clear" | "xor" | "OR" | "AND") {
  const cx0 = Math.floor(x / 2), cx1 = Math.floor((x + w - 1) / 2);
  const cy0 = Math.floor(y / 2), cy1 = Math.floor((y + h - 1) / 2);
  let ci = 0;
  for (let cy = cy0; cy <= cy1; cy++)
    for (let cx = cx0; cx <= cx1; cx++, ci++) {
      let smask = 0;
      for (let q = 0; q < 4; q++) {
        const qx = cx * 2 + (q & 1), qy = cy * 2 + (q >> 1);
        if (qx < x || qx >= x + w || qy < y || qy >= y + h) continue;
        const c = qx - x, r = qy - y;
        const bit = p.bits[r * p.stride + (c >> 3)] >> (7 - (c & 7)) & 1;
        if (qx >= 0 && qx < 80 && qy >= 0 && qy < 50) {
          const i = qy * 80 + qx;
          if (mode === "set") grid[i] = bit;
          else if (mode === "clear") grid[i] &= bit ^ 1;
          else if (mode === "xor") grid[i] ^= bit;
          else if (mode === "OR") grid[i] |= bit;
          else grid[i] &= bit;
        }
        if (bit) smask |= 1 << q;
      }
      if (cx >= 0 && cx < 40 && cy >= 0 && cy < 25 &&
          (mode === "set" || (mode === "OR" && smask > 0)))
        cells[cy * 40 + cx] = p.colors[ci];
    }
}
const bg = grab(-3, 41, 20, 12);
cur = BLUE;
fillRect(0, 40, 18, 10);
blit(bg, -3, 41, 20, 12, "set");
cur = BLUE;
fillRect(58, 34, 12, 10);
const spr: Plane = {
  bits: new Uint8Array([231, 153, 255, 126, 60, 24]),
  colors: new Uint8Array([
    2, 2, 3, 3, 2, 7, 7, 3, 5, 5, 5, 5,
    4, 5, 5, 4, 9, 7, 7, 9, 9, 1, 1, 9]),
  stride: 1,
};
blit(spr, 60, 36, 8, 6, "OR");
blit(spr, 60, 36, 8, 6, "clear");
blit(spr, 20, 36, 8, 6, "xor");
blit(spr, 20, 36, 8, 6, "AND");
const bgodd = grab(31, 15, 24, 12);
cur = BLUE;
fillRect(30, 14, 26, 14);
blit(bgodd, 31, 15, 24, 12, "set");
blit(spr, 21, 37, 8, 6, "OR");

let screenBad = 0, colorBad = 0;
for (let cy = 0; cy < 25; cy++) {
  for (let cx = 0; cx < 40; cx++) {
    const mask = grid[(cy * 2) * 80 + cx * 2] |
      grid[(cy * 2) * 80 + cx * 2 + 1] << 1 |
      grid[(cy * 2 + 1) * 80 + cx * 2] << 2 |
      grid[(cy * 2 + 1) * 80 + cx * 2 + 1] << 3;
    const want = QUAD[mask];
    const got = mem[0x400 + cy * 40 + cx];
    if (got !== want) {
      if (screenBad < 10)
        console.log(`screen cell ${cx},${cy}: got ${got} want ${want} mask ${mask}`);
      screenBad++;
    }
    const cgot = mem[51456 + cy * 40 + cx] & 15;
    if (cgot !== cells[cy * 40 + cx]) {
      if (colorBad < 10)
        console.log(`color cell ${cx},${cy}: got ${cgot} want ${cells[cy * 40 + cx]}`);
      colorBad++;
    }
  }
}
const longAt = (a: number) =>
  mem[a] + mem[a + 1] * 256 + mem[a + 2] * 65536 + mem[a + 3] * 16777216;
console.log(`bench cycles: 100 lines ${longAt(51200)}, ` +
  `100 fill-rect 20x12 ${longAt(51204)}, 1000 rawplot Byte ${longAt(51208)}, ` +
  `1000 plot Byte ${longAt(51216)}, 100 clear-graphics ${longAt(51220)}`);
console.log(`bench cycles: 100 blit set 16x16 ${longAt(51232)}, ` +
  `100 blit OR 16x16 ${longAt(51236)}, 100 grab 16x16 ${longAt(51240)}`);
console.log(`bench cycles: 100 blit set 24x12 odd ${longAt(51244)}, ` +
  `100 blit OR 24x12 odd ${longAt(51248)}, 100 grab 24x12 odd ${longAt(51252)}`);
console.log(`point 0 0 stored: ${mem[51212]} (want 1)`);
// clear-graphics is CLS + colour fill: cursor vars
// CURX/CURY/CURSOR homed (0,0,$0400), print after it
// lands top-left ('A' = screen code 1 at $0400).
const cursor = [mem[51224], mem[51225], mem[51226], mem[51227]];
console.log(`cursor after clear: ${cursor} (want 0,0,0,4), ` +
  `print-after-clear cell: ${mem[51228]} (want 1)`);
const cursorBad = cursor.join() !== "0,0,0,4" || mem[51228] !== 1;
if (screenBad || colorBad || mem[51212] !== 1 || cursorBad)
  throw new Error(`chunky oracle FAILED: screen ${screenBad}/1000 color ${colorBad}/1000 cursor ${cursorBad}`);
console.log("ok   chunky oracle screen 1000/1000 color 1000/1000");
