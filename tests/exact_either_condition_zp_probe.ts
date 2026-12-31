// Exact either with an exact condition and discordant
// branches: either [3 < 5] [7] [9] is the exact 7,
// either [9 < 1] [7] [9] the exact 9, through a scalar
// declaration, a field initialiser and a nested
// either. An unknown condition over discordant
// branches proves nothing and keeps the runtime
// multiply. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/exact_either_condition_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-exacteither-" });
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
const body = (setup: string) => `include "lib/c64.cazz"
${setup}
'x [peek 49152] !< + 1
'y x * k
prin y prin " DONE"
`;
const trueCond = await program("true-cond",
    body(`'k either [3 < 5] [7] [9]`), "7 DONE");
check("exact true condition selects then branch",
    trueCond.includes("R0 * 7 by Horner"), "runtime multiply loop emitted");
const falseCond = await program("false-cond",
    body(`'k either [9 < 1] [7] [9]`), "9 DONE");
check("exact false condition selects else branch",
    falseCond.includes("R0 * 9 by Horner"), "runtime multiply loop emitted");
// Exact bool scalar as the condition, nested either.
const nested = await program("nested",
    body(`'b [3 < 5]\n'k either b [either [9 < 1] [7] [11]] [9]`), "11 DONE");
check("nested exact either selects through both",
    nested.includes("R0 * 11 by Horner"), "runtime multiply loop emitted");
// Field initialised from a discordant exact either.
const field = await program("field", `include "lib/c64.cazz"
struct Cfg [
  'k Number
]
'e new Cfg [
  'k either [3 < 5] [7] [9]
]
'k e -> k
'x [peek 49152] !< + 1
'y x * k
prin y prin " DONE"
`, "7 DONE");
check("field exact either feeds exact multiplier",
    field.includes("R0 * 7 by Horner"), "runtime multiply loop emitted");
// Exact condition read from a field: the condition
// is not a literal comparison the earlier folds see,
// only the exact-bits analysis knows e -> b is true.
const fieldCond = await program("field-cond", `include "lib/c64.cazz"
struct Cfg [
  'b Bool
]
'e new Cfg [
  'b [3 < 5]
]
'x [peek 49152] !< + 1
'y x * [either e -> b [7] [9]]
prin y prin " DONE"
`, "7 DONE");
check("exact field condition selects then branch",
    fieldCond.includes("R0 * 7 by Horner"), "runtime multiply loop emitted");
// Unknown condition, discordant branches: not exact.
const unknown = await program("unknown",
    body(`'k either [peek 49152] !n < 5 [7] [9]`), "7 DONE");
check("unknown condition keeps runtime multiply",
    !unknown.includes("by Horner"), "multiply loop was pruned");
console.log(failures === 0 ? "EXACT EITHER CONDITION ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
