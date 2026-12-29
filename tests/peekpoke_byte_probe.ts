// Byte-indexed peek/poke probe: compile, one VICE warp
// run, result bytes at $C800 compared against an oracle
// computed here. Also checks the indexed lowering fired
// in the emitted asm (literal and pointer operands).
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/peekpoke_byte_probe.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-peekpoke-" });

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
  "tests/peekpoke_byte_probe.cazz",
]);
const asm = await Deno.readTextFile(`${root}tests/peekpoke_byte_probe.asm`);
for (const needle of ["byte-indexed $0500,Y", "byte-indexed (", "byte-indexed $0600,Y"]) {
  if (!asm.includes(needle)) {
    throw new Error(`indexed lowering missing in asm: ${needle}`);
  }
}
const sym = await Deno.readTextFile(`${root}tests/peekpoke_byte_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/peekpoke.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/peekpoke_byte_probe.prg`,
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

let acc = 0;
for (let i = 0; i < 250; i++) acc ^= (i ^ 90) & 255;
let page = 0;
for (let i = 0; i < 32; i++) page ^= (i + 0x20) & 255;
let num = 0;
for (let j = 0; j < 200; j++) num ^= j;
const expected = [
  acc, 0x77, 0x42, page, num, 0x99, 0x66, 1, 0x55,
  // 0x503 was overwritten by the page-crossing fill
  // (0x4f0+19, value 19+0x20); bump must not touch it.
  19 + 0x20,
];
for (let n = 0; n < expected.length; n++) {
  const got = mem[51200 + n];
  if (got !== expected[n]) {
    throw new Error(
      `result ${n}: got ${got}, expected ${expected[n]}`,
    );
  }
}
console.log(`peekpoke_byte_probe: ${expected.length}/${expected.length} ok`);
