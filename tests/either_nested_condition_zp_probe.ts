// Either nested in and/or inside an either
// condition: zpProvablyBool already recurses through
// either/and/or, so a stamp-proven inner either
// (if v < 10 proves either v < 20) and an exact-field
// inner either select the outer branch, and a dec
// under an or whose side is such an either keeps its
// guarded bound. This probe pins those forms; the
// unproven inner either keeps both tests live. The
// one remaining lt compare in the stamp forms is
// the enclosing if itself. Simulator and C64 zp
// agree, zero fallback.
// Run: deno run --allow-all tests/either_nested_condition_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-eithernested-" });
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
const stampAnd = await program("nested-stamp-and", `include "lib/c64.cazz"
'v [peek 49152] !n
'x 50
'acc 0
if v < 10 [
  'y either [either v < 20 [true] [false]] and [x > 10] [7] [9]
  if y < 8 [ acc: acc + 1 ]
  if y > 6 [ acc: acc + 10 ] ]
prin acc prin " DONE"
`, "11 DONE");
check("stamp inner either in and selects outer branch",
    lt(stampAnd) === 1, `lt compares: ${lt(stampAnd)}`);
const stampOr = await program("nested-stamp-or", `include "lib/c64.cazz"
'v [peek 49152] !n
'acc 0
if v < 10 [
  'y either [either v < 20 [false] [true]] or [9 < 1] [7] [9]
  if y < 8 [ acc: acc + 1 ]
  if y > 6 [ acc: acc + 10 ] ]
prin acc prin " DONE"
`, "10 DONE");
check("stamp inner either in or selects outer branch",
    lt(stampOr) === 1, `lt compares: ${lt(stampOr)}`);
const exactAnd = await program("nested-exact-and", `include "lib/c64.cazz"
struct Box ['b Bool]
'e new Box ['b [either 3 < 5 [true] [false]]]
'y either [either e -> b [true] [false]] and [9 > 1] [7] [9]
'acc 0
if y < 8 [ acc: acc + 1 ]
if y > 6 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("exact field inner either in and selects outer branch",
    lt(exactAnd) === 0, `lt compares: ${lt(exactAnd)}`);
const decGuard = await program("nested-dec-guard", `include "lib/c64.cazz"
'v [peek 49152] !n
'x 50
'acc 0
if v < 10 [
  if [x > 10] or [either [[either v < 20 [false] [true]] or [9 < 1]] [true] [false]] [ dec x ] ]
if x > 40 [ acc: acc + 1 ]
if x < 60 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("dec under or with nested either side keeps bound",
    lt(decGuard) === 1, `lt compares: ${lt(decGuard)}`);
const unproven = await program("nested-unproven", `include "lib/c64.cazz"
'v [peek 49152] !n
'acc 0
'y either [either v < 20 [true] [false]] and [9 > 1] [7] [9]
if y < 8 [ acc: acc + 1 ]
if y > 6 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("unproven inner either keeps tests live",
    lt(unproven) === 2, `lt compares: ${lt(unproven)}`);
console.log(failures === 0 ? "EITHER NESTED CONDITION ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
