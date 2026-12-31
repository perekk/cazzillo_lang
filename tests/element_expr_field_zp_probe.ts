// Inner array selected through a struct field or
// an alias of one: elementExprsOf and elementExprAt
// join the field construction values and element
// writes through the field, and an escaped field
// or alias joins through the alias group, so a
// binder over [[e -> rows] at 0] prunes like a
// binder over [outer at 0]. A change storing a
// wide inner array through the field widens, a
// stored-away field proves nothing. Simulator and
// C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/element_expr_field_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-elementfield-" });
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
    (asm.match(/64-bit three-way compare/g) ?? []).length;
const body = (setup: string, iterable: string) => `include "lib/c64.cazz"
struct Box ['rows array array 2Long]
${setup}
'acc 0
foreach ${iterable} '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const src = `'inner array [1000000000 !2l 2000000000 !2l]
'outer array [inner]
'e new Box ['rows outer]`;
const field = await program("inner-through-field",
    body(src, "[[e -> rows] at 0]"), "12 DONE");
check("inner array through field prunes",
    wide(field) === 1, `wide compares: ${wide(field)}`);
const alias = await program("inner-through-alias",
    body(`${src}\n'a e -> rows`, "[a at 0]"), "12 DONE");
check("inner array through alias of field prunes",
    wide(alias) === 1, `wide compares: ${wide(alias)}`);
const literal = await program("inner-literal-field",
    body(`'e new Box ['rows [array [[array [1000000000 !2l 2000000000 !2l]]]]]`,
        "[[e -> rows] at 0]"), "12 DONE");
check("inner array through literal field prunes",
    wide(literal) === 1, `wide compares: ${wide(literal)}`);
const changed = await program("change-inner-through-field",
    body(`${src}\n'wide-inner array [20000000000 !2l 21000000000 !2l]\nchange [e -> rows] 0 wide-inner`,
        "[[e -> rows] at 0]"), "20 DONE");
check("wide inner stored through field widens",
    wide(changed) === 2, `wide compares: ${wide(changed)}`);
const stored = await program("field-stored-away-inner",
    body(`${src}\n'holder array [e -> rows]\n'wide-inner array [20000000000 !2l 21000000000 !2l]\nchange [holder at 0] 0 wide-inner`,
        "[[e -> rows] at 0]"), "20 DONE");
check("stored away field proves nothing",
    wide(stored) === 2, `wide compares: ${wide(stored)}`);
console.log(failures === 0 ? "ELEMENT EXPR FIELD ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
