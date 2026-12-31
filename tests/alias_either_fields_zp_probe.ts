// Alias of an either of array fields: the length
// joins both fields' lengths and the foreach
// binder joins both fields' element writes, the
// same alias group either branch names. A sized
// field value keeps the length proof but proves
// no element. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/alias_either_fields_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-aliaseitherfields-" });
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
const either = await program("alias-either-fields", `include "lib/c64.cazz"
struct Box ['arr array 2Long]
'valsa array [1000000000 !2l 2000000000 !2l]
'valsb array [1200000000 !2l]
'e new Box ['arr valsa]
'f new Box ['arr valsb]
'a either true [e -> arr] [f -> arr]
'acc 0
if a # <= 2 [ acc: acc + 1 ]
if a # >= 1 [ acc: acc + 10 ]
foreach a '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 100 ]
  if v > 1500000000 !2l [ acc: acc + 1000 ] ]
prin acc prin " DONE"
`, "1211 DONE");
check("either fields length prunes and binder prunes one wide",
    wide(either) === 1, `wide compares: ${wide(either)}`);
// Sized field value: length known, elements not.
const sized = await program("alias-either-sized-field", `include "lib/c64.cazz"
struct Box ['arr array 2Long]
'valsa array [1000000000 !2l 2000000000 !2l]
'big array 2 2Long
change big 0 1000000000 !2l
change big 1 2000000000 !2l
'e new Box ['arr valsa]
'f new Box ['arr big]
'a either true [e -> arr] [f -> arr]
'acc 0
if a # <= 2 [ acc: acc + 1 ]
foreach a '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 100 ]
  if v > 1500000000 !2l [ acc: acc + 1000 ] ]
prin acc prin " DONE"
`, "1201 DONE");
check("sized either field proves no element",
    wide(sized) === 2, `wide compares: ${wide(sized)}`);
console.log(failures === 0 ? "ALIAS EITHER FIELDS ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
