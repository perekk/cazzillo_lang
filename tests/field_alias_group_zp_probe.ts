// Alias group over array struct fields: a field
// built from another field, an alias of a field
// and a set_arrow from a field are one group with
// the source array, so a foreach binder over any
// name joins every member's element writes and
// prunes like a binder over the source. A change
// through the alias joins (and widens past the
// bound), a stored-away field and a mutating pass
// through the alias prove nothing. Simulator and
// C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/field_alias_group_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldaliasgroup-" });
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
struct Box ['arr array 2Long]
struct Crate ['items array 2Long]
${setup}
'acc 0
foreach ${iterable} '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const src = `'vals array [1000000000 !2l 2000000000 !2l]\n'e new Box ['arr vals]`;
const fieldFromField = await program("field-from-field",
    body(`${src}\n'f new Box ['arr e -> arr]`, "[f -> arr]"), "12 DONE");
check("field from field prunes one wide compare",
    wide(fieldFromField) === 1, `wide compares: ${wide(fieldFromField)}`);
const otherName = await program("field-from-field-other-name",
    body(`${src}\n'f new Crate ['items e -> arr]`, "[f -> items]"), "12 DONE");
check("field from field other name prunes",
    wide(otherName) === 1, `wide compares: ${wide(otherName)}`);
const alias = await program("alias-of-field",
    body(`${src}\n'a e -> arr`, "a"), "12 DONE");
check("alias of field prunes like the field",
    wide(alias) === 1, `wide compares: ${wide(alias)}`);
const setArrow = await program("set-arrow-from-field",
    body(`${src}\n'f new Box ['arr [array [1200000000 !2l]]]\nf -> arr: e -> arr`,
        "[f -> arr]"), "12 DONE");
check("set_arrow from field prunes",
    wide(setArrow) === 1, `wide compares: ${wide(setArrow)}`);
// Change through the alias joins: still in range.
const change = await program("change-through-alias",
    body(`${src}\n'a e -> arr\nchange a 0 1200000000 !2l`, "a"), "12 DONE");
check("change through alias joins",
    wide(change) === 1, `wide compares: ${wide(change)}`);
// Change through the alias past the bound widens
// the binder over the field too.
const changeBig = await program("change-through-alias-big",
    body(`${src}\n'a e -> arr\nchange a 0 20000000000 !2l`, "[e -> arr]"),
    "21 DONE");
check("big change through alias keeps test live",
    wide(changeBig) === 2, `wide compares: ${wide(changeBig)}`);
// Stored away proves nothing.
const stored = await program("field-stored-away",
    body(`${src}\n'holder array [e -> arr]\nchange [holder at 0] 0 20000000000 !2l`,
        "[e -> arr]"), "21 DONE");
check("stored away field proves nothing",
    wide(stored) === 2, `wide compares: ${wide(stored)}`);
// Mutating pass through the alias proves nothing.
const mutating = await program("mutating-pass-alias",
    body(`${src}\n'bump :['x array 2Long change x 0 20000000000 !2l]\n'a e -> arr\nbump a`,
        "a"), "21 DONE");
check("mutating pass through alias proves nothing",
    wide(mutating) === 2, `wide compares: ${wide(mutating)}`);
console.log(failures === 0 ? "FIELD ALIAS GROUP ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
