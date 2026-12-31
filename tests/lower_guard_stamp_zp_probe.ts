// Lower guard stamps: while/if x > bound proves reads
// above the bound, the mirror of the upper stamp, for
// scalars and struct fields, literal and variable
// bounds. An either else branch gets the inverse
// bound. Assignment inside the guard kills the stamp.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/lower_guard_stamp_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-lowerguard-" });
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
const compares = (asm: string) =>
    (asm.match(/16-bit subtraction compare/g) ?? []).length;
// Scalar lower guard: both inner tests are decided by
// x > 10, no compare survives but the loop guard's.
const scalar = await program("scalar", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'acc 0
while x > 10 [
  if x < 5 [ acc: acc + 100 ]
  if x > 5 [ acc: acc + 1 ]
  x: x - 5 ]
prin acc prin " DONE"
`, "2 DONE");
check("scalar lower guard prunes inner compares",
    compares(scalar) <= 1, `compares: ${compares(scalar)}`);
// Field lower guard.
const field = await program("field", `include "lib/c64.cazz"
struct Mob [
  'pos Number
]
'e new Mob [
  'pos [peek 49152] !n + 20
]
'acc 0
while e -> pos > 10 [
  if e -> pos < 5 [ acc: acc + 100 ]
  if e -> pos > 5 [ acc: acc + 1 ]
  e -> pos: e -> pos - 5 ]
prin acc prin " DONE"
`, "2 DONE");
check("field lower guard prunes inner compares",
    compares(field) <= 1, `compares: ${compares(field)}`);
// Either else inverse: x <= 10 in the else branch
// decides x > 20 dead, x < 100 live.
const inverse = await program("inverse", `include "lib/c64.cazz"
'x [peek 49152] !n
'acc either x > 10 [
  either x < 5 [100] [1]
] [
  either x > 20 [100] [either x < 100 [2] [100]]
]
prin acc prin " DONE"
`, "2 DONE");
check("either else inverse stamp prunes",
    compares(inverse) <= 1, `compares: ${compares(inverse)}`);
// Variable bound proven by its own interval.
const variable = await program("variable", `include "lib/c64.cazz"
'lim [peek 49152] !n + 10
'x [peek 49153] !n + 30
'acc 0
while x > lim [
  if x < 5 [ acc: acc + 100 ]
  if x > 5 [ acc: acc + 1 ]
  x: x - 5 ]
prin acc prin " DONE"
`, "4 DONE");
check("variable lower bound stamp prunes",
    compares(variable) <= 2, `compares: ${compares(variable)}`);
// Assignment inside the guard kills the stamp: after
// x: peek, x < 5 is a live test again.
const killed = await program("killed", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'acc 0
while x > 10 [
  x: [peek 49153] !n
  if x < 5 [ acc: acc + 1 ]
  x: 0 ]
prin acc prin " DONE"
`, "1 DONE");
check("assignment kills lower stamp",
    killed.includes("compare") && killed.includes("against #5"),
    "x < 5 compare was pruned after assignment");
console.log(failures === 0 ? "LOWER GUARD STAMP ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
