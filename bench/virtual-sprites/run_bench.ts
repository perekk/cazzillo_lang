// Virtual-sprite bench runner: spr-commit cycles
// for n=8/9/16/32 (CIA2 timer in the probe, SEI
// excludes the raster handler), program sizes for
// the DCE comparison, handler size from symbols.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/virtual-sprites/run_bench.ts

const root = new URL("../..", import.meta.url).pathname;
const here = `${root}bench/virtual-sprites/`;
const tmp = await Deno.makeTempDir({ prefix: "cazz-vs-bench-" });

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

async function compile(path: string): Promise<number> {
  await run(["deno", "run", "--allow-all", "cazz.ts", "c64",
    "compile", path]);
  const prg = path.replace(/\.cazz$/, ".prg");
  return (await Deno.stat(prg.startsWith("/") ? prg : root + prg)).size;
}

async function viceDump(prg: string, symPath: string): Promise<Uint8Array> {
  const sym = await Deno.readTextFile(symPath);
  const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
  if (!endPrg) throw new Error(`END_PRG not in ${symPath}`);
  const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
  if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
  const dump = `${tmp}/mem.bin`;
  const child = new Deno.Command("xvfb-run", {
    args: [
      "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
      "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
      "-autostart", prg,
      "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
      "-limitcycles", "200000000", "-directory", viceDir,
    ],
    stdin: "piped", stdout: "piped", stderr: "piped",
  }).spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode([
    "bank ram", `bsave "${dump}" 0 $0000 $ffff`, "quit", "",
  ].join("\n")));
  await writer.close();
  await child.output();
  return await Deno.readFile(dump);
}

const template = await Deno.readTextFile(`${here}commit_bench.cazz`);
for (const n of [8, 9, 16, 32]) {
  const src = `${tmp}/commit_bench_${n}.cazz`;
  await Deno.writeTextFile(src, template.replaceAll("NVAL", String(n)));
  const size = await compile(src);
  const mem = await viceDump(
    `${tmp}/commit_bench_${n}.prg`, `${tmp}/commit_bench_${n}.sym`);
  const total = (mem[0xc800] | (mem[0xc801] << 8) |
    (mem[0xc802] << 16) | (mem[0xc803] << 24)) >>> 0;
  const cold = (mem[0xc804] | (mem[0xc805] << 8) |
    (mem[0xc806] << 16) | (mem[0xc807] << 24)) >>> 0;
  console.log(`n=${n}: warm commit ${(total / 200).toFixed(1)} cycles, ` +
    `cold commit ${(cold / 200).toFixed(1)} cycles ` +
    `(200 commits each), prg ${size} bytes`);
}

for (const [label, path] of [
  ["210 low-level sprites only", "examples/c64/210_C64_sprites.cazz"],
  ["216 virtual demo n=16", "examples/c64/216_C64_virtual_sprites.cazz"],
  ["217 virtual demo n=32 grid", "examples/c64/217_C64_virtual_sprites_32.cazz"],
  ["graphics, no sprites", "bench/virtual-sprites/nospr.cazz"],
] as const) {
  console.log(`${label}: prg ${await compile(path)} bytes`);
}

const sym = await Deno.readTextFile(
  `${root}examples/c64/216_C64_virtual_sprites.sym`);
const addr = (name: string) => {
  const m = sym.match(new RegExp(`^${name}\\s+([0-9a-fA-F]+)`, "m"));
  if (!m) throw new Error(`${name} not in demo sym`);
  return parseInt(m[1], 16);
};
console.log(`raster handler: ${addr("gfx_vs_bits") + 8 - addr("gfx_vs_irq")} ` +
  `bytes including the bit table`);
