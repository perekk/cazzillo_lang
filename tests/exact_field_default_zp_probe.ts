// A struct declaration's field example ('pos 0) is a
// type example, not a single-write scalar: it must not
// seed the field exact, or every read folds to the
// example value and mutations become invisible (the
// field_guard failures: a bump to 5000 still read as
// the exact 0, both wide tests pruned as true).
// Field exactness comes from the construction join,
// which checks mutations: an unmutated field built
// with one constant still folds, a mutated field and
// a field built from a variable keep their compare.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/exact_field_default_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-exactdefault-" });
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
const wide = (asm: string) =>
    (asm.match(/compare .* against #232/g) ?? []).length;
// Mutated through a callee: the wide test compares.
const mutated = await program("mutated", `include "lib/c64.cazz"
struct Ent ['pos 0]
'bump :['e Ent e -> pos: 5000]
'check :['e Ent
  bump e
  either e -> pos < 1000 [1] [2]]
'ent new Ent ['pos 90]
prin check ent prin " DONE"
`, "2 DONE");
check("mutated field keeps wide compare",
    wide(mutated) === 1, `wide compares: ${wide(mutated)}`);
// Built from a variable, never mutated: the example
// value must not fold the test either.
const variable = await program("variable", `include "lib/c64.cazz"
struct Ent ['pos 0]
'seed [peek 49152] !< * 20
'ent new Ent ['pos seed]
prin either ent -> pos < 1000 [1] [2] prin " DONE"
`, "1 DONE");
check("variable-built field keeps wide compare",
    wide(variable) === 1, `wide compares: ${wide(variable)}`);
// Unmutated, one agreeing construction: exact from
// the construction join still folds the test.
const exact = await program("exact", `include "lib/c64.cazz"
struct Ent ['pos 0]
'ent new Ent ['pos 90]
prin either ent -> pos < 1000 [1] [2] prin " DONE"
`, "1 DONE");
check("unmutated field still exact",
    wide(exact) === 0, `wide compares: ${wide(exact)}`);
console.log(failures === 0
    ? "EXACT FIELD DEFAULT ZP PROBE ALL OK"
    : `${failures} FAILURES`);
if (failures) Deno.exit(1);
