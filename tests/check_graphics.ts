// Dense C64 hi-res graphics check: one probe program,
// one compile, one VICE warp run. The probe benches
// every primitive first (timer results in variables),
// clears, then draws the oracle picture. This script
// reads the RAM dump and compares only the relevant
// zones against an oracle computed here, independently
// of the library: bitmap $E000 (8000 bytes), cell
// colours $C400 (1000 bytes), charset copy $CC00.
// No screenshot is used as verification. Mismatches
// are reported by pixel/cell coordinate. After the
// oracle passes, an FNV-1a checksum over bitmap+cells
// is checked against the golden value for fast
// regression.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/check_graphics.ts
// Bench numbers are emulated milliseconds (KERNAL
// jiffy clock, about 16 ms granularity).

const GOLDEN_CHECKSUM = 2745297865; // pure bitmap + color-box + blit/grab
const GOLDEN_PATTERN_CHECKSUM = 3255791451; // pattern probe

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-gfx-" });

async function run(cmd: string[], cwd = root): Promise<string> {
  const p = new Deno.Command(cmd[0], {
    args: cmd.slice(1), cwd, stdout: "piped", stderr: "piped",
  });
  const out = await p.output();
  const text = new TextDecoder().decode(out.stdout) +
    new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd.join(" ")} failed:\n${text}`);
  return text;
}

async function compileRun(name: string, extra: string[] = []): Promise<Uint8Array> {
  const compileOut = await run([
    "deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
    `tests/${name}.cazz`, "--alloc-report", ...extra,
  ]);
  // Slot margin below the reserved $C400 screen, declared
  // every run: the reserved header makes crossing it a
  // compile error, this line shows how much room is left.
  const slots = compileOut.match(
    /absolute slots: \$C100-\$([0-9A-F]+) \((\d+) bytes/);
  if (!slots) throw new Error(`no absolute slot line compiling ${name}`);
  const slotEnd = parseInt(slots[1], 16);
  if (slotEnd >= 0xC400) {
    throw new Error(`${name} slots end at $${slots[1]}, inside the reserved $C400 screen`);
  }
  console.log(`ok   ${name} slots $C100-$${slots[1]} (${slots[2]} bytes, ${0xC400 - slotEnd - 1} bytes margin below $C400)`);
  const sym = await Deno.readTextFile(`${root}tests/${name}.sym`);
  const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
  if (!endPrg) throw new Error(`END_PRG not in ${name}.sym`);
  const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
  if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
  const dump = `${tmp}/${name}.bin`;
  const vice = new Deno.Command("xvfb-run", {
    args: [
      "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
      "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
      "-autostart", `${root}tests/${name}.prg`,
      "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
      "-limitcycles", "200000000",
      "-directory", viceDir,
    ],
    stdin: "piped", stdout: "piped", stderr: "piped",
  });
  const child = vice.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode([
    "bank ram",
    `bsave "${dump}" 0 $0000 $ffff`,
    "quit", "",
  ].join("\n")));
  await writer.close();
  await child.output();
  const mem = await Deno.readFile(dump);
  if (mem.length < 65536) {
    throw new Error(`no RAM dump for ${name}: probe did not reach END_PRG`);
  }
  return mem;
}

// Two programs: oracle picture and bench. One program
// with both outgrew the variable area below the $C400
// screen as the library grew, and clear-graphics then
// overwrote live variables; the reserved header plus
// shared absolute slots now guard that boundary, and
// the margin is printed on every run.
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
const mem = await compileRun("graphics_probe");
const benchMem = await compileRun("graphics_bench_probe");
const patternMem = await compileRun("graphics_pattern_probe");
const blitSmcMem = await compileRun("graphics_blit_smc_probe", ["--allow-selfmod"]);
const spriteMem = await compileRun("graphics_sprite_probe");

// ---- oracle -------------------------------------------------
let bitmap = new Uint8Array(8000);
let cells = new Uint8Array(1000).fill(0x10);
let fillPat: number[] | null = null;
let linePat = 255;
const BLACK = 0, WHITE = 1, RED = 2, CYAN = 3, PURPLE = 4, GREEN = 5,
  BLUE = 6, YELLOW = 7, ORANGE = 8, BROWN = 9, LIGHT_GREEN = 13,
  LIGHT_BLUE = 14;

function plot(x: number, y: number) {
  if (x < 0 || x >= 320 || y < 0 || y >= 200) return;
  bitmap[(y & 248) * 40 + (x & 0xfff8) + (y & 7)] |= 128 >> (x & 7);
}
// rawplot: pixel only, no clip, no cell colour;
// the probe calls it in a fresh cell while pen is
// RED, so the cell must keep the clear colour.
function rawplot(x: number, y: number) {
  bitmap[(y & 248) * 40 + (x & 0xfff8) + (y & 7)] |= 128 >> (x & 7);
}
function unplot(x: number, y: number) {
  if (x < 0 || x >= 320 || y < 0 || y >= 200) return;
  bitmap[(y & 248) * 40 + (x & 0xfff8) + (y & 7)] &= ~(128 >> (x & 7));
}
function line(x1: number, y1: number, x2: number, y2: number) {
  if (y1 === y2) {
    for (let x = Math.min(x1, x2); x <= Math.max(x1, x2); x++) plot(x, y1);
    return;
  }
  if (x1 === x2) {
    for (let y = Math.min(y1, y2); y <= Math.max(y1, y2); y++) plot(x1, y);
    return;
  }
  let x = x1, y = y1;
  const dx = Math.abs(x2 - x1), sx = x1 < x2 ? 1 : -1;
  const dy = -Math.abs(y2 - y1), sy = y1 < y2 ? 1 : -1;
  let err = dx + dy;
  for (;;) {
    plot(x, y);
    if (x === x2 && y === y2) break;
    const e2 = 2 * err;
    if (e2 >= dy) { err += dy; x += sx; }
    if (e2 <= dx) { err += dx; y += sy; }
  }
}
function rect(x: number, y: number, w: number, h: number) {
  if (w <= 0 || h <= 0) return;
  line(x, y, x + w - 1, y); line(x, y + h - 1, x + w - 1, y + h - 1);
  line(x, y, x, y + h - 1); line(x + w - 1, y, x + w - 1, y + h - 1);
}
function fillRect(x: number, y: number, w: number, h: number) {
  if (w <= 0 || h <= 0) return;
  for (let r = 0; r < h; r++) line(x, y + r, x + w - 1, y + r);
}
function circle(cx: number, cy: number, r: number) {
  if (r < 0) return;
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
const quarter = [
  0, 3, 6, 9, 12, 16, 19, 22, 25, 28, 31, 34, 37, 40, 43, 46,
  49, 51, 54, 57, 60, 63, 65, 68, 71, 73, 76, 78, 81, 83, 85, 88,
  90, 92, 94, 96, 98, 100, 102, 104, 106, 107, 109, 111, 112, 113, 115, 116,
  117, 118, 120, 121, 122, 122, 123, 124, 125, 125, 126, 126, 126, 127, 127, 127, 127,
];
function sinT(angle: number): number {
  angle &= 255;
  const q = angle >> 6, off = angle & 63;
  const v = (q & 1) === 0 ? quarter[off] : quarter[64 - off];
  return q >= 2 ? -v : v;
}
const cosT = (angle: number) => sinT(angle + 64);
const truncDiv = (a: number, b: number) => Math.trunc(a / b);

function circleSine(cx: number, cy: number, r: number) {
  for (let angle = 0; angle <= 32; angle++) {
    const x = truncDiv(r * cosT(angle) + 63, 127);
    const y = truncDiv(r * sinT(angle) + 63, 127);
    plot(cx + x, cy + y); plot(cx - x, cy + y);
    plot(cx + x, cy - y); plot(cx - x, cy - y);
    plot(cx + y, cy + x); plot(cx - y, cy + x);
    plot(cx + y, cy - x); plot(cx - y, cy - x);
  }
}
function ellipseSine(cx: number, cy: number, rx: number, ry: number) {
  let angle = 0;
  for (let n = 0; n < 128; n++) {
    const x = truncDiv(rx * cosT(angle), 127);
    const y = truncDiv(ry * sinT(angle), 127);
    plot(cx + x, cy + y);
    plot(cx - x, cy - y);
    angle = (angle + 2) & 255;
  }
}
function fillCircle(cx: number, cy: number, r: number, oscar = false) {
  for (let dy = -r; dy <= r; dy++) {
    const half = Math.floor(Math.sqrt(r * r + r - dy * dy)); // r+1/2 rule
    line(cx - half, cy + dy, cx + half, cy + dy);
  }
}
function ellipse(cx: number, cy: number, rx: number, ry: number) {
  if (rx <= 0 || ry <= 0) return;
  const rx2 = rx * rx, ry2 = ry * ry;
  let x = 0, y = ry;
  let dx = 0, dy = 8 * rx2 * ry;
  let d1 = 4 * ry2 - 4 * rx2 * ry + rx2;
  const plot4 = () => {
    plot(cx + x, cy + y); plot(cx - x, cy + y);
    plot(cx + x, cy - y); plot(cx - x, cy - y);
  };
  while (dx < dy) {
    plot4();
    if (d1 < 0) { x++; dx += 8 * ry2; d1 += dx + 4 * ry2; }
    else { x++; y--; dx += 8 * ry2; dy -= 8 * rx2; d1 += dx - dy + 4 * ry2; }
  }
  let d2 = ry2 * (2 * x + 1) * (2 * x + 1) +
    4 * rx2 * (y - 1) * (y - 1) - 4 * rx2 * ry2;
  while (y >= 0) {
    plot4();
    if (d2 > 0) { y--; dy -= 8 * rx2; d2 += 4 * rx2 - dy; }
    else { y--; x++; dx += 8 * ry2; dy -= 8 * rx2; d2 += dx - dy + 4 * rx2; }
  }
}

const chargen = await Deno.readFile(`${viceDir}/C64/chargen-901225-01.bin`);
function glyphIndex(code: number): number {
  if (code >= 65 && code <= 90) return code - 64;
  if (code >= 97 && code <= 122) return code - 96;
  if (code < 64) return code;
  return 32;
}
function gtext(col: number, row: number, text: string) {
  if (row < 0 || row >= 25) return;
  for (let i = 0; i < text.length; i++) {
    const c = col + i;
    if (c < 0 || c >= 40) continue;
    const g = glyphIndex(text.charCodeAt(i)) * 8;
    const dst = row * 320 + c * 8;
    for (let k = 0; k < 8; k++) bitmap[dst + k] = chargen[g + k] & (fillPat === null ? 255 : fillPat[k]);
  }
}
function colorBox(fg: number, bg: number, x: number, y: number,
  w: number, h: number) {
  if (w <= 0 || h <= 0) return;
  const x1 = Math.max(0, x), y1 = Math.max(0, y);
  const x2 = Math.min(319, x + w - 1), y2 = Math.min(199, y + h - 1);
  if (x1 > x2 || y1 > y2) return;
  for (let r = y1 >> 3; r <= y2 >> 3; r++)
    for (let c = x1 >> 3; c <= x2 >> 3; c++)
      cells[r * 40 + c] = fg * 16 + bg;
}

// The oracle picture, same order as the probe.
plot(0, 0); plot(319, 0); plot(0, 199); plot(319, 199);
plot(10, 10); unplot(10, 10); plot(11, 10); rawplot(20, 10);
line(0, 20, 319, 20);
line(300, 24, 20, 24);
line(-50, 28, 400, 28);
line(3, 32, 13, 32);
line(100, 36, 100, 36);
line(0, -5, 319, -5);
line(0, 200, 319, 200);
line(40, 0, 40, 199);
line(48, 180, 48, 20);
line(56, -20, 56, 250);
line(61, 3, 61, 13);
line(64, 100, 64, 100);
line(-1, 0, -1, 199);
line(320, 0, 320, 199);
line(0, 40, 319, 80);
line(80, 0, 120, 199);
line(319, 120, 0, 90);
line(0, 150, 200, 50);
line(-50, -50, 100, 100);
line(200, 30, 200, 30);
rect(10, 50, 100, 90);
rect(200, 90, 150, 50);
rect(-20, 170, 60, 220);
fillRect(120, 50, 64, 16);
fillRect(201, 51, 37, 13);
fillRect(-10, 180, 50, 40);
fillRect(250, 50, 0, 10);
circle(250, 30, 0);
circle(260, 30, 1);
circle(280, 40, 5);
circle(40, 140, 20);
circle(0, 100, 80);
circle(319, 199, 30);
circleSine(100, 60, 20);
fillCircle(250, 60, 0);
fillCircle(265, 60, 3);
fillCircle(160, 140, 25);
fillCircle(0, 0, 20);
fillCircle(220, 170, 10, true);
ellipse(250, 100, 30, 10);
ellipse(290, 150, 10, 30);
ellipse(160, 100, 150, 90);
ellipse(100, 100, 0, 10);
ellipse(100, 100, 10, 0);
ellipseSine(60, 60, 40, 20);
gtext(0, 0, "CAZZILLO");
gtext(35, 24, "207!");
gtext(0, 12, "a-z 09");
gtext(40, 0, "OFF");
gtext(0, 25, "OFF");
colorBox(RED, BLUE, 40, 40, 8, 8);
colorBox(RED, BLUE, 320, 0, 8, 8);
colorBox(RED, BLUE, -8, 0, 8, 8);
colorBox(CYAN, BLACK, 10, 10, 20, 20);
colorBox(GREEN, PURPLE, -8, 190, 16, 20);
colorBox(YELLOW, BLACK, 315, 195, 20, 20);
line(0, 0, 30, 10);
line(-10, 110, 150, 10);
plot(300, 10);
plot(310, 190);



// Pattern oracle: fill tile aligned absolute (bit 1
// sets, bit 0 clears inside the shape), line byte
// rotated along the walk MSB first, phase reset per
// primitive (rect keeps one phase around). Default
// full. gtext/blit AND the fill tile; grab is raw.
let linePhase = 255;
const patBit = (x: number, y: number) =>
  fillPat === null ? 1 : (fillPat[y & 7] >> (7 - (x & 7))) & 1;
function setPix0(x: number, y: number, v: number) {
  if (x < 0 || x >= 320 || y < 0 || y >= 200) return;
  const i = (y & 248) * 40 + (x & 0xfff8) + (y & 7);
  if (v) bitmap[i] |= 128 >> (x & 7); else bitmap[i] &= ~(128 >> (x & 7));
}
function plotPat(x: number, y: number) { setPix0(x, y, patBit(x, y)); }
function fillRectPat(x: number, y: number, w: number, h: number) {
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++)
    setPix0(x + c, y + r, patBit(x + c, y + r));
}
function fillCirclePat(cx: number, cy: number, r: number) {
  for (let dy = -r; dy <= r; dy++) {
    const half = Math.floor(Math.sqrt(r * r + r - dy * dy));
    for (let x = cx - half; x <= cx + half; x++)
      setPix0(x, cy + dy, patBit(x, cy + dy));
  }
}
function linePatWalk(x1: number, y1: number, x2: number, y2: number) {
  // Mirrors the library gfx-diag formulation exactly
  // (biased err, snapshot step tests): the textbook
  // e2 form tie-breaks differently on some slopes.
  let x = x1, y = y1;
  const dx = Math.abs(x2 - x1), sx = x1 < x2 ? 1 : -1;
  const ady = Math.abs(y2 - y1), sy = y1 < y2 ? 1 : -1;
  let err = dx - ady + 32768;
  for (;;) {
    setPix0(x, y, (linePhase >> 7) & 1);
    linePhase = ((linePhase << 1) | (linePhase >> 7)) & 255;
    if (x === x2 && y === y2) break;
    const e = err;
    if (e >= 32768 - (ady >> 1)) { err -= ady; x += sx; }
    if (e <= 32768 + (dx >> 1)) { err += dx; y += sy; }
  }
}
function linePatLine(x1: number, y1: number, x2: number, y2: number) {
  linePhase = linePat;
  linePatWalk(x1, y1, x2, y2);
}
function rectPat(x: number, y: number, w: number, h: number) {
  linePhase = linePat;
  linePatWalk(x, y, x + w - 1, y);
  linePatWalk(x + w - 1, y, x + w - 1, y + h - 1);
  linePatWalk(x + w - 1, y + h - 1, x, y + h - 1);
  linePatWalk(x, y + h - 1, x, y);
}
function circlePat(cx: number, cy: number, r: number) {
  linePhase = linePat;
  let x = r, y = 0, err = 1 - r;
  const step = (px: number, py: number) => {
    setPix0(px, py, (linePhase >> 7) & 1);
    linePhase = ((linePhase << 1) | (linePhase >> 7)) & 255;
  };
  while (x >= y) {
    step(cx + x, cy + y); step(cx - x, cy + y);
    step(cx + x, cy - y); step(cx - x, cy - y);
    step(cx + y, cy + x); step(cx - y, cy + x);
    step(cx + y, cy - x); step(cx - y, cy - x);
    y++;
    if (err < 0) err += y * 2 + 1;
    else { x--; err += (y - x) * 2 + 1; }
  }
}
function ellipsePat(cx: number, cy: number, rx: number, ry: number) {
  linePhase = linePat;
  const rx2 = rx * rx, ry2 = ry * ry;
  let x = 0, y = ry;
  let dx = 0, dy = 8 * rx2 * ry;
  let d1 = 4 * ry2 - 4 * rx2 * ry + rx2;
  const step = (px: number, py: number) => {
    setPix0(px, py, (linePhase >> 7) & 1);
    linePhase = ((linePhase << 1) | (linePhase >> 7)) & 255;
  };
  const plot4 = () => {
    step(cx + x, cy + y); step(cx - x, cy + y);
    step(cx + x, cy - y); step(cx - x, cy - y);
  };
  while (dx < dy) {
    plot4();
    if (d1 < 0) { x++; dx += 8 * ry2; d1 += dx + 4 * ry2; }
    else { x++; y--; dx += 8 * ry2; dy -= 8 * rx2; d1 += dx - dy + 4 * ry2; }
  }
  let d2 = ry2 * (2 * x + 1) * (2 * x + 1) +
    4 * rx2 * (y - 1) * (y - 1) - 4 * rx2 * ry2;
  while (y >= 0) {
    plot4();
    if (d2 > 0) { y--; dy -= 8 * rx2; d2 += 4 * rx2 - dy; }
    else { y--; x++; dx += 8 * ry2; dy -= 8 * rx2; d2 += dx - dy + 4 * rx2; }
  }
}
const checker = [0xaa, 0x55, 0xaa, 0x55, 0xaa, 0x55, 0xaa, 0x55];
const stripes = [0xf0, 0x0f, 0xf0, 0x0f, 0xf0, 0x0f, 0xf0, 0x0f];

// blit/grab oracle, pixel-wise, packed row-major
// array ceil(w/8) bytes/row, MSB leftmost.
const blitSrc = [255,129,240, 129,66,144, 129,36,144, 255,24,240];
const blitBg = new Array(12).fill(0);
let blitMode = "set";
function getPix(x: number, y: number) {
  return (bitmap[(y & 248) * 40 + (x & 0xfff8) + (y & 7)] >> (7 - (x & 7))) & 1;
}
function setPix(x: number, y: number, v: number) {
  const i = (y & 248) * 40 + (x & 0xfff8) + (y & 7);
  if (v) bitmap[i] |= 128 >> (x & 7); else bitmap[i] &= ~(128 >> (x & 7));
}
function blit(arr: number[], x: number, y: number, w: number, h: number) {
  const stride = Math.ceil(w / 8);
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
    const px = x + c, py = y + r;
    if (px < 0 || px >= 320 || py < 0 || py >= 200) continue;
    const src = ((arr[r * stride + (c >> 3)] >> (7 - (c & 7))) & 1) & patBit(px, py);
    const dst = getPix(px, py);
    setPix(px, py, blitMode === "set" ? src :
      blitMode === "clear" ? dst & ~src :
      blitMode === "xor" ? dst ^ src :
      blitMode === "OR" ? dst | src : dst & src);
  }
}
function grab(arr: number[], x: number, y: number, w: number, h: number) {
  const stride = Math.ceil(w / 8);
  arr.fill(0);
  for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
    const px = x + c, py = y + r;
    if (px < 0 || px >= 320 || py < 0 || py >= 200) continue;
    if (getPix(px, py)) arr[r * stride + (c >> 3)] |= 128 >> (c & 7);
  }
}
blit(blitSrc, 13, 7, 20, 4);
blitMode = "xor";
blit(blitSrc, 13, 7, 20, 4);
blit(blitSrc, 21, 15, 20, 4);
blitMode = "OR";
fillRect(40, 20, 20, 4);
blit(blitSrc, 43, 20, 20, 4);
blitMode = "clear";
blit(blitSrc, 43, 20, 20, 4);
blitMode = "and";
fillRect(70, 20, 20, 4);
blit(blitSrc, 73, 20, 20, 4);
blitMode = "set";
blit(blitSrc, -5, -2, 20, 4);
blit(blitSrc, 310, 197, 20, 4);
blit(blitSrc, 400, 0, 20, 4);
blit(blitSrc, 0, 0, 0, 4);
grab(blitBg, 13, 15, 20, 4);
blit(blitBg, 100, 160, 20, 4);
grab(blitBg, -3, 30, 20, 4);
blit(blitBg, 150, 160, 20, 4);
grab(blitBg, 305, 190, 20, 4);
blit(blitBg, 200, 160, 20, 4);
// ---- comparison ---------------------------------------------
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? " " + detail : ""}`);
  if (!ok) failures++;
}

const gotBitmap = mem.subarray(0xe000, 0xe000 + 8000);
let pixelDiffs = 0;
const shown: string[] = [];
for (let i = 0; i < 8000; i++) {
  if (gotBitmap[i] === bitmap[i]) continue;
  const cellRow = Math.floor(i / 320), inRow = i % 320;
  const y = cellRow * 8 + (inRow % 8), x = inRow - (inRow % 8);
  for (let b = 0; b < 8; b++) {
    const got = (gotBitmap[i] >> (7 - b)) & 1;
    const want = (bitmap[i] >> (7 - b)) & 1;
    if (got !== want) {
      pixelDiffs++;
      if (shown.length < 20) shown.push(`pixel ${x + b},${y} got ${got} want ${want}`);
    }
  }
}
check("bitmap oracle", pixelDiffs === 0,
  pixelDiffs ? `${pixelDiffs} pixels differ: ${shown.join("; ")}` : "8000/8000 bytes");

const gotCells = mem.subarray(0xc400, 0xc400 + 1000);
let cellDiffs = 0;
const cellShown: string[] = [];
for (let i = 0; i < 1000; i++) {
  if (gotCells[i] === cells[i]) continue;
  cellDiffs++;
  if (cellShown.length < 20) {
    cellShown.push(`cell ${i % 40},${Math.floor(i / 40)} got $${gotCells[i].toString(16)} want $${cells[i].toString(16)}`);
  }
}
check("cell colours oracle", cellDiffs === 0,
  cellDiffs ? `${cellDiffs} cells differ: ${cellShown.join("; ")}` : "1000/1000 bytes");

let charsetOk = true;
for (let i = 0; i < 1024; i++) {
  if (mem[0xcc00 + i] !== chargen[i]) { charsetOk = false; break; }
}
check("charset copy at $CC00", charsetOk);

let hash = 0x811c9dc5;
for (const byte of [...gotBitmap, ...gotCells]) {
  hash ^= byte;
  hash = Math.imul(hash, 0x01000193) >>> 0;
}
check("golden checksum", GOLDEN_CHECKSUM === 0 || hash === GOLDEN_CHECKSUM,
  `fnv1a bitmap+cells = ${hash}`);

// Pattern probe oracle: fresh bitmap/cells, solid
// shapes first so pattern 0 bits visibly clear.
bitmap = new Uint8Array(8000);
cells = new Uint8Array(1000).fill(0x10);
fillPat = null;
linePat = 255;
blitMode = "set";
fillRect(0, 150, 120, 50);
fillCircle(280, 40, 24);
fillPat = checker;
fillRectPat(8, 160, 64, 24);
fillCirclePat(280, 40, 18);
plotPat(100, 160); plotPat(101, 160); plotPat(102, 161);
gtext(20, 20, "PAT");
blit(blitSrc, 120, 160, 20, 4);
fillPat = stripes;
fillRectPat(-10, 185, 60, 30);
linePat = 0xaa;
linePatLine(0, 100, 319, 60);
rectPat(230, 120, 80, 60);
circlePat(60, 60, 25);
ellipsePat(160, 60, 50, 20);
linePat = 136;
linePatLine(0, 190, 319, 190);
linePatLine(315, 0, 315, 199);
linePatLine(160, 100, 0, 0);
fillPat = null;
linePat = 255;
fillRect(260, 185, 40, 10);
line(0, 195, 100, 195);

{
  const gotB = patternMem.subarray(0xe000, 0xe000 + 8000);
  const gotC = patternMem.subarray(0xc400, 0xc400 + 1000);
  let pd = 0; const shownP: string[] = [];
  for (let i = 0; i < 8000; i++) {
    if (gotB[i] === bitmap[i]) continue;
    const cellRow = Math.floor(i / 320), inRow = i % 320;
    const y = cellRow * 8 + (inRow % 8), x = inRow - (inRow % 8);
    for (let b = 0; b < 8; b++) {
      const got = (gotB[i] >> (7 - b)) & 1;
      const want = (bitmap[i] >> (7 - b)) & 1;
      if (got !== want) {
        pd++;
        if (shownP.length < 20) shownP.push(`pixel ${x + b},${y} got ${got} want ${want}`);
      }
    }
  }
  check("pattern bitmap oracle", pd === 0,
    pd ? `${pd} pixels differ: ${shownP.join("; ")}` : "8000/8000 bytes");
  let cd = 0;
  for (let i = 0; i < 1000; i++) if (gotC[i] !== cells[i]) cd++;
  check("pattern cell colours oracle", cd === 0, `${cd}/1000 differ`);
  let ph = 0x811c9dc5;
  for (const byte of [...gotB, ...gotC]) {
    ph ^= byte;
    ph = Math.imul(ph, 0x01000193) >>> 0;
  }
  check("pattern golden checksum",
    GOLDEN_PATTERN_CHECKSUM === 0 || ph === GOLDEN_PATTERN_CHECKSUM,
    `fnv1a bitmap+cells = ${ph}`);
}


// Generated blit/grab probe oracle: same pixel oracle,
// blit-smc/grab-smc shapes plus pure fallback shapes.
bitmap = new Uint8Array(8000);
cells = new Uint8Array(1000).fill(0x10);
fillPat = null;
linePat = 255;
blitMode = "set";
blit(blitSrc, 13, 7, 20, 4);
blitMode = "xor";
blit(blitSrc, 13, 7, 20, 4);
blit(blitSrc, 21, 15, 20, 4);
blitMode = "OR";
fillRect(40, 20, 20, 4);
blit(blitSrc, 43, 20, 20, 4);
blitMode = "clear";
blit(blitSrc, 43, 20, 20, 4);
blitMode = "and";
fillRect(70, 20, 20, 4);
blit(blitSrc, 73, 20, 20, 4);
blitMode = "set";
for (let i = 0; i < 8; i++) blit(blitSrc, 17 * i, 40 + 6 * i, 20, 4);
grab(blitBg, 13, 15, 20, 4);
blit(blitBg, 100, 160, 20, 4);
grab(blitBg, 51, 58, 20, 4);
blit(blitBg, 140, 160, 20, 4);
blit(blitSrc, -5, -2, 20, 4);
blit(blitSrc, 310, 197, 20, 4);
grab(blitBg, -3, 30, 20, 4);
blit(blitBg, 180, 160, 20, 4);
grab(blitBg, 305, 190, 20, 4);
blit(blitBg, 220, 160, 20, 4);
blit(Array.from({length: 48}, (_, i) => (i * 37 + 11) & 255), 0, 180, 96, 4);
fillPat = checker;
blit(blitSrc, 260, 100, 20, 4);
fillPat = null;
blit(blitSrc, 260, 120, 20, 4);
{
  const gotB = blitSmcMem.subarray(0xe000, 0xe000 + 8000);
  const gotC = blitSmcMem.subarray(0xc400, 0xc400 + 1000);
  let pd = 0; const shownS: string[] = [];
  for (let i = 0; i < 8000; i++) {
    if (gotB[i] === bitmap[i]) continue;
    const cellRow = Math.floor(i / 320), inRow = i % 320;
    const y = cellRow * 8 + (inRow % 8), x = inRow - (inRow % 8);
    for (let b = 0; b < 8; b++) {
      const got = (gotB[i] >> (7 - b)) & 1;
      const want = (bitmap[i] >> (7 - b)) & 1;
      if (got !== want) {
        pd++;
        if (shownS.length < 20) shownS.push(`pixel ${x + b},${y} got ${got} want ${want}`);
      }
    }
  }
  check("blit-smc/grab-smc bitmap oracle", pd === 0,
    pd ? `${pd} pixels differ: ${shownS.join("; ")}` : "8000/8000 bytes");
  let cd = 0;
  for (let i = 0; i < 1000; i++) if (gotC[i] !== cells[i]) cd++;
  check("blit-smc/grab-smc cell colours oracle", cd === 0, `${cd}/1000 differ`);
}

// Timer and check values are poked by the probe to
// known RAM ($C800 bench Longs in bench order, $C900
// check bytes) and read from the dump here: global
// variable slots are not at their V_ label address.
const ramLong = (addr: number) =>
  (mem[addr] | (mem[addr + 1] << 8) | (mem[addr + 2] << 16) |
    (mem[addr + 3] << 24)) >>> 0;
const ramSByte = (addr: number) => mem[addr] > 127 ? mem[addr] - 256 : mem[addr];
check("sqrt values",
  mem[0xc900] === 1 && mem[0xc901] === 10 &&
  ramLong(0xc904) === 244 && ramLong(0xc908) === 7200,
  `sqrt2=${mem[0xc900]} sqrt100=${mem[0xc901]} ` +
  `sqrt60000=${ramLong(0xc904)} sqrtLong=${ramLong(0xc908)}`);
check("sin/cos values",
  ramSByte(0xc90c) === 0 && ramSByte(0xc90d) === 90 &&
  ramSByte(0xc90e) === 127 && ramSByte(0xc90f) === 0 &&
  ramSByte(0xc910) === -127 && ramSByte(0xc911) === 127 &&
  ramSByte(0xc912) === 0,
  `sin32=${ramSByte(0xc90d)} sin192=${ramSByte(0xc910)}`);
check("point values",
  mem[0xc913] === 1 && mem[0xc914] === 0 &&
  mem[0xc915] === 0 && mem[0xc916] === 0,
  `points=${mem[0xc913]}/${mem[0xc914]}/${mem[0xc915]}/${mem[0xc916]}`);
const screenText = [...mem.subarray(0x400, 0x400 + 1000)].map((c) =>
  c >= 1 && c <= 26 ? String.fromCharCode(64 + c) :
  c >= 32 && c <= 63 ? String.fromCharCode(c) : " ").join("");
check("text mode restored, DONE printed", screenText.includes("DONE"));

// Sine-circle pixel quality against the midpoint set.
function circleSets(r: number) {
  const mid = new Set<string>(), sine = new Set<string>();
  let plotted = 0;
  let x = r, y = 0, err = 1 - r;
  while (x >= y) {
    for (const [px, py] of [[x, y], [-x, y], [x, -y], [-x, -y],
      [y, x], [-y, x], [y, -x], [-y, -x]]) mid.add(`${px},${py}`);
    y++;
    if (err < 0) err += y * 2 + 1;
    else { x--; err += (y - x) * 2 + 1; }
  }
  for (let angle = 0; angle <= 32; angle++) {
    const px = truncDiv(r * cosT(angle) + 63, 127);
    const py = truncDiv(r * sinT(angle) + 63, 127);
    for (const [qx, qy] of [[px, py], [-px, py], [px, -py], [-px, -py],
      [py, px], [-py, px], [py, -px], [-py, -px]]) {
      sine.add(`${qx},${qy}`);
      plotted++;
    }
  }
  return {
    mid: mid.size, sine: sine.size,
    missing: [...mid].filter((p) => !sine.has(p)).length,
    extra: [...sine].filter((p) => !mid.has(p)).length,
    duplicates: plotted - sine.size,
  };
}
for (const r of [5, 20, 80]) {
  const s = circleSets(r);
  console.log(`circle pixels r=${r}: midpoint ${s.mid}, sine-table ${s.sine}, ` +
    `missing ${s.missing}, extra ${s.extra}, duplicates ${s.duplicates}`);
}
{
  let plain = 0, oscar = 0;
  for (let dy = -25; dy <= 25; dy++) {
    plain += 2 * Math.floor(Math.sqrt(625 - dy * dy)) + 1;
    oscar += 2 * Math.floor(Math.sqrt(650 - dy * dy)) + 1;
  }
  console.log(`fill-circle r=25 pixels: sqrt(r*r-dy*dy) ${plain}, ` +
    `oscar sqrt(r*r+r-dy*dy) ${oscar}`);
}


// ---- hardware sprites ---------------------------------------
// Frame data at $C800, pointers at $C7F8, register snapshot
// at $C400 (probe copies $D000-$D02F there), collision masks
// and slots at $C430. Expected values computed here from the
// probe geometry, independently of the library.
{
  const shipRows = ["....##....", "...####...", "..######..", ".########."];
  const ship = new Uint8Array(64);
  shipRows.forEach((row, r) => {
    [...row].forEach((ch, x) => {
      if (ch === "#") ship[r * 3 + (x >> 3)] |= 128 >> (x & 7);
    });
  });
  const box = new Uint8Array(64); box[0] = 255; box[2] = 255;
  const diag = new Uint8Array(64);
  diag.set([0x80, 0x00, 0x01, 0x40, 0x00, 0x02]);
  const frames: [string, number, Uint8Array][] = [
    ["ship", 0, ship], ["box", 1, box], ["diag", 2, diag],
  ];
  for (const [label, slot, want] of frames) {
    const got = spriteMem.slice(0xc800 + slot * 64, 0xc800 + slot * 64 + 64);
    const bad = got.findIndex((v, i) => v !== want[i]);
    if (bad >= 0) {
      failures++;
      console.log(`sprite frame ${label} byte ${bad}: got ${got[bad]}, want ${want[bad]}`);
    }
  }
  const ptrs = [...spriteMem.slice(0xc7f8, 0xc7fc)];
  if (JSON.stringify(ptrs) !== JSON.stringify([32, 33, 34, 32])) {
    failures++;
    console.log(`sprite pointers: got ${ptrs}, want 32,33,34,32`);
  }
  // Colour registers read back with a garbage high nibble.
  const reg = (a: number) => spriteMem[0xc400 + (a - 0xd000)] & (a >= 0xd027 ? 15 : 255);
  const regs: [string, number, number][] = [
    ["spr0 x", 0xd000, (148 + 24) & 255], ["spr0 y", 0xd001, 90 + 50],
    ["spr1 x", 0xd002, (150 + 24) & 255], ["spr1 y", 0xd003, 92 + 50],
    ["spr2 x", 0xd004, (310 + 24) & 255], ["spr2 y", 0xd005, (195 + 50) & 255],
    ["spr3 x wrap", 0xd006, (-20 + 24) & 255], ["spr3 y wrap", 0xd007, (-10 + 50) & 255],
    ["x msb", 0xd010, 0b100], ["enable", 0xd015, 0b0111],
    ["expand y", 0xd017, 0b0010], ["priority", 0xd01b, 0b0010],
    ["expand x", 0xd01d, 0b0010],
    ["spr0 colour", 0xd027, 7], ["spr1 colour", 0xd028, 2],
    ["spr2 colour", 0xd029, 3],
  ];
  for (const [label, addr, want] of regs) {
    if (reg(addr) !== want) {
      failures++;
      console.log(`sprite ${label} $${addr.toString(16)}: got ${reg(addr)}, want ${want}`);
    }
  }
  const coll = spriteMem[0xc430], bgColl = spriteMem[0xc431];
  if ((coll & 0b011) !== 0b011) {
    failures++;
    console.log(`sprite-sprite collision mask: got ${coll}, want bits 0+1`);
  }
  if ((bgColl & 0b001) === 0) {
    failures++;
    console.log(`sprite-background collision mask: got ${bgColl}, want bit 0`);
  }
  const slots = [...spriteMem.slice(0xc432, 0xc437)];
  if (JSON.stringify(slots) !== JSON.stringify([0, 1, 2, 1, 1])) {
    failures++;
    console.log(`sprite slots/queries: got ${slots}, want 0,1,2,1,1`);
  }
  console.log(`sprite probe: frames/pointers/registers checked, ` +
    `collision masks spr=${coll} bg=${bgColl}`);
}

console.log("bench, emulated ms total / per call:");
const bench: [string, number, number][] = [
  ["clear-graphics", 0, 10],
  ["plot", 1, 2000],
  ["line horizontal 320", 2, 100],
  ["line vertical 200", 3, 50],
  ["line diagonal 320x200", 4, 5],
  ["rect 290x170", 5, 20],
  ["fill-rect 320x20", 6, 10],
  ["circle r=90 midpoint", 7, 5],
  ["circle r=5 midpoint", 8, 50],
  ["circle r=20 midpoint", 9, 10],
  ["circle r=80 midpoint", 10, 5],
  ["circle r=5 sine-table", 11, 10],
  ["circle r=20 sine-table", 12, 10],
  ["circle r=80 sine-table", 13, 5],
  ["fill-circle r=25 sqrt+span", 14, 5],
  ["fill-circle r=25 oscar rule", 15, 5],
  ["ellipse 150x90 midpoint", 16, 5],
  ["ellipse 150x90 sine-table", 17, 5],
  ["gtext 21 chars", 18, 25],
  ["sqrt Number", 19, 1000],
  ["sqrt Long", 20, 500],
  ["sin quarter-table", 21, 1000],
  ["sin full-table", 22, 1000],
];
for (const [label, name, reps] of bench) {
  const a = 0xc800 + name * 4;
  const total = benchMem[a] | (benchMem[a+1]<<8) | (benchMem[a+2]<<16) | (benchMem[a+3]<<24);
  console.log(`  ${label}: ${total} ms / ${reps} = ${(total / reps).toFixed(2)} ms`);
}

if (failures > 0) {
  console.log(`${failures} check(s) failed`);
  Deno.exit(1);
}
console.log("all graphics checks passed");
