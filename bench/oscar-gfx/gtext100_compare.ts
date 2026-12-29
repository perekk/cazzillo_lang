// 100 deterministic fill-rects: Cazzillo vs Oscar64.
// Same index-derived geometry/colour both sides,
// hires+clear, CIA2 timing, VICE RAM dump compare
// of bitmap $E000 and cells $C400. Oscar default:
// bm_rect_fill + manual cell colouring
// (same visual work); BITMAP_ONLY: native library
// work, no cell colour (declared asymmetry).
const here = new URL(".", import.meta.url).pathname;
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "gtext-" });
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
async function cazzVariant(name: string, src: string) {
  const c = await run(["deno", "run", "--allow-all", "cazz.ts",
    "c64", "compile", `bench/oscar-gfx/${src}`]);
  await Deno.copyFile(`${here}${src.replace(".cazz",".prg")}`, `${tmp}/${name}.prg`);
  const sym = await Deno.readTextFile(`${here}${src.replace(".cazz",".sym")}`);
  const endPrg = parseInt(sym.match(/^END_PRG\s+([0-9a-f]+)/mi)![1], 16);
  const size = (await Deno.stat(`${tmp}/${name}.prg`)).size;
  const mem = await viceDump(`${tmp}/${name}.prg`, endPrg);
  return { size, mem, ms: c.ms };
}
const cc = await cazzVariant("cazz", "gtext100.cazz");
const cazzSize = cc.size, cazzMem = cc.mem;
// Oscar variants
async function oscarVariant(name: string, extra: string[]) {
  const c = await run([oscar, "-O3", "-n", ...extra, "gtext100.c"], here);
  await Deno.copyFile(`${here}gtext100.prg`, `${tmp}/${name}.prg`);
  await Deno.copyFile(`${here}gtext100.map`, `${tmp}/${name}.map`);
  const lbl = await Deno.readTextFile(`${here}gtext100.lbl`);
  const fin = parseInt(lbl.match(/al ([0-9a-f]+) \.finished/i)![1], 16);
  const size = (await Deno.stat(`${tmp}/${name}.prg`)).size;
  const mem = await viceDump(`${tmp}/${name}.prg`, fin);
  return { size, mem, ms: c.ms,
    map: await Deno.readTextFile(`${tmp}/${name}.map`) };
}
const oscBmp = await oscarVariant("oscar-clipped", []);
const oscRaw = await oscarVariant("oscar-unclipped", ["-DUNCLIPPED"]);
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
  ["Cazzillo gtext grid 8x8 system font", cazzSize, cazzMem],
  ["Oscar bm_put_chars clipped tinyfont", oscBmp.size, oscBmp.mem],
  ["Oscar bmu_put_chars unclipped tinyfont", oscRaw.size, oscRaw.mem],
] as const;
let md = "# gtext100\n\nSame string/positions; asymmetry: Cazzillo 8x8 system font vs Oscar proportional tinyfont, bitmap diff is font design, cells 0 diff. Setup outside timing, total=clear+100.\n\n| program | bytes | total | loop | cycles/text |\n|---|---:|---:|---:|---:|\n";
for (const [name, size, mem] of rows)
  md += `| ${name} | ${size} | ${cyc(mem,0)} | ${cyc(mem,1)} | ` +
    `${Math.round(cyc(mem,1)/100)} |\n`;
md += `\n*loop column includes one clear; per-text is ` +
  `loop/100, clear amortised over 100 texts.\n\n`;
for (const [name, , mem] of rows.slice(1)) {
  const bm = diff(cazzMem, mem, 0xe000, 8000);
  const ce = diff(cazzMem, mem, 0xc400, 1000);
  md += `${name} vs Cazzillo: bitmap diff ${bm.bytes} bytes/` +
    `${bm.bits} pixels, cells diff ${ce.bytes}/1000 bytes.\n`;
}
md += `\nCompile wall: Cazzillo ${cc.ms.toFixed(0)} ms, ` +
  `Oscar bitmap ${oscBmp.ms.toFixed(0)} ms ` +
  `(host shared, indicative only).\n`;
console.log(md);
await Deno.writeTextFile(`${here}GTEXT100.md`, md);
await Deno.writeTextFile(`${tmp}/keep.txt`, tmp);
console.log("TMP", tmp);
