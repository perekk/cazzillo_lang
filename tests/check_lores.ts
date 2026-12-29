// Lores 80x50 check: one probe program, one compile,
// one VICE warp run, RAM dump compared against an
// oracle computed here independently of the library:
// text screen $0400 (1000 bytes) and color RAM $D800
// (1000 bytes, low nibble). Bench CIA cycles stored
// by the probe at $C800 are printed, not asserted.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/check_lores.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-lores-" });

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
  "tests/graphics_lores_probe.cazz",
]);
console.log(compileOut.trim().split("\n").pop());
const sym = await Deno.readTextFile(`${root}tests/graphics_lores_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/lores.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/graphics_lores_probe.prg`,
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
const WHITE = 1, RED = 2, CYAN = 3, PURPLE = 4, GREEN = 5, YELLOW = 7;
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
console.log(`point 0 0 stored: ${mem[51212]} (want 1)`);
// clear-graphics is CLS + colour fill: cursor vars
// CURX/CURY/CURSOR homed (0,0,$0400), print after it
// lands top-left ('A' = screen code 1 at $0400).
const cursor = [mem[51224], mem[51225], mem[51226], mem[51227]];
console.log(`cursor after clear: ${cursor} (want 0,0,0,4), ` +
  `print-after-clear cell: ${mem[51228]} (want 1)`);
const cursorBad = cursor.join() !== "0,0,0,4" || mem[51228] !== 1;
if (screenBad || colorBad || mem[51212] !== 1 || cursorBad)
  throw new Error(`lores oracle FAILED: screen ${screenBad}/1000 color ${colorBad}/1000 cursor ${cursorBad}`);
console.log("ok   lores oracle screen 1000/1000 color 1000/1000");
