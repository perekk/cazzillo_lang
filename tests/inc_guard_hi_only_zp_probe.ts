// A guarded inc or self-plus contributes only a hi
// to the whole-program interval join, the mirror of
// the guarded dec: the init lo survives the loop
// instead of being dragged back to the floor, and
// the bound still caps hi. Scalar, self-plus and
// field forms; an unguarded inc still widens.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/inc_guard_hi_only_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-incguard-" });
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
if x > 35 [ acc: acc + 100 ]
if x > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`;
// Guarded inc: x in [20, 30] after the loop, every
// tail test decided, only the loop guard compares.
const inc = await program("inc", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
while x < 30 [ inc x ]
${tail}`, "1 DONE");
check("guarded inc keeps init lo and bound hi",
    compares(inc.asm) <= 1, `compares: ${compares(inc.asm)}`);
// Self-plus under the guard.
const selfPlus = await program("self-plus", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
while x < 30 [ x: x + 5 ]
${tail}`, "1 DONE");
check("guarded self-plus keeps init lo",
    compares(selfPlus.asm) <= 1, `compares: ${compares(selfPlus.asm)}`);
// Field guarded inc.
const field = await program("field", `include "lib/c64.cazz"
struct Mob [
  'pos Number
]
'e new Mob [
  'pos [peek 49152] !n + 20
]
while e -> pos < 30 [ inc e -> pos ]
'acc 0
if e -> pos < 5 [ acc: acc + 100 ]
if e -> pos > 35 [ acc: acc + 100 ]
if e -> pos > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "1 DONE");
check("field guarded inc keeps init lo",
    compares(field.asm) <= 1, `compares: ${compares(field.asm)}`);
// Unguarded inc widens hi to the cap: the x > 35
// tail test stays live.
const unguarded = await program("unguarded", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'n 0
while n < 3 [
  inc x
  inc n ]
${tail}`, "1 DONE");
check("unguarded inc keeps tail compare live",
    unguarded.asm.includes("against #35"),
    "x > 35 compare was pruned after unguarded inc");
console.log(failures === 0 ? "INC GUARD HI ONLY ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
