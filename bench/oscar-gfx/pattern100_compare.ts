// Patterned fill-rects + dashed lines: Cazzillo vs Oscar64.
// Same index-derived geometry/colour both sides,
// hires+clear, CIA2 timing, VICE RAM dump compare
// of bitmap $E000 and cells $C400. Oscar default:
// bm_rect_fill + manual cell colouring
// (same visual work); BITMAP_ONLY: native library
// work, no cell colour (declared asymmetry).
const here = new URL(".", import.meta.url).pathname;
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "pattern100-" });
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
  "c64", "compile", "bench/oscar-gfx/pattern100.cazz"]);
await Deno.copyFile(`${here}pattern100.prg`, `${tmp}/cazz.prg`);
await Deno.copyFile(`${here}pattern100.asm`, `${tmp}/cazz.asm`);
await Deno.copyFile(`${here}pattern100.sym`, `${tmp}/cazz.sym`);
const sym = await Deno.readTextFile(`${tmp}/cazz.sym`);
const endPrg = parseInt(sym.match(/^END_PRG\s+([0-9a-f]+)/mi)![1], 16);
const cazzSize = (await Deno.stat(`${tmp}/cazz.prg`)).size;
const cazzMem = await viceDump(`${tmp}/cazz.prg`, endPrg);
// Oscar variants
async function oscarVariant(name: string, extra: string[]) {
  const c = await run([oscar, "-O3", "-n", ...extra, "pattern100.c"], here);
  await Deno.copyFile(`${here}pattern100.prg`, `${tmp}/${name}.prg`);
  await Deno.copyFile(`${here}pattern100.map`, `${tmp}/${name}.map`);
  const lbl = await Deno.readTextFile(`${here}pattern100.lbl`);
  const fin = parseInt(lbl.match(/al ([0-9a-f]+) \.finished/i)![1], 16);
  const size = (await Deno.stat(`${tmp}/${name}.prg`)).size;
  const mem = await viceDump(`${tmp}/${name}.prg`, fin);
  return { size, mem, ms: c.ms,
    map: await Deno.readTextFile(`${tmp}/${name}.map`) };
}
const oscBmp = await oscarVariant("oscar-bitmap", []);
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
  ["Cazzillo fill-pattern + line-pattern", cazzSize, cazzMem],
  ["Oscar bm_rect_pattern + bm_line pattern", oscBmp.size, oscBmp.mem],
] as const;
let md = `# Patterned fill-rects and dashed lines — measured ${
  new Date().toISOString().slice(0,10)}

Identical pattern both sides: checker tile
0xAA/0x55 for 100 fill-rects (fillrect100 geometry),
dash byte 0xAA for 100 horizontal lines
y=0..198 step 2 (diagonal tie-breaking vs Oscar
differs on some slopes, pre-existing plain-line
behaviour, so the dump-identical bench is the
horizontal dash; diagonal pattern phase is
oracle-probed in tests/check_graphics.ts). Hires bitmap $E000, cells
$C400, CIA2 cycles, VICE warp PAL display on,
Oscar -O3 -n. Fill scene compared by FNV-1a over
the bitmap (results[3]); final lines scene by dump.

| program | .prg bytes | total hires+clear+fill100 | clear+fill100 | clear+lines100 | fill FNV |
|---|---:|---:|---:|---:|---:|
`;
for (const [name, size, mem] of rows)
  md += `| ${name} | ${size} | ${cyc(mem,0)} | ${cyc(mem,1)} | ` +
    `${cyc(mem,2)} | ${cyc(mem,3) >>> 0} |\n`;
md += `\nFill FNV equal: ${cyc(cazzMem,3) === cyc(oscBmp.mem,3)}.\n`;
{
  const bm = diff(cazzMem, oscBmp.mem, 0xe000, 8000);
  const ce = diff(cazzMem, oscBmp.mem, 0xc400, 1000);
  md += `Lines scene Oscar vs Cazzillo: bitmap diff ${bm.bytes} bytes/` +
    `${bm.bits} pixels, cells diff ${ce.bytes}/1000 bytes.\n`;
}
md += `\nCompile wall: Cazzillo ${cc.ms.toFixed(0)} ms, ` +
  `Oscar ${oscBmp.ms.toFixed(0)} ms ` +
  `(host shared, indicative only).\n`;
console.log(md);
await Deno.writeTextFile(`${here}PATTERN100.md`, md);
await Deno.writeTextFile(`${tmp}/keep.txt`, tmp);
console.log("TMP", tmp);
