// A guarded dec or self-minus under a lower guard
// (while x > bound) proves the whole-program interval
// lo: the write lands at or above the bound and never
// wraps, so the init join no longer drags lo to the
// floor and hi stays with the other writes. Scalar,
// field, self-minus, variable bound and byte forms;
// an unguarded dec still widens to the full range.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/dec_lower_guard_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-declower-" });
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
    const prg = Deno.statSync(sourcePath.replace(/\.cazz$/, ".prg")).size;
    return { asm, prg };
}
const compares = (asm: string) =>
    (asm.match(/16-bit subtraction compare/g) ?? []).length;
const tail = `'acc 0
if x < 5 [ acc: acc + 100 ]
if x > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`;
// Scalar guarded dec: after the loop x is 10, both
// tail tests decided, only the loop guard compares.
const scalar = await program("scalar", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
while x > 10 [ dec x ]
${tail}`, "1 DONE");
check("guarded dec whole-program lo prunes",
    compares(scalar.asm) <= 1, `compares: ${compares(scalar.asm)}`);
// Non-strict guard: lo is bound - 1, still above 5.
const nonStrict = await program("non-strict", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
while x >= 10 [ dec x ]
${tail}`, "1 DONE");
check("non-strict guarded dec lo prunes",
    compares(nonStrict.asm) <= 1, `compares: ${compares(nonStrict.asm)}`);
// Self-minus step under the lower guard.
const selfMinus = await program("self-minus", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
while x > 10 [ x: x - 5 ]
${tail}`, "1 DONE");
check("guarded self-minus lo prunes",
    compares(selfMinus.asm) <= 1, `compares: ${compares(selfMinus.asm)}`);
// Variable bound proven by its own interval.
const variable = await program("variable", `include "lib/c64.cazz"
'lim [peek 49152] !n + 10
'x [peek 49153] !n + 30
while x > lim [ dec x ]
${tail}`, "1 DONE");
check("variable bound guarded dec lo prunes",
    compares(variable.asm) <= 1, `compares: ${compares(variable.asm)}`);
// Field guarded dec.
const field = await program("field", `include "lib/c64.cazz"
struct Mob [
  'pos Number
]
'e new Mob [
  'pos [peek 49152] !n + 20
]
while e -> pos > 10 [ dec e -> pos ]
'acc 0
if e -> pos < 5 [ acc: acc + 100 ]
if e -> pos > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "1 DONE");
check("field guarded dec lo prunes",
    compares(field.asm) <= 1, `compares: ${compares(field.asm)}`);
// Byte guarded dec keeps the byte maximum too.
const byte = await program("byte", `include "lib/c64.cazz"
'x 100 !<
while x > 10 [ dec x ]
'acc 0
if x < 5 [ acc: acc + 100 ]
if x < 200 [ acc: acc + 10 ]
if x > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "11 DONE");
check("byte guarded dec prunes tail compares",
    compares(byte.asm) <= 1, `compares: ${compares(byte.asm)}`);
// Unguarded dec widens: the tail test stays live.
const unguarded = await program("unguarded", `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'n 0
while n < 3 [
  dec x
  inc n ]
${tail}`, "1 DONE");
check("unguarded dec keeps tail compare live",
    unguarded.asm.includes("against #5"),
    "x < 5 compare was pruned after unguarded dec");
console.log(failures === 0 ? "DEC LOWER GUARD ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
