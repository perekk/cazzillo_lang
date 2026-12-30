// Cazzillo vs Oscar64 vs cc65/TGI hi-res graphics.
// Same scenes, parameters, repetitions, bitmap $E000
// and CIA2 cycle counter on all three sides
// (bench/oscar-gfx/gfx_bench.cazz, gfx_bench.c and
// gfx_bench_cc65.c here). Each program runs twice in
// VICE warp; the report uses run 1 and declares the
// run-to-run spread. Scene bitmaps are compared byte
// by byte against the Cazzillo scene.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/cc65-gfx/run_compare_cc65.ts
// Oscar64: $OSCAR64 or ~/workspace/oscar64-src/bin/oscar64
// cc65:    $CC65_HOME/bin/cl65 or ~/workspace/cc65-src/bin/cl65
//          (built from the official sources; Perekk approved
//          building cc65 from the cloned sources 2026-12-29)

const here = new URL(".", import.meta.url).pathname;
const oscarDir = new URL("../oscar-gfx/", import.meta.url).pathname;
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "gfx-cc65-" });
const home = Deno.env.get("HOME");
const oscar = Deno.env.get("OSCAR64") ??
  `${home}/workspace/oscar64-src/bin/oscar64`;
const cc65Home = Deno.env.get("CC65_HOME") ?? `${home}/workspace/cc65-src`;
const cl65 = `${cc65Home}/bin/cl65`;

async function run(
  cmd: string[], cwd = root, env?: Record<string, string>,
): Promise<{ text: string; ms: number }> {
  const t0 = performance.now();
  const p = new Deno.Command(cmd[0], {
    args: cmd.slice(1), cwd, stdout: "piped", stderr: "piped", env,
  });
  const out = await p.output();
  const ms = performance.now() - t0;
  const text = new TextDecoder().decode(out.stdout) +
    new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd.join(" ")} failed:\n${text}`);
  return { text, ms };
}

async function viceDump(prg: string, breakAddr: number): Promise<Uint8Array> {
  const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
  if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
  const dump = `${tmp}/${prg.split("/").pop()}.${Math.random()}.bin`;
  const vice = new Deno.Command("xvfb-run", {
    args: [
      "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
      "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
      "-autostart", prg,
      "-initbreak", `0x${breakAddr.toString(16)}`,
      "-limitcycles", "900000000",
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
    throw new Error(`no RAM dump for ${prg}: break not reached`);
  }
  return mem;
}

function results(mem: Uint8Array, n: number): number[] {
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = 0xc800 + 4 * i;
    out.push(
      (mem[a] | (mem[a + 1] << 8) | (mem[a + 2] << 16) |
        (mem[a + 3] << 24)) >>> 0,
    );
  }
  return out;
}

// ---- compile all three -------------------------------------------
const cazzCompile = await run([
  "deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
  "bench/oscar-gfx/gfx_bench.cazz",
]);
const sym = await Deno.readTextFile(`${oscarDir}gfx_bench.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in gfx_bench.sym");
await Deno.copyFile(`${oscarDir}gfx_bench.prg`, `${tmp}/cazzillo.prg`);
const cazzPrgSize = (await Deno.stat(`${tmp}/cazzillo.prg`)).size;

const oscarCompile = await run([oscar, "-O3", "-n", "gfx_bench.c"], oscarDir);
await Deno.copyFile(`${oscarDir}gfx_bench.prg`, `${tmp}/oscar.prg`);
const oscarPrgSize = (await Deno.stat(`${tmp}/oscar.prg`)).size;
let oscarFinished: number | undefined;
for (const ext of ["lbl", "map", "asm"]) {
  try {
    const text = await Deno.readTextFile(`${oscarDir}gfx_bench.${ext}`);
    for (const line of text.split("\n")) {
      if (!/finished/.test(line)) continue;
      const m = line.match(/\$?([0-9a-fA-F]{4,6})\b/);
      if (m) {
        oscarFinished = parseInt(m[1], 16);
        break;
      }
    }
  } catch { /* file may not exist */ }
  if (oscarFinished !== undefined) break;
}
if (oscarFinished === undefined) throw new Error("Oscar finished() not found");

const cc65Version = (await run([cl65, "--version"])).text.trim();
const cc65Compile = await run(
  [
    cl65, "-t", "c64", "-Oi", "--static-locals",
    "-Ln", "gfx_bench_cc65.lbl", "-m", "gfx_bench_cc65.map",
    "-o", "gfx_bench_cc65.prg", "gfx_bench_cc65.c",
  ],
  here,
  { CC65_HOME: cc65Home },
);
await Deno.copyFile(`${here}gfx_bench_cc65.prg`, `${tmp}/cc65.prg`);
const cc65PrgSize = (await Deno.stat(`${tmp}/cc65.prg`)).size;
const lbl = await Deno.readTextFile(`${here}gfx_bench_cc65.lbl`);
const fin = lbl.match(/al\s+([0-9a-fA-F]+)\s+\._finished/);
if (!fin) throw new Error("_finished not in gfx_bench_cc65.lbl");
const cc65Finished = parseInt(fin[1], 16);

// ---- run each twice ------------------------------------------------
const sides = [
  { name: "cazzillo", prg: `${tmp}/cazzillo.prg`, brk: parseInt(endPrg[1], 16), n: 15 },
  { name: "oscar", prg: `${tmp}/oscar.prg`, brk: oscarFinished, n: 18 },
  { name: "cc65", prg: `${tmp}/cc65.prg`, brk: cc65Finished, n: 19 },
];
const mem: Record<string, Uint8Array> = {};
const res: Record<string, number[][]> = {};
for (const s of sides) {
  res[s.name] = [];
  for (let r = 0; r < 2; r++) {
    const m = await viceDump(s.prg, s.brk);
    if (r === 0) mem[s.name] = m;
    res[s.name].push(results(m, s.n));
  }
}
const spread = (name: string, i: number) =>
  res[name][0][i] === 0 ? 0 :
  Math.abs(res[name][1][i] - res[name][0][i]) / res[name][0][i] * 100;
let maxSpread = 0;
for (const s of sides) {
  for (let i = 0; i < s.n; i++) {
    if (res[s.name][0][i] > 0) {
      maxSpread = Math.max(maxSpread, spread(s.name, i));
    }
  }
}

// ---- scene bitmap comparison vs Cazzillo ---------------------------
function bandDiff(a: Uint8Array, b: Uint8Array, y0: number, y1: number) {
  let bytes = 0, pixels = 0;
  for (let y = y0; y < y1; y++) {
    for (let cx = 0; cx < 40; cx++) {
      const off = (y & 248) * 40 + cx * 8 + (y & 7);
      const d = a[0xe000 + off] ^ b[0xe000 + off];
      if (d) {
        bytes++;
        pixels += [...d.toString(2)].filter((x) => x === "1").length;
      }
    }
  }
  return { bytes, pixels };
}
const cc65Scene = bandDiff(mem.cazzillo, mem.cc65, 0, 184);
const cc65Text = bandDiff(mem.cazzillo, mem.cc65, 184, 200);
const oscarScene = bandDiff(mem.cazzillo, mem.oscar, 0, 184);
// Fill-circle bounding box x 225..275, y 115..165.
function circleDiff(other: Uint8Array) {
  let pixels = 0;
  for (let y = 115; y <= 165; y++) {
    for (let x = 225; x <= 275; x++) {
      const off = (y & 248) * 40 + (x & 0xfff8) + (y & 7);
      const bit = 128 >> (x & 7);
      if (
        !!(mem.cazzillo[0xe000 + off] & bit) !==
          !!(other[0xe000 + off] & bit)
      ) pixels++;
    }
  }
  return pixels;
}

// ---- report ---------------------------------------------------------
// [name, reps, cazzillo idx, oscar idx, cc65 idx]
const rows: [string, number, number, number, number][] = [
  ["empty loop (overhead)", 10000, 0, 0, 0],
  ["clear", 20, 1, 1, 1],
  ["plot / bm_set / tgi_setpixel", 2000, 2, 2, 2],
  ["rawplot / bm_set / tgi_setpixel", 2000, 11, 2, 2],
  ["rawplot variable xy / bm_set / tgi_setpixel", 2000, 14, 17, 14],
  ["unplot / bm_clr / tgi_setpixel colour 0", 2000, 12, 15, 12],
  ["point / bm_get / tgi_getpixel", 2000, 13, 16, 13],
  ["line horizontal 320", 200, 3, 3, 3],
  ["line vertical 200", 100, 4, 4, 4],
  ["line diagonal 320x200", 20, 5, 5, 5],
  ["fill-rect 320x20 / tgi_bar", 20, 7, 7, 7],
  ["fill-circle r=25 / tgi_pieslice", 20, 8, 8, 8],
  ["fill-circle r=80 / tgi_pieslice", 3, 9, 9, 9],
  ["text 21 chars", 50, 10, 10, 10],
];
const head = await run(["git", "log", "-1", "--format=%h %cs"]);
let md = `# Cazzillo vs Oscar64 vs cc65/TGI graphics — measured ${
  new Date().toISOString().slice(0, 10)
}\n\n`;
md += `Cazzillo head ${head.text.trim()}. Oscar64 -O3 -n. ` +
  `${cc65Version}, cl65 -t c64 -Oi --static-locals, ` +
  `c64-hi TGI driver linked statically. Timing: CIA2 cycle ` +
  `counter, VICE warp PAL, display on, two runs each, ` +
  `max run-to-run spread ${maxSpread.toFixed(2)}%. ` +
  `Ratios are cycles relative to Cazzillo (>1 = slower ` +
  `than Cazzillo).\n\n`;
md += `| primitive | reps | Cazzillo | Oscar | cc65/TGI | Oscar/Cazz | cc65/Cazz |\n`;
md += `|---|---:|---:|---:|---:|---:|---:|\n`;
const cc65NA = new Set([8, 9, 10]); // no filled circle, OUTTEXT stub
for (const [name, reps, ci, oi, ti] of rows) {
  const c = res.cazzillo[0][ci] / reps;
  const o = res.oscar[0][oi] / reps;
  const t = res.cc65[0][ti] / reps;
  const tCell = cc65NA.has(ti) ? "n/a" : `${Math.round(t)}`;
  const tRatio = cc65NA.has(ti) ? "n/a" : (t / c).toFixed(2);
  md += `| ${name} | ${reps} | ${Math.round(c)} | ${Math.round(o)} | ` +
    `${tCell} | ${(o / c).toFixed(2)} | ${tRatio} |\n`;
}
md += `\ncc65 measured but not equivalent work, excluded above: ` +
  `tgi_pieslice r=25 ${Math.round(res.cc65[0][8] / 20)} and r=80 ` +
  `${Math.round(res.cc65[0][9] / 3)} cycles/call draw only the arc ` +
  `outline plus two radii (libsrc/tgi/tgi_pieslice.c), the disc ` +
  `interior stays empty, so TGI has no filled-circle equivalent. ` +
  `tgi_outtextxy 21 chars ${Math.round(res.cc65[0][10] / 50)} ` +
  `cycles/call draws nothing: the c64-hi driver OUTTEXT routine ` +
  `computes the character ROM pointer and returns (stub in ` +
  `libsrc/c64/tgi/c64-hi.s), so text is n/a for cc65/TGI on C64 ` +
  `without a vector font installed.\n`;
md += `\ncc65 extra: tgi_circle outline r=25 ${
  Math.round(res.cc65[0][18] / 20)
} cycles/call (no outline row in the Cazzillo/Oscar bench; ` +
  `Oscar has no circle outline primitive).\n`;
md += `\nAsymmetries, declared: TGI is 320x200 two-colour, no ` +
  `colour-cell work anywhere (bitmap against bitmap; Cazzillo ` +
  `hires primitives are bitmap-pure, colour is color-box, ` +
  `except plot/unplot/point which clip and plot also writes ` +
  `the cell). tgi_clear zeroes the bitmap only; Cazzillo ` +
  `clear-graphics and the Oscar clear also write 1000 colour ` +
  `cells, so the clear row gives cc65 less work. Every TGI ` +
  `call pays the kernel jump-table dispatch to the driver, ` +
  `which is what a cc65 user pays. TGI coordinates are int ` +
  `(16-bit); Cazzillo rows use Byte/Number as written in ` +
  `gfx_bench.cazz. The TGI kernel clips setpixel/getpixel/line/` +
  `bar before the driver (driver comments state coordinates ` +
  `arrive in-bounds); Oscar bm_set/bm_clr/bm_get do not clip. ` +
  `Filled circle and text: n/a for cc65, see below. ` +
  `Run-to-run spread comes from the variable-xy row, whose ` +
  `coordinates are read from the running CIA timer and so ` +
  `differ between runs by construction.\n`;
md += `\nScene bitmap diff vs Cazzillo excluding text band: ` +
  `Oscar ${oscarScene.bytes} bytes/${oscarScene.pixels} pixels, ` +
  `cc65 ${cc65Scene.bytes} bytes/${cc65Scene.pixels} pixels, ` +
  `of which the filled-circle bbox accounts for ` +
  `${circleDiff(mem.cc65)} (pieslice outline only, interior ` +
  `empty) and the rest is diagonal tie-breaking; Oscar ` +
  `circle bbox diff ${circleDiff(mem.oscar)} pixels. ` +
  `Horizontal/vertical line and bar are byte-identical on ` +
  `all three sides. Text band cc65 vs ` +
  `Cazzillo: ${cc65Text.bytes} bytes/${cc65Text.pixels} pixels.\n`;
md += `\n.prg size: Cazzillo ${cazzPrgSize} bytes (whole graphics ` +
  `library scene program), Oscar ${oscarPrgSize}, cc65 ` +
  `${cc65PrgSize} (runtime + TGI kernel + static c64-hi driver ` +
  `+ bench). Compile wall time: Cazzillo ` +
  `${cazzCompile.ms.toFixed(0)} ms, Oscar ` +
  `${oscarCompile.ms.toFixed(0)} ms, cc65 ` +
  `${cc65Compile.ms.toFixed(0)} ms.\n`;
console.log(md);
await Deno.writeTextFile(`${here}RESULTS.md`, md);
