// Call-argument staging probe: compile, check no R7 (or
// higher temporary) reference reaches the asm, one VICE
// warp run, result bytes at $C800 against an oracle.
//
// Regression: [10 + [i % 10]] !< as the fifth Byte
// argument emitted R7, which has no definition (the
// temporaries are R0-R6), and dasm failed unresolved.
// zpCallRegistersNeeded returns the static-staging bound
// when register staging does not fit, but compileZpCall
// used that bound to choose register staging and then
// evaluated the argument at its staging offset, where a
// generic div/mod needs four more registers.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/zp_call_staging_probe.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-zpstaging-" });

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
  "tests/zp_call_staging_probe.cazz",
]);
const asm = await Deno.readTextFile(
  `${root}tests/zp_call_staging_probe.asm`,
);
for (const line of asm.split("\n")) {
  const code = line.split(";")[0];
  const bad = code.match(/\bR(7|8|9|1[0-9])\b/);
  // R8-R13 are the hot pool and defined; R7 is not.
  if (bad && bad[1] === "7") {
    throw new Error(`undefined temporary in asm: ${line.trim()}`);
  }
}
const sym = await Deno.readTextFile(
  `${root}tests/zp_call_staging_probe.sym`,
);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/zpstaging.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/zp_call_staging_probe.prg`,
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

const i = 37;
const b = (v: number) => v & 255;
const head = b(i) + b(i + 1) + b(i + 2) + b(i + 3);
const reported = head + (10 + (i % 10));
const expected = [
  b(reported), // fifth Byte argument, cast of 10 + i % 10
  b(reported), // Number arguments, no cast
  b(head + 10 + Math.floor(i / 10)), // div
  b(head + 3 * (i % 10)), // mul of mod
  b(head + (i % 10)), // mod alone
  b(b(i) + b(i + 1) + b(i + 2) + (10 + (i % 10)) + b(i + 4)), // pos 3
  b(head + 10 + (i % 8)), // power-of-two mod
  b(head + 10 + i), // no mod
  b(b(i + 1) + b(i + 1) + b(i + 2) + b(i + 3) + 10 + (i % 10)), // impure first
  b(head + (i % 10) + 1), // impure last
  b(reported + b(i + 4)), // six arguments
  b(reported + b(i + 4) + b(i + 5)), // seven arguments
  b(reported), // inlined callee
  b(reported), // assignment first
  b(reported), // signed bytes
  b(2 * b(reported)), // call nested in a sum, nonzero destination
  b(head + b(i + 4)), // inlined sum, accumulator forwarding, no mod
  b(b(i) ^ b(i + 1) ^ (10 + (i % 10))), // inlined bxor chain
];
for (let n = 0; n < expected.length; n++) {
  const got = mem[51200 + n];
  if (got !== expected[n]) {
    throw new Error(
      `result ${n}: got ${got}, expected ${expected[n]}`,
    );
  }
}
console.log(`zp_call_staging_probe: ${expected.length}/${expected.length} ok`);
