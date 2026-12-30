// Demo 215 frame-work check: compile probe and
// demo with --allow-selfmod, VICE warp PAL, CIA
// cycles per loop step at $C800 (even-X saucers,
// odd-X saucers, explosion step), oracle screen
// and colour 1000/1000 against the scribble
// pattern after every background is restored.
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/lores-demo/check_demo.ts
const root = new URL("../..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-demo215-" });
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
for (const src of ["bench/lores-demo/probe_frame.cazz",
    "examples/c64/215_C64_lores_ships.cazz"]) {
  console.log((await run(["deno", "run", "--allow-all", "cazz.ts",
    "c64", "compile", src, "--allow-selfmod"]))
    .trim().split("\n").pop());
  const prg = await Deno.readFile(
    `${root}${src.replace(/\.cazz$/, ".prg")}`);
  console.log(`size ${src}: ${prg.length} B prg`);
}
const sym = await Deno.readTextFile(
  `${root}bench/lores-demo/probe_frame.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/probe.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: ["-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}bench/lores-demo/probe_frame.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "400000000", "-directory", viceDir],
  stdin: "piped", stdout: "piped", stderr: "piped",
});
const child = vice.spawn();
const writer = child.stdin.getWriter();
await writer.write(new TextEncoder().encode(
  ["bank ram", `bsave "${dump}" 0 $0000 $ffff`,
   "bank io", `bsave "${tmp}/col.bin" 0 $d800 $dbff`,
   "quit", ""].join("\n")));
await writer.close();
await child.output();
const mem = await Deno.readFile(dump);
if (mem.length < 65536) throw new Error("no RAM dump: probe did not end");
const longAt = (a: number) =>
  mem[a] + mem[a + 1] * 256 + mem[a + 2] * 65536 + mem[a + 3] * 16777216;
const labels = ["frame even-X, player still",
  "frame odd-X, player still", "frame odd-X, player moving",
  "explosion step, boom sprite", "two saucers odd restore/grab/stamp",
  "player restore/grab/stamp", "keys+bullet", "circles only"];
for (let i = 0; i < labels.length; i++) {
  const cyc = longAt(51200 + i * 4) / 100;
  console.log(`${labels[i]}: ${Math.round(cyc)} cycles/step = ` +
    `${(cyc / 19656).toFixed(2)} PAL frames, ` +
    `smc builds so far ${mem[51472 + i]}`);
}
const QUAD = [32,126,124,226,123,97,255,236,108,127,225,251,98,252,254,160];
const col = await Deno.readFile(`${tmp}/col.bin`);
let scrOk = 0, colOk = 0;
for (let i = 0; i < 1000; i++) {
  if (mem[0x400 + i] === QUAD[i & 15]) scrOk++;
  if ((col[i] & 15) === (i % 13) + 1) colOk++;
}
console.log(`smc builds after warm ${mem[51490]}, after boom prime ${mem[51491]}`);
console.log(`oracle after restore-all: screen ${scrOk}/1000 colour ${colOk}/1000`);
if (scrOk !== 1000 || colOk !== 1000) throw new Error("oracle mismatch");
console.log("check_demo OK");
