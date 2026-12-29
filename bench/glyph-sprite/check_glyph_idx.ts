// Glyph sprite prototype check: compile probe, run
// VICE warp, compare screen+colour against an
// oracle computed here from the ASCII ship, print
// bench table (pure bit-plane vs pure glyphs vs
// Elena naked reference), compile size programs.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/glyph-sprite/check_glyph.ts
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-glyph-" });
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
  "bench/glyph-sprite/probe_idx.cazz",
]);
console.log(compileOut.trim().split("\n").pop());
for (const name of ["size_bit_pure", "size_glyph_indexed", "size_glyph_naked", "size_elena"]) {
  await run([
    "deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
    `bench/glyph-sprite/${name}.cazz`,
  ]);
  const prg = await Deno.readFile(`${root}bench/glyph-sprite/${name}.prg`);
  console.log(`size ${name}: ${prg.length} B prg`);
}
const probePrg = await Deno.readFile(`${root}bench/glyph-sprite/probe_idx.prg`);
console.log(`size probe (all mechanisms+bench+oracle): ${probePrg.length} B prg`);
const sym = await Deno.readTextFile(`${root}bench/glyph-sprite/probe_idx.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/glyph.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}bench/glyph-sprite/probe_idx.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "400000000",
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
if (mem.length < 65536) throw new Error("no RAM dump");

// ---- bench table ------------------------------------
const longAt = (a: number) =>
  mem[a] + mem[a + 1] * 256 + mem[a + 2] * 65536 + mem[a + 3] * 16777216;
const ops = [
  "bit-pure set", "bit-pure OR", "bit-pure grab", "bit-pure restore",
  "glyph set", "glyph OR", "glyph grab", "glyph restore",
  "glyph-naked set", "glyph-naked OR", "glyph-naked grab", "glyph-naked restore",
  "elena set", "elena OR", "elena grab",
];
let slot = 51200;
for (const [size, cw, ch] of [["A 12x6c", 12, 6], ["B 8x8c", 8, 8]] as const) {
  for (const [ox, oy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
    const cells = (cw + ox) * (ch + oy);
    console.log(`bench ${size} parity x${ox}y${oy} touched ${cells} cells:`);
    for (const op of ops) {
      const total = longAt(slot); slot += 4;
      console.log(`  ${op.padEnd(18)} ${String(Math.round(total / 100)).padStart(7)} cyc/call  ${(total / 100 / cells).toFixed(1)} cyc/cell`);
    }
  }
}

// ---- oracle -----------------------------------------
const QUAD = [32,126,124,226,123,97,255,236,108,127,225,251,98,252,254,160];
const shapeA = [
  "..........####..........","........########........",
  "......############......","....################....",
  "..####################..","########################",
  "#####..##########..#####","###......######......###",
  ".##.......####.......##.","..#........##........#..",
  "...........##...........","..........#..#..........",
].join("");
const colorsA = [
  "222222222222","277777777772","733333333337",
  "344444444443","455555555554","666666666666",
].join("");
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
// Stamp ship A (12x6 cells) at quadrant x,y, set or
// OR, main-cell colour rule: the documented
// semantics both mechanisms must produce.
function stampA(x: number, y: number, mode: "set" | "OR") {
  const cw = 12, ch = 6;
  const cx0 = Math.floor(x / 2), cy0 = Math.floor(y / 2);
  const dw = cw + (x & 1), dh = ch + (y & 1);
  for (let j = 0; j < dh; j++) {
    for (let i = 0; i < dw; i++) {
      const cx = cx0 + i, cy = cy0 + j;
      if (cx >= 40 || cy >= 25) continue;
      let smask = 0;
      for (let q = 0; q < 4; q++) {
        const qx = cx * 2 + (q & 1), qy = cy * 2 + (q >> 1);
        const sx = qx - x, sy = qy - y;
        if (sx < 0 || sx >= 24 || sy < 0 || sy >= 12) continue;
        const lit = shapeA[sy * 24 + sx] === "#" ? 1 : 0;
        if (lit) smask |= 1 << q;
        if (mode === "set") grid[qy * 80 + qx] = lit;
        else grid[qy * 80 + qx] |= lit;
      }
      const mi = Math.min(i, cw - 1), mj = Math.min(j, ch - 1);
      if (mode === "set" || smask > 0)
        cells[cy * 40 + cx] = colorsA.charCodeAt(mj * cw + mi) - 48;
    }
  }
}
stampA(5, 5, "OR");       // glyph diagonal
stampA(45, 5, "OR");      // bit-plane diagonal
stampA(4, 22, "set");     // glyph even
stampA(44, 22, "set");    // bit-plane even
stampA(5, 36, "OR");      // glyph shift x
stampA(44, 37, "OR");     // glyph shift y
// grab-cells 13x7 at cell 2,2, scribble blue
// fill-rect 4,4,26,14 quadrants, restore exact:
// net effect zero, but only if restore is exact
// over cells the scribble changed; model the
// scribble then restore from the snapshot.
const snapGrid = grid.slice(), snapCells = cells.slice();
for (let qy = 4; qy < 18; qy++)
  for (let qx = 4; qx < 30; qx++) {
    grid[qy * 80 + qx] = 1;
    cells[Math.floor(qy / 2) * 40 + Math.floor(qx / 2)] = 6;
  }
for (let cy = 2; cy < 9; cy++)
  for (let cx = 2; cx < 15; cx++) {
    cells[cy * 40 + cx] = snapCells[cy * 40 + cx];
    for (let q = 0; q < 4; q++) {
      const qx = cx * 2 + (q & 1), qy = cy * 2 + (q >> 1);
      grid[qy * 80 + qx] = snapGrid[qy * 80 + qx];
    }
  }
stampA(71, 43, "OR");     // clipped glyph naked
// grab-cells-fast 13x7 at cell 20,20, scribble,
// stamp-cells-fast restore: net zero if exact.
const snap2Grid = grid.slice(), snap2Cells = cells.slice();
for (let qy = 40; qy < 54; qy++)
  for (let qx = 40; qx < 66; qx++) {
    grid[qy * 80 + qx] = 1;
    cells[Math.floor(qy / 2) * 40 + Math.floor(qx / 2)] = 6;
  }
for (let cy = 20; cy < 27; cy++)
  for (let cx = 20; cx < 33; cx++) {
    cells[cy * 40 + cx] = snap2Cells[cy * 40 + cx];
    for (let q = 0; q < 4; q++) {
      const qx = cx * 2 + (q & 1), qy = cy * 2 + (q >> 1);
      grid[qy * 80 + qx] = snap2Grid[qy * 80 + qx];
    }
  }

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
    const cgot = mem[51968 + cy * 40 + cx] & 15;
    if (cgot !== cells[cy * 40 + cx]) {
      if (colorBad < 10)
        console.log(`color cell ${cx},${cy}: got ${cgot} want ${cells[cy * 40 + cx]}`);
      colorBad++;
    }
  }
}
if (screenBad || colorBad)
  throw new Error(`glyph oracle FAILED: screen ${screenBad}/1000 color ${colorBad}/1000`);
console.log("ok   glyph oracle screen 1000/1000 color 1000/1000");
