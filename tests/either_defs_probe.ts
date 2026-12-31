// Either-with-definitions probe: compile, one VICE warp
// run, result words at $C800 compared against an oracle.
// Also checks the zp either form fired, no PUSH16.
//
// Run: source ~/workspace/cazzillo-test-env/setup.sh
//      deno run --allow-all tests/either_defs_probe.ts

const root = new URL("..", import.meta.url).pathname;
const tmp = await Deno.makeTempDir({ prefix: "cazz-either-defs-" });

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
  "tests/either_defs_probe.cazz",
]);
const asm = await Deno.readTextFile(`${root}tests/either_defs_probe.asm`);
const eitherZp = asm.split("either statement, condition branches directly").length - 1;
// One either condition is exact from the x/y joins
// and folds; the other three keep the zp branch form.
if (eitherZp < 3) {
  throw new Error(`either zp form fired ${eitherZp} times, want >= 3`);
}
if (/^\s*JSR PUSH16/m.test(asm)) throw new Error("PUSH16 still in probe asm");
const sym = await Deno.readTextFile(`${root}tests/either_defs_probe.sym`);
const endPrg = sym.match(/^END_PRG\s+([0-9a-fA-F]+)/m);
if (!endPrg) throw new Error("END_PRG not in sym");
const viceDir = Deno.env.get("CAZZ_VICE_DIRECTORY");
if (!viceDir) throw new Error("CAZZ_VICE_DIRECTORY unset: source setup.sh");
const dump = `${tmp}/either-defs.bin`;
const vice = new Deno.Command("xvfb-run", {
  args: [
    "-a", "x64sc", "-console", "-nativemonitor", "-warp", "-pal",
    "-model", "c64", "-sounddev", "dummy", "-autostartprgmode", "1",
    "-autostart", `${root}tests/either_defs_probe.prg`,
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

const want = [90, 185, 60];
for (let n = 0; n < want.length; n++) {
  const a = 0xc800 + 2 * n;
  const got = mem[a] + mem[a + 1] * 256;
  if (got !== want[n]) throw new Error(`case ${n}: got ${got}, want ${want[n]}`);
}
console.log(`either_defs_probe: ${want.length}/${want.length} ok, either-zp x${eitherZp}`);
