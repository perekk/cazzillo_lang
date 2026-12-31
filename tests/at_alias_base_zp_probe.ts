// At read through a local array alias: the alias
// group (source, alias, every other plain alias)
// joins all element writes tracked under any of its
// names, so a at 0 proves what vals at 0 proves.
// Change through any alias joins too. Passing an
// alias to a mutating callee, storing it away and
// changing through the holder, or a sized source
// proves nothing. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/at_alias_base_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-atalias-" });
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
const read = (setup: string, base: string) => `include "lib/c64.cazz"
'vals array [1000000000 !2l 2000000000 !2l]
'acc 0
${setup}
if [${base} at 0] < 10000000000 !2l [ acc: acc + 1 ]
if [${base} at 0] > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`;
const alias = await program("alias-local",
    read("'a vals", "a"), "1 DONE");
check("alias base prunes one wide compare",
    wide(alias) === 1, `wide compares: ${wide(alias)}`);
// The source read also joins through the group.
const source = await program("source-read",
    read("'a vals", "vals"), "1 DONE");
check("source base with alias prunes one wide compare",
    wide(source) === 1, `wide compares: ${wide(source)}`);
// Change through the alias joins: the written value
// is in range, the proof survives.
const changeAlias = await program("change-alias",
    read("'a vals\nchange a 0 1200000000 !2l", "a"), "1 DONE");
check("change through alias joins",
    wide(changeAlias) === 1, `wide compares: ${wide(changeAlias)}`);
// Change through a second alias with a wide value
// widens the join: both tests stay.
const changeSecond = await program("change-second-alias",
    read("'a vals\n'b vals\nchange b 0 20000000000 !2l", "a"),
    "10 DONE");
check("wide change through second alias proves nothing",
    wide(changeSecond) === 2, `wide compares: ${wide(changeSecond)}`);
// Either and call assignment expressions join.
const eitherAlias = await program("either-alias", `include "lib/c64.cazz"
'valsa array [1000000000 !2l 2000000000 !2l]
'valsb array [1200000000 !2l]
'flag true
'acc 0
'a either flag [valsa] [valsb]
if [a at 0] < 10000000000 !2l [ acc: acc + 1 ]
if [a at 0] > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "1 DONE");
check("either alias base prunes one wide compare",
    wide(eitherAlias) === 1, `wide compares: ${wide(eitherAlias)}`);
const callAlias = await program("call-alias", `include "lib/c64.cazz"
'valsa array [1000000000 !2l 2000000000 !2l]
'pick :['f Bool either f [valsa] [valsa]]
'acc 0
'a pick true
if [a at 0] < 10000000000 !2l [ acc: acc + 1 ]
if [a at 0] > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "1 DONE");
check("call alias base prunes one wide compare",
    wide(callAlias) === 1, `wide compares: ${wide(callAlias)}`);
// Passing the alias to a mutating callee proves
// nothing.
const mutating = await program("mutating-pass", `include "lib/c64.cazz"
'vals array [1000000000 !2l 2000000000 !2l]
'acc 0
'bump :['x array 2Long change x 0 20000000000 !2l]
'a vals
bump a
if [a at 0] < 10000000000 !2l [ acc: acc + 1 ]
if [a at 0] > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "10 DONE");
check("mutating pass proves nothing",
    wide(mutating) === 2, `wide compares: ${wide(mutating)}`);
// Stored into another array and changed through the
// holder: the write is not tracked under the group.
const stored = await program("stored-away", `include "lib/c64.cazz"
'vals array [1000000000 !2l 2000000000 !2l]
'holder array [vals]
'acc 0
'a vals
change [holder at 0] 0 20000000000 !2l
if [a at 0] < 10000000000 !2l [ acc: acc + 1 ]
if [a at 0] > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "10 DONE");
check("stored away proves nothing",
    wide(stored) === 2, `wide compares: ${wide(stored)}`);
// Sized source: uninitialised elements prove nothing.
const sized = await program("sized-source", `include "lib/c64.cazz"
'big array 2 2Long
change big 0 1000000000 !2l
'acc 0
'a big
if [a at 0] < 10000000000 !2l [ acc: acc + 1 ]
if [a at 0] > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "1 DONE");
check("sized source proves nothing",
    wide(sized) === 2, `wide compares: ${wide(sized)}`);
console.log(failures === 0 ? "AT ALIAS BASE ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
