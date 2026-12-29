// Pure diagonal bench runner: compile diag_bench.cazz,
// VICE warp PAL, CIA2 totals at $C800, scene bitmap
// ($E000, 8000 bytes) hash + optional byte compare
// against a saved baseline dump.
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/diag-pure/run.ts [baseline.bin] [save.bin]
const here = new URL(".", import.meta.url).pathname;
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "diag-pure-" });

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

const t0 = performance.now();
await run(["deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
  "bench/diag-pure/diag_bench.cazz"]);
const compileMs = Math.round(performance.now() - t0);
const prg = `${here}diag_bench.prg`;
const prgSize = (await Deno.stat(prg)).size;
const sym = await Deno.readTextFile(`${here}diag_bench.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in diag_bench.sym");

const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/ram.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: ["-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", prg, "-initbreak", `0x${endPrg[1]}`,
    "-limitcycles", "600000000", "-directory", viceDir],
  stdin: "piped", stdout: "piped", stderr: "piped",
});
const child = vice.spawn();
const writer = child.stdin.getWriter();
await writer.write(new TextEncoder().encode(
  ["bank ram", `bsave "${dump}" 0 $0000 $ffff`, "quit", ""].join("\n")));
await writer.close();
await child.output();
const mem = await Deno.readFile(dump);
if (mem.length < 65536) throw new Error("no RAM dump: break not reached");

const rows: [string, number][] = [
  ["diag 320x200", 20], ["shallow 320x40", 20], ["steep 40x200", 20],
  ["reverse diag", 20], ["negative slope", 20], ["rawline diag", 20],
  ["diag 160x100", 40], ["shallow 320x8", 20],
];
console.log(`prg ${prgSize} bytes, compile ${compileMs} ms`);
rows.forEach(([name, reps], i) => {
  const a = 0xc800 + 4 * i;
  const total = mem[a] | (mem[a + 1] << 8) | (mem[a + 2] << 16) |
    (mem[a + 3] << 24);
  console.log(`${name}: ${Math.round(total / reps)} cycles/call (${total}/${reps})`);
});

const bitmap = mem.slice(0xe000, 0xe000 + 8000);
let hash = 2166136261;
for (const b of bitmap) { hash ^= b; hash = Math.imul(hash, 16777619); }
console.log(`scene bitmap fnv1a ${(hash >>> 0).toString(16)}`);
if (Deno.args[1]) await Deno.writeFile(Deno.args[1], bitmap);
if (Deno.args[0] && Deno.args[0] !== "-") {
  const base = await Deno.readFile(Deno.args[0]);
  let diffBytes = 0, diffPixels = 0;
  for (let i = 0; i < 8000; i++) {
    const d = bitmap[i] ^ base[i];
    if (d) {
      diffBytes++;
      diffPixels += d.toString(2).split("1").length - 1;
    }
  }
  console.log(`bitmap vs baseline: ${diffBytes} bytes, ${diffPixels} pixels differ`);
}
