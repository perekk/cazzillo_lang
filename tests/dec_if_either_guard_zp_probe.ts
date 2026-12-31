// A guarded dec or self-minus under an if lower
// guard, or in the either else branch under the
// inverse guard, proves the whole-program interval
// lo like the while form: the write lands at or
// above the bound and never wraps, however often
// the branch runs. An unguarded dec still widens.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/dec_if_either_guard_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-decifeither-" });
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
    const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
    return { asm };
}
const compares = (asm: string) =>
    (asm.match(/16-bit subtraction compare/g) ?? []).length;
const tail = `'acc 0
if x < 5 [ acc: acc + 100 ]
if x > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`;
// Dec under if x > 10, repeated by an outer loop:
// x settles at 10, both tail tests decided.
const ifDec = await program("if-dec", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'n 0
while n < 30 [
  if x > 10 [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("if-guarded dec whole-program lo prunes",
    compares(ifDec.asm) <= 2, `compares: ${compares(ifDec.asm)}`);
// Self-minus under if.
const ifMinus = await program("if-minus", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'n 0
while n < 30 [
  if x > 10 [ x: x - 5 ]
  inc n ]
${tail}`, "1 DONE");
check("if-guarded self-minus lo prunes",
    compares(ifMinus.asm) <= 2, `compares: ${compares(ifMinus.asm)}`);
// Dec in the either else branch: x < 10 false proves
// x >= 10 before the dec.
const eitherElse = await program("either-else", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'n 0
while n < 30 [
  either x < 10 [ n: n ] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("either-else inverse guard dec lo prunes",
    compares(eitherElse.asm) <= 2, `compares: ${compares(eitherElse.asm)}`);
// Field dec under if.
const field = await program("field", `include "lib/c64.cazz"
struct Mob [
  'pos Number
]
'e new Mob [
  'pos [peek 49152] !n + 20
]
'n 0
while n < 30 [
  if e -> pos > 10 [ dec e -> pos ]
  inc n ]
'acc 0
if e -> pos < 5 [ acc: acc + 100 ]
if e -> pos > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "1 DONE");
check("field if-guarded dec lo prunes",
    compares(field.asm) <= 2, `compares: ${compares(field.asm)}`);
// Unguarded dec in an if on another variable widens.
const unguarded = await program("unguarded", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'n 0
while n < 3 [
  if n > 0 [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("unguarded dec keeps tail compare live",
    unguarded.asm.includes("against #5"),
    "x < 5 compare was pruned after unguarded dec");
console.log(failures === 0 ? "DEC IF EITHER GUARD ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
