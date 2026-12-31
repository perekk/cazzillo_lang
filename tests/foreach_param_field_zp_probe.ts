// Foreach over an array field of a struct
// parameter, and over a local alias of it: the
// binder joins the field's whole-program writes
// either way and prunes like a binder over the
// field at top level. A mutating pass through
// the local alias proves nothing. Simulator and
// C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/foreach_param_field_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachparamfield-" });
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
const head = `include "lib/c64.cazz"
struct Box ['arr array 2Long]
'vals array [1000000000 !2l 2000000000 !2l]
'e new Box ['arr vals]
'acc 0
`;
const binder = `foreach ITER '_' 'v' [
    if v < 10000000000 !2l [ acc: acc + 1 ]
    if v > 1500000000 !2l [ acc: acc + 10 ] ]`;
const param = await program("foreach-param-field", `${head}'run :['p Box
  ${binder.replace("ITER", "[p -> arr]")}
  acc]
prin [run e] prin " DONE"
`, "12 DONE");
check("param field binder prunes one wide compare",
    wide(param) === 1, `wide compares: ${wide(param)}`);
const localAlias = await program("foreach-param-field-alias", `${head}'run :['p Box
  'arr p -> arr
  ${binder.replace("ITER", "arr")}
  acc]
prin [run e] prin " DONE"
`, "12 DONE");
check("local alias of param field prunes",
    wide(localAlias) === 1, `wide compares: ${wide(localAlias)}`);
const mutating = await program("foreach-param-field-alias-mutating",
    `${head}'bump :['x array 2Long change x 0 20000000000 !2l]
'run :['p Box
  'arr p -> arr
  bump arr
  ${binder.replace("ITER", "arr")}
  acc]
prin [run e] prin " DONE"
`, "21 DONE");
check("mutating pass through local alias proves nothing",
    wide(mutating) === 2, `wide compares: ${wide(mutating)}`);
console.log(failures === 0 ? "FOREACH PARAM FIELD ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
