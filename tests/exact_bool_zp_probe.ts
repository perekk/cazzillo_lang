// Exact bool from comparisons and and/or/not of
// exact operands: a scalar or field initialised
// from one stays exact, and exact chains through a
// cast and arithmetic reach narrow consumers (the
// multiply by the exact 7 needs no runtime loop).
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/exact_bool_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-exactbool-" });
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
const body = (setup: string) => `include "lib/c64.cazz"
${setup}
'x [peek 49152] !< + 1
'y x * k
prin y prin " DONE"
`;
// Comparison exact through cast and arithmetic.
const compare = await program("compare",
    body(`'b [3 < 5]\n'k [b !n] * 7`), "7 DONE");
check("comparison exact bool feeds exact multiplier",
    compare.asm.includes("R0 * 7 by Horner"), "runtime multiply loop emitted");
// And/or/not of exact comparisons.
const logic = await program("logic",
    body(`'b [3 < 5] and [2 = 2]\n'c b or [9 < 1]\n'd [9 < 1] !\n'k [c !n] * 7 + [d !n] * 0`), "7 DONE");
check("and/or/not exact bool feeds exact multiplier",
    logic.asm.includes("R0 * 7 by Horner"), "runtime multiply loop emitted");
// Field bool initialised from a comparison, scalar
// declared from the field.
const field = await program("field", `include "lib/c64.cazz"
struct Cfg [
  'b Bool
]
'e new Cfg [
  'b [3 < 5]
]
'k [e -> b !n] * 7
'x [peek 49152] !< + 1
'y x * k
prin y prin " DONE"
`, "7 DONE");
check("field comparison bool exact feeds exact multiplier",
    field.asm.includes("R0 * 7 by Horner"), "runtime multiply loop emitted");
// Signed comparison folds at the signed reading.
const signed = await program("signed",
    body(`'b [-3 !sn < -1 !sn]\n'k [b !n] * 7`), "7 DONE");
check("signed comparison exact bool feeds exact multiplier",
    signed.asm.includes("R0 * 7 by Horner"), "runtime multiply loop emitted");
// A comparison over an unknown side is not exact:
// the multiply keeps its runtime loop.
const unknown = await program("unknown",
    body(`'b [peek 49152] !n < 5\n'k [b !n] * 7`), "7 DONE");
check("unknown comparison keeps runtime multiply",
    !unknown.asm.includes("R0 * 7 by Horner"), "multiply loop was pruned");
console.log(failures === 0 ? "EXACT BOOL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
