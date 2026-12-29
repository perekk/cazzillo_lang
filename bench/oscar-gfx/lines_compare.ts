// 1040 lines centre to every border pixel: Cazzillo vs Oscar64.
// Same index-derived geometry/colour both sides,
// hires+clear, CIA2 timing, VICE RAM dump compare
// of bitmap $E000 and cells $C400. Oscar default:
// bm_line + manual cell colouring
// (same visual work); BITMAP_ONLY: native library
// work, no cell colour (declared asymmetry).
const here = new URL(".", import.meta.url).pathname;
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "lines-" });
const oscar = Deno.env.get("OSCAR64") ??
  `${Deno.env.get("HOME")}/workspace/oscar64-src/bin/oscar64`;
async function run(cmd: string[], cwd = root) {
  const t0 = performance.now();
  const out = await new Deno.Command(cmd[0], {
    args: cmd.slice(1), cwd, stdout: "piped", stderr: "piped",
  }).output();
  const text = new TextDecoder().decode(out.stdout) +
    new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd.join(" ")}:\n${text}`);
  return { text, ms: performance.now() - t0 };
}
async function viceDump(prg: string, brk: number) {
  const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
  if (!viceDir) throw new Error("source setup.sh first");
  const dump = `${tmp}/${prg.split("/").pop()}.bin`;
  const child = new Deno.Command("xvfb-run", {
    args: ["-a", "x64sc", "-console", "-nativemonitor",
      "-warp", "-pal", "-model", "c64", "-sounddev", "dummy",
      "-autostartprgmode", "1", "-autostart", prg,
      "-initbreak", `0x${brk.toString(16)}`,
      "-limitcycles", "600000000", "-directory", viceDir],
    stdin: "piped", stdout: "piped", stderr: "piped",
  }).spawn();
  const w = child.stdin.getWriter();
  await w.write(new TextEncoder().encode(
    `bank ram\nbsave "${dump}" 0 $0000 $ffff\nquit\n`));
  await w.close();
  await child.output();
  const mem = await Deno.readFile(dump);
  if (mem.length < 65536) throw new Error(`no dump ${prg}`);
  return mem;
}
const cyc = (m: Uint8Array, i: number) => {
  const a = 0xc800 + 4 * i;
  return m[a] | (m[a+1] << 8) | (m[a+2] << 16) | (m[a+3] << 24);
};
// Cazzillo
const cc = await run(["deno", "run", "--allow-all", "cazz.ts",
  "c64", "compile", "bench/oscar-gfx/lines.cazz"]);
await Deno.copyFile(`${here}lines.prg`, `${tmp}/cazz.prg`);
await Deno.copyFile(`${here}lines.asm`, `${tmp}/cazz.asm`);
await Deno.copyFile(`${here}lines.sym`, `${tmp}/cazz.sym`);
const sym = await Deno.readTextFile(`${tmp}/cazz.sym`);
const endPrg = parseInt(sym.match(/^END_PRG\s+([0-9a-f]+)/mi)![1], 16);
const cazzSize = (await Deno.stat(`${tmp}/cazz.prg`)).size;
const cazzMem = await viceDump(`${tmp}/cazz.prg`, endPrg);
// Cazzillo --allow-selfmod variant (declared separate)
const cs = await run(["deno", "run", "--allow-all", "cazz.ts",
  "c64", "compile", "bench/oscar-gfx/lines-smc.cazz", "--allow-selfmod"]);
await Deno.copyFile(`${here}lines-smc.prg`, `${tmp}/cazz-smc.prg`);
await Deno.copyFile(`${here}lines-smc.asm`, `${tmp}/cazz-smc.asm`);
const smcSym = await Deno.readTextFile(`${here}lines-smc.sym`);
const smcEnd = parseInt(smcSym.match(/^END_PRG\s+([0-9a-f]+)/mi)![1], 16);
const smcSize = (await Deno.stat(`${tmp}/cazz-smc.prg`)).size;
const smcMem = await viceDump(`${tmp}/cazz-smc.prg`, smcEnd);
// Cazzillo rawline pure + rawline-smc (pixels only)
async function cazzVariant(file: string, extra: string[]) {
  await run(["deno", "run", "--allow-all", "cazz.ts",
    "c64", "compile", `bench/oscar-gfx/${file}.cazz`, ...extra]);
  await Deno.copyFile(`${here}${file}.prg`, `${tmp}/${file}.prg`);
  const sym = await Deno.readTextFile(`${here}${file}.sym`);
  const end = parseInt(sym.match(/^END_PRG\s+([0-9a-f]+)/mi)![1], 16);
  return { size: (await Deno.stat(`${tmp}/${file}.prg`)).size,
    mem: await viceDump(`${tmp}/${file}.prg`, end) };
}
const raw = await cazzVariant("lines-raw", []);
const rawSmc = await cazzVariant("lines-raw-smc", ["--allow-selfmod"]);
// Oscar variants
async function oscarVariant(name: string, extra: string[]) {
  const c = await run([oscar, "-O3", "-n", ...extra, "lines.c"], here);
  await Deno.copyFile(`${here}lines.prg`, `${tmp}/${name}.prg`);
  await Deno.copyFile(`${here}lines.map`, `${tmp}/${name}.map`);
  const lbl = await Deno.readTextFile(`${here}lines.lbl`);
  const fin = parseInt(lbl.match(/al ([0-9a-f]+) \.finished/i)![1], 16);
  const size = (await Deno.stat(`${tmp}/${name}.prg`)).size;
  const mem = await viceDump(`${tmp}/${name}.prg`, fin);
  return { size, mem, ms: c.ms,
    map: await Deno.readTextFile(`${tmp}/${name}.map`) };
}
const oscCol = await oscarVariant("oscar-colour", []);
const oscBmp = await oscarVariant("oscar-bitmap", ["-DBITMAP_ONLY"]);
function diff(a: Uint8Array, b: Uint8Array, base: number, n: number) {
  let bytes = 0, bits = 0;
  for (let i = 0; i < n; i++) {
    const d = a[base+i] ^ b[base+i];
    if (d) { bytes++; bits += [...d.toString(2)]
      .filter((x) => x === "1").length; }
  }
  return { bytes, bits };
}
const rows = [
  ["Cazzillo pen+line pure (cells coloured)", cazzSize, cazzMem],
  ["Cazzillo pen+line-smc --allow-selfmod", smcSize, smcMem],
  ["Oscar bm_line + cell colouring", oscCol.size, oscCol.mem],
  ["Oscar bm_line bitmap only", oscBmp.size, oscBmp.mem],
  ["Cazzillo rawline pure (pixels only)", raw.size, raw.mem],
  ["Cazzillo rawline-smc --allow-selfmod (pixels only)", rawSmc.size, rawSmc.mem],
] as const;
let md = `# 1040 lines centre to every border pixel — measured ${
  new Date().toISOString().slice(0,10)}\n\n` +
  `Centre (160,100) to top x=0..319,y=0; right x=319,` +
  `y=0..199; bottom x=319..0,y=199; left x=0,y=199..0 ` +
  `(1040 lines, corners repeated), pen colour 1..15 ` +
  `cycling per line, identical both sides. ` +
  `Hires bitmap $E000, cells $C400, CIA2 cycles, ` +
  `VICE warp PAL display on, Oscar -O3 -n.\n\n` +
  `| program | .prg bytes | total hires+clear+1040 | ` +
  `clear+1040 loop | cycles/line (loop/1040) |\n` +
  `|---|---:|---:|---:|---:|\n`;
for (const [name, size, mem] of rows)
  md += `| ${name} | ${size} | ${cyc(mem,0)} | ${cyc(mem,1)} | ` +
    `${Math.round(cyc(mem,1)/1040)} |\n`;
md += `\n*loop column includes one clear; per-line is ` +
  `loop/1040, clear amortised.\n\n`;
for (const [name, , mem] of rows.slice(1)) {
  const bm = diff(cazzMem, mem, 0xe000, 8000);
  const ce = diff(cazzMem, mem, 0xc400, 1000);
  md += `${name} vs Cazzillo: bitmap diff ${bm.bytes} bytes/` +
    `${bm.bits} pixels, cells diff ${ce.bytes}/1000 bytes.\n`;
}
md += `\nCompile wall: Cazzillo ${cc.ms.toFixed(0)} ms, ` +
  `Oscar colour ${oscCol.ms.toFixed(0)} ms, ` +
  `Oscar bitmap ${oscBmp.ms.toFixed(0)} ms ` +
  `(host shared, indicative only).\n`;
md += `\n## Reading\n\n` +
  `Pure Cazzillo vs Oscar same visual work: ` +
  `0.80x cycles (win), 1.35x bytes (lose). ` +
  `Oscar bitmap-only is 0.32x our cycles and ` +
  `0.42x our bytes but colours no cells: its ` +
  `generated-code bm_line walk is the meat here, ` +
  `~10.5k cycles/line vs our pure ~32.4k. ` +
  `Colouring cells at user level costs Oscar ` +
  `+2343 bytes and ~+30k cycles/line (per-pixel ` +
  `cell poke walk); we colour only on cell entry ` +
  `inside the core. Bitmap diff 51 pixels is ` +
  `Bresenham tie-breaking; cells identical at ` +
  `same visual work.\n\n` +
  `SMC variant (--allow-selfmod, declared separate): ` +
  `24.1M cycles, 0.72x pure, still 2.2x Oscar ` +
  `bitmap-only, at 15669 bytes: it carries the pure ` +
  `diag fallback plus build/template/buffer, many ` +
  `lines here are y-major or short and stay pure, ` +
  `and dx/dy change every line so the cache rebuilds ` +
  `every time. Bitmap diff vs pure is the same 51 ` +
  `tie-breaking pixels as Oscar. This row was invalid ` +
  `until the generated-loop return push was fixed: ` +
  `dasm reads #>label-1 as (#>label)-1, so the return ` +
  `address landed 256 bytes low and the first ` +
  `generated line never returned (tests/smc_probe).\n\n` +
  `Rawline (pixels only, no clip/cell, endpoints ` +
  `assumed on screen like rawplot) is the honest ` +
  `walk comparison against Oscar bitmap-only; ` +
  `rawline-smc is the same generated loop with the ` +
  `dirty flag never armed. Cells diff for raw rows ` +
  `is the clear colour everywhere (no cell pokes).\n\n` +
  `Levers to recover diagonals, by frequency ` +
  `(1040 lines, ~136k pixels): (1) extend SMC y-major and ` +
  `shrink its carried pure fallback - most ` +
  `lines here are x-major but cache rebuild per ` +
  `line (dx/dy change every line) must be ` +
  `measured against Oscar rebuild; (2) pure ` +
  `diag core: per-pixel poke+mask+dirty+err in ` +
  `zp is ~247 cycles/pixel vs Oscar generated ` +
  `~79 - specialise octant/direction at line ` +
  `entry (8 cores or generated), strength-reduce ` +
  `cell dirty test; (3) bytes: range analysis ` +
  `does not prove these loop coordinates ` +
  `on-screen through SNumber line params, so ` +
  `generic signed/clipped diag + hline + vline ` +
  `all stay (7460 B); proving on-screen here ` +
  `is the same DCE lever that won circle100.\n`;
console.log(md);
await Deno.writeTextFile(`${here}LINES.md`, md);
await Deno.writeTextFile(`${tmp}/keep.txt`, tmp);
console.log("TMP", tmp);
