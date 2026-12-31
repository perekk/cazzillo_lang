// Scalar complex argument in recursion: a recursive
// call passing either n = 1 [3000000000] [x] for its
// own 2Long parameter x proves x joins only the
// initial argument and the either branch, the scalar
// mirror of the array frame substitution. The
// parameter interval is the least fixpoint of its
// call-site arguments, so an identity branch adds
// nothing new instead of widening to the full range.
// A genuinely growing argument (x + 1) still widens:
// the fixpoint must not stop at a finite bound nobody
// proved. Simulator and C64 zp agree.
// Run: deno run --allow-all tests/scalar_complex_arg_recursion_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-scalararg-" });
async function runCli(args: string[]) {
    const p = new Deno.Command("deno", { args: ["run", "--allow-all", "cazz.ts", ...args], cwd: root, stdout: "piped", stderr: "piped" });
    const out = await p.output();
    return { success: out.success, stdout: new TextDecoder().decode(out.stdout), stderr: new TextDecoder().decode(out.stderr) };
}
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -- ${detail}`}`);
    if (!ok) failures++;
}
async function program(name: string, source: string, expected: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, source);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes(expected), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const wide = (asm: string) =>
    (asm.match(/64-bit three-way compare/g) ?? []).length;
const body = (setup: string, call: string) => `include "lib/c64.cazz"
'acc 0
${setup}
${call}
prin acc prin " DONE"
`;
// Either identity branch over the own parameter.
const eitherArg = await program("either-arg", body(
    `'f :['x 2Long 'n Number
  if x < 10000000000 !2l [ acc: acc + 1 ]
  if x > 1500000000 !2l [ acc: acc + 10 ]
  if n > 0 [ f [either n = 1 [3000000000 !2l] [x]] n - 1 ] ]`,
    "f 1000000000 !2l 2"), "13 DONE");
check("scalar either argument joins initial and branch only",
    wide(eitherArg) === 1, `wide compares: ${wide(eitherArg)}`);
// Complex argument built from the other parameter:
// x receives y through an either, y receives x.
const swap = await program("swap", body(
    `'f :['x 2Long 'y 2Long 'n Number
  if x < 10000000000 !2l [ acc: acc + 1 ]
  if x > 1500000000 !2l [ acc: acc + 10 ]
  if n > 0 [ f [either n = 1 [y] [3000000000 !2l]] x n - 1 ] ]`,
    "f 1000000000 !2l 2000000000 !2l 2"), "13 DONE");
check("scalar argument from other parameter prunes",
    wide(swap) === 1, `wide compares: ${wide(swap)}`);
// Growing argument widens to the full range: no
// finite bound is proven, both compares stay.
const growing = await program("growing", body(
    `'f :['x 2Long 'n Number
  if x < 10000000000 !2l [ acc: acc + 1 ]
  if x > 1500000000 !2l [ acc: acc + 10 ]
  if n > 0 [ f [x + 1 !2l] n - 1 ] ]`,
    "f 1000000000 !2l 2"), "3 DONE");
check("growing scalar argument proves nothing",
    wide(growing) === 2, `wide compares: ${wide(growing)}`);
console.log(failures === 0 ? "SCALAR COMPLEX ARG RECURSION ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
