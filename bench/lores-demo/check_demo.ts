// Demo 215 frame-work check: compile probes and
// demo with --allow-selfmod, VICE warp PAL, CIA
// cycles per frame iteration at $C800 (one saucer
// behind the beam, player frame, explosion update;
// probe_small: 12x6 saucers), oracle screen and
// colour 1000/1000 against the scribble pattern
// after every background is restored (the probes
// no longer redraw the pattern at the end, so a
// bullet trail or any other residue fails it).
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all bench/lores-demo/check_demo.ts
const root = new URL("../..", import.meta.url).pathname;
// Orbit tables must hold all 64 steps: a short
// orbit-y once read the next table (Y 1 and 3) and
// the right saucer jumped to the top when the two
// were aligned at mid-screen. Pairs stay equal and
// opposite steps sum to twice the centre Y, 28.
{
  const demo = await Deno.readTextFile(
    `${root}examples/c64/215_C64_chunky_ships.cazz`);
  const table = (name: string) => {
    const m = demo.match(new RegExp(
      `'${name} rom-array Byte \\[([\\s\\S]*?)\\]`));
    if (!m) throw new Error(`${name} table not found`);
    return m[1].trim().split(/\s+/).map(Number);
  };
  const ox = table("orbit-x"), oy = table("orbit-y");
  if (ox.length !== 64 || oy.length !== 64)
    throw new Error(`orbit lengths ${ox.length}/${oy.length}, want 64/64`);
  for (let i = 0; i < 64; i += 2)
    if (oy[i] !== oy[i + 1] || oy[i] % 2 !== 0)
      throw new Error(`orbit-y pair at ${i}: ${oy[i]},${oy[i + 1]}`);
  for (let i = 0; i < 32; i++)
    if (oy[i] + oy[i + 32] !== 28)
      throw new Error(`orbit-y opposite at ${i}: ${oy[i]}+${oy[i + 32]}`);
  console.log("orbit tables 64/64, pairs even, opposite sums 28");
}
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
    "bench/lores-demo/probe_small.cazz",
    "bench/lores-demo/probe_ad.cazz",
    "bench/lores-demo/probe_trail.cazz",
    "examples/c64/215_C64_chunky_ships.cazz"]) {
  console.log((await run(["deno", "run", "--allow-all", "cazz.ts",
    "c64", "compile", src, "--allow-selfmod"]))
    .trim().split("\n").pop());
  const prg = await Deno.readFile(
    `${root}${src.replace(/\.cazz$/, ".prg")}`);
  console.log(`size ${src}: ${prg.length} B prg`);
}
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY") ?? "";
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
async function runProbe(name: string, labels: string[]) {
  const sym = await Deno.readTextFile(
    `${root}bench/lores-demo/${name}.sym`);
  const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
  if (!endPrg) throw new Error("END_PRG not in sym");
  const dump = `${tmp}/${name}.bin`;
  const vice = new Deno.Command("xvfb-run", {
    args: ["-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
      "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
      "-autostart", `${root}bench/lores-demo/${name}.prg`,
      "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
      "-limitcycles", "400000000", "-directory", viceDir],
    stdin: "piped", stdout: "piped", stderr: "piped",
  });
  const child = vice.spawn();
  const writer = child.stdin.getWriter();
  await writer.write(new TextEncoder().encode(
    ["bank ram", `bsave "${dump}" 0 $0000 $ffff`,
     "bank io", `bsave "${tmp}/${name}-col.bin" 0 $d800 $dbff`,
     "quit", ""].join("\n")));
  await writer.close();
  await child.output();
  const mem = await Deno.readFile(dump);
  if (mem.length < 65536) throw new Error("no RAM dump: probe did not end");
  const longAt = (a: number) =>
    mem[a] + mem[a + 1] * 256 + mem[a + 2] * 65536 + mem[a + 3] * 16777216;
  for (let i = 0; i < labels.length; i++) {
    const cyc = longAt(51200 + i * 4) / 100;
    console.log(`${labels[i]}: ${Math.round(cyc)} cycles/step = ` +
      `${(cyc / 19656).toFixed(2)} PAL frames, ` +
      `smc builds so far ${mem[51472 + i]}`);
  }
  const col = await Deno.readFile(`${tmp}/${name}-col.bin`);
  return { mem, col };
}
const frame = await runProbe("probe_frame", [
  "frame even-X one saucer+keys+bullet",
  "frame odd-X one saucer+keys+bullet",
  "player frame keys+bullet+redraw",
  "explosion ship update+keys+bullet",
  "one saucer odd restore/grab/stamp",
  "player restore/grab/stamp", "keys+bullet"]);
const trail = await runProbe("probe_trail", [
  "trail bad OLD order (x100)", "trail bad NEW order (x100)",
  "period still 50 iter", "period A/D 50 iter",
  "trail bad final (x100)"]);
const QUAD = [32,126,124,226,123,97,255,236,108,127,225,251,98,252,254,160];
const ad = await runProbe("probe_ad", [
  "A/D frame even-X saucer+player+keys+bullet",
  "A/D frame odd-X saucer+player+keys+bullet"]);
let adScr = 0, adCol = 0;
for (let i = 0; i < 1000; i++) {
  if (ad.mem[0x400 + i] === QUAD[i & 15]) adScr++;
  if ((ad.col[i] & 15) === (i % 13) + 1) adCol++;
}
console.log(`oracle probe_ad: screen ${adScr}/1000 colour ${adCol}/1000`);
if (adScr !== 1000 || adCol !== 1000) throw new Error("ad oracle mismatch");
const mem = frame.mem;
const small = await runProbe("probe_small", [
  "small 12x6 one even", "small 12x6 one odd-X",
  "four small grouped", "two small grouped",
  "frame four small+keys+bullet player still",
  "frame two small+player+keys+bullet"]);
const col = frame.col;
let scrOk = 0, colOk = 0;
for (let i = 0; i < 1000; i++) {
  if (mem[0x400 + i] === QUAD[i & 15]) scrOk++;
  if ((col[i] & 15) === (i % 13) + 1) colOk++;
}
console.log(`smc builds after warm ${mem[51490]}, after boom prime ${mem[51491]}`);
console.log(`oracle probe_frame: screen ${scrOk}/1000 colour ${colOk}/1000`);
if (scrOk !== 1000 || colOk !== 1000) throw new Error("oracle mismatch");
let sScr = 0, sCol = 0;
for (let i = 0; i < 1000; i++) {
  if (small.mem[0x400 + i] === QUAD[i & 15]) sScr++;
  if ((small.col[i] & 15) === (i % 13) + 1) sCol++;
}
console.log(`smc builds small after warm ${small.mem[51490]}`);
console.log(`oracle probe_small: screen ${sScr}/1000 colour ${sCol}/1000`);
if (sScr !== 1000 || sCol !== 1000) throw new Error("small oracle mismatch");
console.log("check_demo OK");
