// Foreach binder over a local array alias: the
// binder joins the alias group's element writes,
// the same join an at read through the alias gets,
// so it proves what a binder over the source
// proves. Either/call alias assignments join too;
// a mutating pass, a stored-away alias changed
// through the holder and a sized source prove
// nothing. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/foreach_alias_binder_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachalias-" });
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
const body = (setup: string, base: string) => `include "lib/c64.cazz"
${setup}
'acc 0
foreach ${base} '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const alias = await program("alias-binder", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'a vals`, "a"),
    "12 DONE");
check("alias binder prunes one wide compare",
    wide(alias) === 1, `wide compares: ${wide(alias)}`);
const eitherAlias = await program("either-alias-binder", body(
    `'valsa array [1000000000 !2l 2000000000 !2l]\n'valsb array [1200000000 !2l]\n'flag true\n'a either flag [valsa] [valsb]`,
    "a"), "12 DONE");
check("either alias binder prunes one wide compare",
    wide(eitherAlias) === 1, `wide compares: ${wide(eitherAlias)}`);
const callAlias = await program("call-alias-binder", body(
    `'valsa array [1000000000 !2l 2000000000 !2l]\n'pick :['f Bool either f [valsa] [valsa]]\n'a pick true`,
    "a"), "12 DONE");
check("call alias binder prunes one wide compare",
    wide(callAlias) === 1, `wide compares: ${wide(callAlias)}`);
// Change through the alias joins: still in range.
const changeAlias = await program("change-alias-binder", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'a vals\nchange a 0 1200000000 !2l`,
    "a"), "12 DONE");
check("change through alias binder joins",
    wide(changeAlias) === 1, `wide compares: ${wide(changeAlias)}`);
// Mutating pass proves nothing.
const mutating = await program("mutating-pass", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'bump :['x array 2Long change x 0 20000000000 !2l]\n'a vals\nbump a`,
    "a"), "21 DONE");
check("mutating pass proves nothing",
    wide(mutating) === 2, `wide compares: ${wide(mutating)}`);
// Stored away and changed through the holder.
const stored = await program("stored-away", body(
    `'vals array [1000000000 !2l 2000000000 !2l]\n'holder array [vals]\n'a vals\nchange [holder at 0] 0 20000000000 !2l`,
    "a"), "21 DONE");
check("stored away proves nothing",
    wide(stored) === 2, `wide compares: ${wide(stored)}`);
// Sized source: uninitialised elements prove nothing.
const sized = await program("sized-source", body(
    `'big array 2 2Long\nchange big 0 1000000000 !2l\nchange big 1 2000000000 !2l\n'a big`,
    "a"), "12 DONE");
check("sized source proves nothing",
    wide(sized) === 2, `wide compares: ${wide(sized)}`);
console.log(failures === 0 ? "FOREACH ALIAS BINDER ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
