// Foreach Byte binder over a local alias of a byte
// array: the binder joins the alias group's
// element writes like the wider binders, instead
// of the global element-maximum map an alias
// poisons, so it proves what a binder over the
// source proves (compare prunes, index form
// matches). A change through the alias joins, a
// mutating pass and a sized source prove nothing.
// A Byte binder over an array field joins the
// field writes the same way. Simulator and C64 zp
// agree, zero fallback.
// Run: deno run --allow-all tests/foreach_byte_alias_binder_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachbytealias-" });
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
const lt = (asm: string) =>
    (asm.match(/branch on lt/g) ?? []).length;
const body = (setup: string, base: string) => `include "lib/c64.cazz"
${setup}
'acc 0
foreach ${base} '_' 'v' [
  if v < 100 [ acc: acc + 1 ]
  if v > 15 [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const direct = await program("byte-direct-binder", body(
    `'vals byte-array [10 20]`, "vals"), "12 DONE");
check("direct byte binder prunes lt",
    lt(direct) === 0, `lt compares: ${lt(direct)}`);
const alias = await program("byte-alias-binder", body(
    `'vals byte-array [10 20]\n'a vals`, "a"), "12 DONE");
check("alias byte binder prunes lt like direct",
    lt(alias) === 0, `lt compares: ${lt(alias)}`);
// Index form through the alias matches the direct
// byte-index form.
const index = await program("byte-alias-index", `include "lib/c64.cazz"
'vals byte-array [10 20]
'a vals
'tab array [100 200 300 400 500 600 700 800 900 1000 1100 1200]
'acc 0
foreach a '_' 'v' [ acc: acc + [tab at v] ]
prin acc prin " DONE"
`, "1100 DONE");
check("alias byte binder index form",
    index.includes("tab at byte index"), "no byte index form");
// Change through the alias joins: still in range.
const change = await program("byte-change-alias", body(
    `'vals byte-array [10 20]\n'a vals\nchange a 0 30`, "a"), "22 DONE");
check("change through alias joins",
    lt(change) === 0, `lt compares: ${lt(change)}`);
// Change through the alias past the bound widens.
const changeBig = await program("byte-change-alias-big", body(
    `'vals byte-array [10 20]\n'a vals\nchange a 0 200`, "a"), "21 DONE");
check("big change through alias keeps test live",
    lt(changeBig) >= 1, `lt compares: ${lt(changeBig)}`);
// Mutating pass proves nothing.
const mutating = await program("byte-mutating-pass", body(
    `'vals byte-array [10 20]\n'bump :['x array Byte change x 0 200 !<]\n'a vals\nbump a`, "a"), "21 DONE");
check("mutating pass proves nothing",
    lt(mutating) >= 1, `lt compares: ${lt(mutating)}`);
// Sized source: uninitialised elements prove nothing.
const sized = await program("byte-sized-source", body(
    `'big array 2 Byte\nchange big 0 10 !<\nchange big 1 20 !<\n'a big`, "a"),
    "12 DONE");
check("sized byte source proves nothing",
    lt(sized) >= 1, `lt compares: ${lt(sized)}`);
// Byte binder over an array field joins field writes.
const field = await program("byte-field-binder", `include "lib/c64.cazz"
struct Box ['arr array Byte]
'vals byte-array [10 20]
'e new Box ['arr vals]
'acc 0
foreach [e -> arr] '_' 'v' [
  if v < 100 [ acc: acc + 1 ]
  if v > 15 [ acc: acc + 10 ] ]
prin acc prin " DONE"
`, "12 DONE");
check("field byte binder prunes lt",
    lt(field) === 0, `lt compares: ${lt(field)}`);
console.log(failures === 0 ? "FOREACH BYTE ALIAS BINDER ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
