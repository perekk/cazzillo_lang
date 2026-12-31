// Div/mod by a general constant probe: compile, one VICE
// warp run, result bytes at $C800 against an oracle. The
// program divides every 16-bit value by 10 (quotient and
// remainder, the divmod CSE pair) into a checksum, then pins
// representative shapes: wide divisors, byte dividend,
// signed operands/divisors, Long by a byte constant, and
// division by zero through the generic path.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/div_const_probe.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-divconst-" });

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
  "tests/div_const_probe.cazz",
]);
const asm = await Deno.readTextFile(`${root}tests/div_const_probe.asm`);
if (!asm.includes("zp_divc_loop")) {
  throw new Error("constant restoring loop not emitted");
}
if (!asm.includes("zp_ldivc_loop")) {
  throw new Error("Long constant restoring loop not emitted");
}
const sym = await Deno.readTextFile(`${root}tests/div_const_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/divconst.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/div_const_probe.prg`,
    "-initbreak", `0x${parseInt(endPrg[1], 16).toString(16)}`,
    "-limitcycles", "500000000",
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
for (let w = 0; w < 65536; w++) {
  const q = Math.floor(w / 10);
  const r = w % 10;
  acc = (((acc << 1) & 65535) + (acc >> 15) + q + r * 257) & 65535;
}
const w = 54321;
const b = (v: number) => v & 255;
const expected = [
  b(acc), b(acc >> 8),
  b(Math.floor(w / 3)), b(w % 3),
  b(Math.floor(w / 40)), b(w % 40),
  b(Math.floor(w / 320)), b(w % 320),
  b(Math.floor(w / 1000)), b(w % 1000),
  b(Math.floor(w / 65535)), b(w % 65535),
  b(Math.floor(237 / 10)), b(237 % 10),
  b(Math.trunc(-12345 / 10)), b(-12345 % 10),
  b(Math.trunc(-12345 / -7)), b(-12345 % -7),
  b(Math.trunc(-100 / 7)), b(-100 % 7),
  b(Math.floor(4000000000 / 7)), b(4000000000 % 7),
  b(Math.trunc(-2000000000 / 7)), b(-2000000000 % 7),
  b(65535), b(w),
];
const got = [...mem.slice(0xc800, 0xc800 + expected.length)];
if (JSON.stringify(got) !== JSON.stringify(expected)) {
  throw new Error(
    `result mismatch:\n got ${got.join(",")}\n exp ${expected.join(",")}`,
  );
}
console.log(
  `div_const_probe OK: exhaustive /10+%10 checksum ${acc}, ` +
    `${expected.length} result bytes match`,
);
