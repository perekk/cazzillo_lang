// A struct field initialised from an exact scalar
// stays exact through an either with agreeing
// branches and through folded arithmetic, a scalar
// declared with an agreeing either is exact, and
// exact scalars and fields feed each other to a
// fixpoint (field from another struct's exact field,
// scalar declared from an exact field). Disagreeing
// either branches keep the general form, and signed
// division folds with the language semantics.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/exact_field_init_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-exactinit-" });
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
const body = (setup: string, init: string) => `include "lib/c64.cazz"
struct Cfg [
  'k Number
]
${setup}
'e new Cfg [
  'k ${init}
]
'x [peek 49152] !<
'y x * e -> k
prin y prin " DONE"
`;
const flag = `'flag [peek 49152] = 0 !<`;
// Either of the same exact scalar.
const eitherScalar = await program("either-scalar",
    body(`'kk 7\n${flag}`, "either flag [kk] [kk]"), "0 DONE");
check("either exact scalar init stays exact",
    !eitherScalar.asm.includes("zp_mul_sshift"), "runtime multiply loop emitted");
// Either of agreeing literals.
const eitherLit = await program("either-lit",
    body(flag, "either flag [7] [7]"), "0 DONE");
check("either agreeing literal init stays exact",
    !eitherLit.asm.includes("zp_mul_sshift"), "runtime multiply loop emitted");
// Scalar declared with an agreeing either.
const scalarEither = await program("scalar-either",
    body(`${flag}\n'kk either flag [7] [7]`, "kk"), "0 DONE");
check("scalar either declaration is exact",
    !scalarEither.asm.includes("zp_mul_sshift"), "runtime multiply loop emitted");
// Field initialised from another struct's exact field.
const otherField = await program("other-field", `include "lib/c64.cazz"
struct Cfg [
  'k Number
]
struct Other [
  'm Number
]
'f new Other [
  'm 7
]
'e new Cfg [
  'k f -> m
]
'x [peek 49152] !<
'y x * e -> k
prin y prin " DONE"
`, "0 DONE");
check("field from exact field stays exact",
    !otherField.asm.includes("zp_mul_sshift"), "runtime multiply loop emitted");
// Scalar declared from an exact field.
const scalarFromField = await program("scalar-from-field", `include "lib/c64.cazz"
struct Cfg [
  'k Number
]
'e new Cfg [
  'k 7
]
'kk e -> k
'x [peek 49152] !<
'y x * kk
prin y prin " DONE"
`, "0 DONE");
check("scalar from exact field is exact",
    !scalarFromField.asm.includes("zp_mul_sshift"), "runtime multiply loop emitted");
// Disagreeing either branches keep the general form.
const disagree = await program("disagree",
    body(flag, "either flag [7] [9]"), "0 DONE");
check("disagreeing either init keeps general multiply",
    disagree.asm.includes("zp_mul_sshift"), "constant form wrongly used");
check("exact prg smaller than disagreeing",
    eitherScalar.prg < disagree.prg,
    `${eitherScalar.prg} vs ${disagree.prg}`);
// Signed division and mod fold with truncating
// semantics: -7 / 2 = -3, -7 % 2 = -1.
const signed = await program("signed", `include "lib/c64.cazz"
struct Cfg [
  'k SNumber
  'r SNumber
]
'kk -7 !sn
'e new Cfg [
  'k kk / 2 !sn
  'r kk % 2 !sn
]
prin e -> k prin " " prin e -> r prin " DONE"
`, "-3 -1 DONE");
check("signed exact init compiles", signed.prg > 0, "no prg");
console.log(failures === 0 ? "EXACT FIELD INIT ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
