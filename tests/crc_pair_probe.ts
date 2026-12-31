// Resident-pair carry-shift probe: compile, one VICE warp
// run, (crc, j) words at $C800 compared against an oracle.
// Also checks the resident-pair lowering fired in asm.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/crc_pair_probe.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-crc-pair-" });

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

await run([
  "deno", "run", "--allow-all", "cazz.ts", "c64", "compile",
  "tests/crc_pair_probe.cazz",
]);
const asm = await Deno.readTextFile(`${root}tests/crc_pair_probe.asm`);
const resident = asm.split("low byte resident in accumulator").length - 1;
if (resident < 6) {
  throw new Error(`resident-pair lowering fired ${resident} times, want >= 6`);
}
const sym = await Deno.readTextFile(`${root}tests/crc_pair_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/crc-pair.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/crc_pair_probe.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "200000000",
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
if (mem.length < 65536) throw new Error("no RAM dump: probe did not reach END_PRG");

function oracle(crc: number, j: number, poly: number): [number, number, number] {
  let mix = 0;
  while (j < 8) {
    mix = crc & 32768;
    crc = (crc << 1) & 65535;
    if (mix === 32768) crc ^= poly;
    j++;
  }
  return [crc, j, mix];
}
const cases: [number, number, number][] = [
  [4660, 0, 4129],
  [48879, 3, 32773],
  [65280, 0, 255],
  [65280, 0, 65280],
  [4660, 8, 4129],
  [4660, 12, 4129],
  [4660, 0, 4129],
];
for (let n = 0; n < cases.length; n++) {
  const [crc, j, mix] = oracle(...cases[n]);
  const a = 0xc800 + 4 * n;
  const gotCrc = mem[a] + mem[a + 1] * 256;
  const gotJ = mem[a + 2];
  if (gotCrc !== crc || gotJ !== j) {
    throw new Error(
      `case ${n}: got crc=${gotCrc} j=${gotJ}, want crc=${crc} j=${j}`,
    );
  }
  if (n === 6) {
    const gotMix = mem[0xc81c] + mem[0xc81d] * 256;
    if (gotMix !== mix) {
      throw new Error(`live mix: got ${gotMix}, want ${mix}`);
    }
  }
}
console.log(`crc_pair_probe: ${cases.length}/${cases.length} ok, resident x${resident}`);
