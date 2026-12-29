// SMC regression probe: compile tests/smc_probe.cazz
// with --allow-selfmod, run it in VICE warp, and check
// it reaches END_PRG with the marker written after the
// generated line and pixels in the bitmap. Before the
// return-address fix this hung inside the first
// generated loop and produced no dump at all.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/smc_probe.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-smc-" });

async function run(cmd: string[]): Promise<string> {
  const out = await new Deno.Command(cmd[0], {
    args: cmd.slice(1), cwd: root, stdout: "piped", stderr: "piped",
  }).output();
  const text = new TextDecoder().decode(out.stdout) +
    new TextDecoder().decode(out.stderr);
  if (!out.success) throw new Error(`${cmd.join(" ")} failed:\n${text}`);
  return text;
}

await run(["deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
  "tests/smc_probe.cazz", "--allow-selfmod", "--quiet"]);
const sym = await Deno.readTextFile(`${root}tests/smc_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in smc_probe.sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/smc.bin`;
const child = new Deno.Command("xvfb-run", {
  args: ["-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/smc_probe.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "50000000", "-directory", viceDir],
  stdin: "piped", stdout: "piped", stderr: "piped",
}).spawn();
const writer = child.stdin.getWriter();
await writer.write(new TextEncoder().encode(
  `bank ram\nbsave "${dump}" 0 $0000 $ffff\nquit\n`));
await writer.close();
await child.output();
let mem: Uint8Array;
try {
  mem = await Deno.readFile(dump);
} catch {
  throw new Error("no RAM dump: SMC line never returned to END_PRG");
}
const bitmapNz = mem.slice(0xe000, 0xe000 + 8000).filter((b) => b).length;
if (mem[0xc800] !== 42) throw new Error(`marker ${mem[0xc800]}, expected 42`);
if (bitmapNz === 0) throw new Error("bitmap empty after SMC line");
console.log(`ok smc_probe: returned, marker 42, bitmap ${bitmapNz} nonzero bytes`);
