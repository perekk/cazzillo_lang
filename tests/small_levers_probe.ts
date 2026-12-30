// Small-levers probe (Quinto): compile, one VICE warp
// run, result bytes at $C800 compared against an oracle
// computed here. Also checks the indexed lowering fired
// in the emitted asm (literal and pointer operands).
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/small_levers_probe.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-small-levers-" });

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
  "tests/small_levers_probe.cazz",
]);
const asm = await Deno.readTextFile(`${root}tests/small_levers_probe.asm`);
for (const needle of ["multiple of 256", "known length", "straight into its slot"]) {
  if (!asm.includes(needle)) {
    throw new Error(`mul-const lowering missing in asm: ${needle}`);
  }
}
const sym = await Deno.readTextFile(`${root}tests/small_levers_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/peekpoke.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/small_levers_probe.prg`,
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

const word = (v: number) => [v & 255, (v >> 8) & 255];
const cmp512 = (v: number) =>
  (v < 512 ? 1 : 0) + (v <= 512 ? 2 : 0) + (v > 512 ? 4 : 0) +
  (v >= 512 ? 8 : 0) + (v === 512 ? 16 : 0);
const bool768 = (v: number) =>
  (v < 768 ? 1 : 0) + (v <= 768 ? 2 : 0) + (v > 768 ? 4 : 0) +
  (v >= 768 ? 8 : 0) + (v === 768 ? 16 : 0);
const expected = [
  cmp512(511), cmp512(512), cmp512(513), cmp512(0),
  cmp512(65535), cmp512(256),
  bool768(767), bool768(768), bool768(769), bool768(0),
  1, 0, 1, 0, 0, 0, 1,
  14, 3, 14, 4, 4, 7, 5, 14,
  ...word(200 << 3), ...word((200 << 10) & 65535),
  ...word(4660 >> 4), 0, 0,
  ...word((4660 + 1000) & 65528), ...word(4660 & 255),
  ...word((4660 << 3) & 65535), ...word(((4660 << 3) & 65535) >> 5),
  (200 << 2) & 255,
  ...word((-100 >> 2) & 65535), ...word((-25 >> 3) & 65535),
];
for (let n = 0; n < expected.length; n++) {
  const got = mem[51200 + n];
  if (got !== expected[n]) {
    throw new Error(`result ${n}: got ${got}, expected ${expected[n]}`);
  }
}
console.log(`small_levers_probe: ${expected.length}/${expected.length} ok`);
