// Foreach binder over an array struct field: the
// binder joins every construction and set_arrow
// value's element writes, so it proves what a
// binder over the source array proves. An escaped
// field (alias changed through the alias, mutating
// pass, stored away), an uninitialised
// construction and a sized value prove nothing.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/foreach_field_binder_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachfield-" });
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
const body = (setup: string) => `include "lib/c64.cazz"
struct Box ['arr array 2Long]
${setup}
'acc 0
foreach [e -> arr] '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const field = await program("field-binder", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'e new Box ['arr vals]`),
    "12 DONE");
check("field binder prunes one wide compare",
    wide(field) === 1, `wide compares: ${wide(field)}`);
// A second construction joins too, still in range.
const two = await program("field-two-constructions", body(
    `'valsa array [1000000000 !2l 2000000000 !2l]\n'valsb array [1200000000 !2l]\n'e new Box ['arr valsa]\n'f new Box ['arr valsb]`),
    "12 DONE");
check("field binder joins constructions",
    wide(two) === 1, `wide compares: ${wide(two)}`);
// set_arrow joins: the new value is in range too.
const setArrow = await program("field-set-arrow", body(
    `'valsa array [1000000000 !2l 2000000000 !2l]\n'valsb array [1200000000 !2l 2000000000 !2l]\n'e new Box ['arr valsa]\ne -> arr: valsb`),
    "12 DONE");
check("field binder joins set_arrow",
    wide(setArrow) === 1, `wide compares: ${wide(setArrow)}`);
// Either construction value joins both branches.
const either = await program("field-either", body(
    `'valsa array [1000000000 !2l 2000000000 !2l]\n'valsb array [1200000000 !2l]\n'e new Box ['arr [either true [valsa] [valsb]]]`),
    "12 DONE");
check("field binder joins either value",
    wide(either) === 1, `wide compares: ${wide(either)}`);
// Alias escape changed through the alias proves nothing.
const alias = await program("field-alias-escape", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'e new Box ['arr vals]\n'a e -> arr\nchange a 0 20000000000 !2l`),
    "21 DONE");
check("alias escape proves nothing",
    wide(alias) === 2, `wide compares: ${wide(alias)}`);
// Mutating pass proves nothing.
const mutating = await program("field-mutating-pass", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'bump :['x array 2Long change x 0 20000000000 !2l]\n'e new Box ['arr vals]\nbump [e -> arr]`),
    "21 DONE");
check("mutating pass proves nothing",
    wide(mutating) === 2, `wide compares: ${wide(mutating)}`);
// Read-only pass keeps the proof.
const readOnly = await program("field-readonly-pass", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'peek1 :['x array 2Long x at 0]\n'e new Box ['arr vals]\nprin [peek1 [e -> arr]] prin " "`,
    ).replace('prin acc', 'prin acc'), "1000000000 12 DONE");
check("read-only pass keeps proof",
    wide(readOnly) === 1, `wide compares: ${wide(readOnly)}`);
// Stored away and changed through the holder.
const stored = await program("field-stored-away", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'e new Box ['arr vals]\n'holder array [e -> arr]\nchange [holder at 0] 0 20000000000 !2l`),
    "21 DONE");
check("stored away proves nothing",
    wide(stored) === 2, `wide compares: ${wide(stored)}`);
// Uninitialised construction poisons the field.
const uninit = await program("field-uninitialised", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'e new Box ['arr vals]\n'g new Box []\nprin g -> arr # prin " "`),
    "0 12 DONE");
check("uninitialised field proves nothing",
    wide(uninit) === 2, `wide compares: ${wide(uninit)}`);
// Sized value: uninitialised elements prove nothing.
const sized = await program("field-sized", body(
    `'big array 2 2Long\nchange big 0 1000000000 !2l\nchange big 1 2000000000 !2l\n'e new Box ['arr big]`),
    "12 DONE");
check("sized field value proves nothing",
    wide(sized) === 2, `wide compares: ${wide(sized)}`);
console.log(failures === 0 ? "FOREACH FIELD BINDER ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
