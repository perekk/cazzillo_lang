// Compound and/or guards in the step scan and the
// read stamp: a dec under if [x > 10] and [y < 3]
// proves the whole-program lo, a dec in the either
// else of [x < 10] or [y > 3] proves it through the
// inverse of both sides, and a guarded inc under a
// while and proves the hi. The dual shapes prove
// nothing: dec under an or-true branch and dec in
// the either else of an and keep the tail compare
// live. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/compound_guard_step_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-compoundguard-" });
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
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const tail = `'acc 0
if x < 5 [ acc: acc + 100 ]
if x > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`;
const setup = `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'y [peek 49153] !n
'n 0
`;
// Dec under and-true: both sides hold in the branch.
const andDec = await program("and-dec", `${setup}while n < 30 [
  if [x > 10] and [y < 3] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("and-guarded dec whole-program lo prunes",
    !andDec.includes("against #5"), "x < 5 compare stayed live");
// Dec in either else of or: both inverses hold.
const orElse = await program("or-else", `${setup}while n < 30 [
  either [x < 10] or [y > 3] [ n: n ] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("or-else inverse guard dec lo prunes",
    !orElse.includes("against #5"), "x < 5 compare stayed live");
// Guarded inc under while and: hi proven, tail
// decided (x settles at 100 from 20, acc 1).
const andInc = await program("and-inc", `include "lib/c64.cazz"
'x 20
'n 0
while [x < 100] and [n < 90] [
  inc x
  inc n ]
'acc 0
if x > 200 [ acc: acc + 100 ]
if x > 50 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "1 DONE");
check("and-guarded inc whole-program hi prunes",
    !andInc.includes("against #200"), "x > 200 compare stayed live");
// Dec under or-true proves nothing about x.
const orDec = await program("or-dec", `${setup}while n < 3 [
  if [x > 10] or [y < 3] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("or-guarded dec keeps tail compare live",
    orDec.includes("against #5"),
    "x < 5 compare was pruned after or-guarded dec");
// Dec in either else of and proves nothing either.
const andElse = await program("and-else", `${setup}while n < 3 [
  either [x < 10] and [y > 3] [ n: n ] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("and-else dec keeps tail compare live",
    andElse.includes("against #5"),
    "x < 5 compare was pruned after and-else dec");
console.log(failures === 0 ? "COMPOUND GUARD STEP ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
