// Pre-shifted glyph SMC check: compile probe with
// --allow-selfmod, VICE warp, bench table, oracle
// screen+colour vs independent TS model (incl.
// odd 15x11 sprite four parities, odd grab rect).
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/glyph-sprite/check_glyph_smc.ts
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-gsmc-" });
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
for (const probe of ["probe_smc", "probe_oracle"])
  console.log((await run(["deno", "run", "--allow-all", "cazz.ts", "c64",
    "compile", `bench/glyph-sprite/${probe}.cazz`, "--allow-selfmod"]))
    .trim().split("\n").pop());
for (const [name, extra] of [["size_glyph_preshift", []],
    ["size_glyph_smc", ["--allow-selfmod"]]] as const) {
  await run(["deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
    `bench/glyph-sprite/${name}.cazz`, ...extra]);
  const prg = await Deno.readFile(`${root}bench/glyph-sprite/${name}.prg`);
  console.log(`size ${name}: ${prg.length} B prg`);
}
async function runVice(probe: string): Promise<Uint8Array> {
const sym = await Deno.readTextFile(`${root}bench/glyph-sprite/${probe}.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/${probe}.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: ["-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}bench/glyph-sprite/${probe}.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "400000000", "-directory", viceDir],
  stdin: "piped", stdout: "piped", stderr: "piped",
});
const child = vice.spawn();
const writer = child.stdin.getWriter();
await writer.write(new TextEncoder().encode(
  ["bank ram", `bsave "${dump}" 0 $0000 $ffff`, "quit", ""].join("\n")));
await writer.close();
await child.output();
const mem = await Deno.readFile(dump);
if (mem.length < 65536) throw new Error("no RAM dump");
return mem;
}
const mem = await runVice("probe_smc");
const longAt = (a: number) =>
  mem[a] + mem[a + 1] * 256 + mem[a + 2] * 65536 + mem[a + 3] * 16777216;
const ops = ["pre-pure set", "pre-pure OR", "smc set", "smc OR",
  "smc grab", "smc restore"];
let slot = 51200;
const bench: Record<string, number> = {};
for (const [size, cw, ch] of [["A", 12, 6], ["B", 8, 8]] as const) {
  for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const cells = (cw + ox) * (ch + oy);
    console.log(`bench ${size} parity x${ox}y${oy} touched ${cells} cells:`);
    for (const op of ops) {
      const total = longAt(slot); slot += 4;
      bench[`${size}${ox}${oy} ${op}`] = total / (op.startsWith("pre") ? 20 : 100);
      console.log(`  ${op.padEnd(14)} ${String(Math.round(total / (op.startsWith("pre") ? 20 : 100))).padStart(7)} cyc/call  ${(total / (op.startsWith("pre") ? 20 : 100) / cells).toFixed(1)} cyc/cell`);
    }
  }
}
console.log(`smc builds after prebuild A+B: ${mem[51456]}, after bench: ${mem[51457]}`);
console.log(`build-glyph-sprite4 A: ${Math.round(longAt(slot) / 10)} cyc/build`); slot += 4;
console.log(`build-glyph-sprite4 B: ${Math.round(longAt(slot) / 10)} cyc/build`); slot += 4;
// Demo estimate: two A diagonal ships restore+grab+OR
// plus player half of B even (Ilaria method).
const shipA = bench["A11 smc restore"] + bench["A11 smc grab"] + bench["A11 smc OR"];
const player = (bench["B00 smc restore"] + bench["B00 smc grab"] + bench["B00 smc OR"]) / 2;
console.log(`demo estimate smc: ${Math.round(2 * shipA + player)} cyc = ${((2 * shipA + player) / 19656).toFixed(2)} PAL frames`);

const omem = await runVice("probe_oracle");
// ---- oracle ----------------------------------------
const QUAD = [32,126,124,226,123,97,255,236,108,127,225,251,98,252,254,160];
const shapeA = ["..........####..........","........########........",
  "......############......","....################....",
  "..####################..","########################",
  "#####..##########..#####","###......######......###",
  ".##.......####.......##.","..#........##........#..",
  "...........##...........","..........#..#.........."].join("");
const colorsA = ["222222222222","277777777772","733333333337",
  "344444444443","455555555554","666666666666"].join("");
const shapeC = ["......###......",".....#####.....","....#######....",
  "...#########...","..###########..",".#############.","..###########..",
  "...#########...","....#######....",".....#####.....",
  "......###......"].join("");
const colorsC = "222222222777777733333333444444445555555566666666";
const grid = new Uint8Array(80 * 50);
const cells = new Uint8Array(1000);
for (let idx = 0; idx < 1000; idx++) {
  const mask = idx & 15;
  for (let q = 0; q < 4; q++) {
    const cx = idx % 40, cy = Math.floor(idx / 40);
    grid[(cy * 2 + (q >> 1)) * 80 + cx * 2 + (q & 1)] = (mask >> q) & 1;
  }
  cells[idx] = idx % 13 + 1;
}
function stamp(shape: string, colors: string, w: number, h: number,
    x: number, y: number, mode: "set" | "OR") {
  const cw = Math.ceil(w / 2), ch = Math.ceil(h / 2);
  const cx0 = Math.floor(x / 2), cy0 = Math.floor(y / 2);
  const dw = Math.floor(((x & 1) + w - 1) / 2) + 1, dh = Math.floor(((y & 1) + h - 1) / 2) + 1;
  for (let j = 0; j < dh; j++) for (let i = 0; i < dw; i++) {
    const cx = cx0 + i, cy = cy0 + j;
    if (cx >= 40 || cy >= 25) continue;
    let smask = 0;
    for (let q = 0; q < 4; q++) {
      const qx = cx * 2 + (q & 1), qy = cy * 2 + (q >> 1);
      const sx = qx - x, sy = qy - y;
      if (sx < 0 || sx >= w || sy < 0 || sy >= h) continue;
      const lit = shape[sy * w + sx] === "#" ? 1 : 0;
      if (lit) smask |= 1 << q;
      if (mode === "set") grid[qy * 80 + qx] = lit;
      else grid[qy * 80 + qx] |= lit;
    }
    const mi = Math.min(i, cw - 1), mj = Math.min(j, ch - 1);
    if (mode === "set" || smask > 0)
      cells[cy * 40 + cx] = colors.charCodeAt(mj * cw + mi) - 48;
  }
}
const A = (x: number, y: number, m: "set" | "OR") =>
  stamp(shapeA, colorsA, 24, 12, x, y, m);
const C = (x: number, y: number, m: "set" | "OR") =>
  stamp(shapeC, colorsC, 15, 11, x, y, m);
A(5, 5, "OR"); A(45, 5, "OR"); A(4, 22, "set"); A(44, 22, "set");
A(5, 36, "OR"); A(44, 37, "OR");
{ // grab 13x7 cells at 2,2, scribble, restore
  const sg = grid.slice(), sc = cells.slice();
  for (let qy = 4; qy < 18; qy++) for (let qx = 4; qx < 30; qx++) {
    grid[qy * 80 + qx] = 1; cells[Math.floor(qy / 2) * 40 + Math.floor(qx / 2)] = 6;
  }
  for (let cy = 2; cy < 9; cy++) for (let cx = 2; cx < 15; cx++) {
    cells[cy * 40 + cx] = sc[cy * 40 + cx];
    for (let q = 0; q < 4; q++)
      grid[(cy * 2 + (q >> 1)) * 80 + cx * 2 + (q & 1)] =
        sg[(cy * 2 + (q >> 1)) * 80 + cx * 2 + (q & 1)];
  }
}
A(71, 43, "OR"); A(71, 36, "set");
C(61, 5, "OR"); C(62, 5, "OR"); C(61, 18, "OR"); C(62, 19, "OR");
C(61, 32, "set");
{ // grab-q 15x11 quadrants at 63,33: cells 31,16 8x6
  const sg = grid.slice(), sc = cells.slice();
  for (let qy = 32; qy < 46; qy++) for (let qx = 62; qx < 80; qx++) {
    grid[qy * 80 + qx] = 1; cells[Math.floor(qy / 2) * 40 + Math.floor(qx / 2)] = 2;
  }
  for (let cy = 16; cy < 22; cy++) for (let cx = 31; cx < 39; cx++) {
    cells[cy * 40 + cx] = sc[cy * 40 + cx];
    for (let q = 0; q < 4; q++)
      grid[(cy * 2 + (q >> 1)) * 80 + cx * 2 + (q & 1)] =
        sg[(cy * 2 + (q >> 1)) * 80 + cx * 2 + (q & 1)];
  }
}
let screenBad = 0, colorBad = 0;
for (let cy = 0; cy < 25; cy++) for (let cx = 0; cx < 40; cx++) {
  const mask = grid[(cy * 2) * 80 + cx * 2] |
    grid[(cy * 2) * 80 + cx * 2 + 1] << 1 |
    grid[(cy * 2 + 1) * 80 + cx * 2] << 2 |
    grid[(cy * 2 + 1) * 80 + cx * 2 + 1] << 3;
  if (omem[0x400 + cy * 40 + cx] !== QUAD[mask]) {
    if (screenBad < 10) console.log(`screen ${cx},${cy} got ${omem[0x400 + cy * 40 + cx]} want ${QUAD[mask]}`);
    screenBad++;
  }
  if ((omem[51968 + cy * 40 + cx] & 15) !== cells[cy * 40 + cx]) {
    if (colorBad < 10) console.log(`color ${cx},${cy} got ${omem[51968 + cy * 40 + cx] & 15} want ${cells[cy * 40 + cx]}`);
    colorBad++;
  }
}
if (screenBad || colorBad)
  throw new Error(`gsmc oracle FAILED screen ${screenBad}/1000 color ${colorBad}/1000`);
console.log("ok   gsmc oracle screen 1000/1000 color 1000/1000");
