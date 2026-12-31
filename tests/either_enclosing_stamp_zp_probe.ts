// Either condition proven by an enclosing guard
// stamp: while v < 10, the read of v inside
// either v < 20 carries the stamp hi, so the either
// selects its then branch interval instead of
// joining both. The same holds for a field guard, a
// variable bound proven by interval, a compound
// guard with an exact side, a lower-bound guard and
// a parameter guard. A guard too wide to prove the
// condition joins both branches. Simulator and C64
// zp agree, zero fallback.
// Run: deno run --allow-all tests/either_enclosing_stamp_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-eitherstamp-" });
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
const assign = await program("either-stamp-assign", `include "lib/c64.cazz"
'v [peek 49152] !n
'y 0
'acc 0
while v < 10 [
  y: either v < 20 [7] [9]
  acc: acc + y
  inc v ]
if y < 8 [ acc: acc + 100 ]
if y > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "171 DONE");
check("enclosing stamp selects either branch",
    !assign.includes("against #8"), "y < 8 compare stayed live");
const field = await program("either-stamp-field", `include "lib/c64.cazz"
struct Box ['pos Number]
'e new Box ['pos [peek 49152] !n]
'y 0
'acc 0
while e -> pos < 10 [
  y: either e -> pos < 20 [7] [9]
  acc: acc + y
  inc e -> pos ]
if y < 8 [ acc: acc + 100 ]
if y > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "171 DONE");
check("field enclosing stamp selects either branch",
    !field.includes("against #8"), "y < 8 compare stayed live");
const varbound = await program("either-stamp-varbound", `include "lib/c64.cazz"
'v [peek 49152] !n
'lim [[peek 49153] !n band 7] + 5
'y 0
'acc 0
while v < lim [
  y: either v < 20 [7] [9]
  acc: acc + y
  inc v ]
if y < 8 [ acc: acc + 100 ]
if y > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "136 DONE");
check("variable-bound stamp selects either branch",
    !varbound.includes("against #8"), "y < 8 compare stayed live");
const compound = await program("either-stamp-compound", `include "lib/c64.cazz"
'v [peek 49152] !n
'b [9 < 1]
'y 0
'n 0
'acc 0
while n < 1 [
  if [v < 10] or b [ y: either v < 20 [7] [9] ]
  inc n ]
if y < 8 [ acc: acc + 100 ]
prin acc prin " DONE"
`, "100 DONE");
check("compound exact-side stamp selects either branch",
    !compound.includes("against #8"), "y < 8 compare stayed live");
const lower = await program("either-stamp-lower", `include "lib/c64.cazz"
'v [peek 49152] !n + 30
'y 0
'acc 0
while v > 20 [
  y: either v > 10 [7] [9]
  acc: acc + y
  dec v ]
if y < 8 [ acc: acc + 100 ]
prin acc prin " DONE"
`, "170 DONE");
check("lower-bound stamp selects either branch",
    !lower.includes("against #8"), "y < 8 compare stayed live");
const param = await program("either-stamp-param", `include "lib/c64.cazz"
'acc 0
'g :['y Number if y < 8 [ acc: acc + 100 ] if y > 5 [ acc: acc + 1 ] ]
'f :['v Number
  while v < 10 [
    g [either v < 20 [7] [9]]
    inc v ] ]
f [peek 49152] !n
prin acc prin " DONE"
`, "1010 DONE");
check("parameter stamp selects either branch",
    !param.includes("against #8"), "y < 8 compare stayed live");
// A guard too wide to prove the condition joins
// both branches: y can be 9, the tail test stays.
const wideGuard = await program("either-stamp-wide", `include "lib/c64.cazz"
'v [peek 49152] !n
'y 0
'acc 0
while v < 30 [
  y: either v < 20 [7] [9]
  acc: acc + y
  inc v ]
if y < 8 [ acc: acc + 100 ]
prin acc prin " DONE"
`, "230 DONE");
check("wide guard keeps either join live",
    wideGuard.includes("against #8"),
    "y < 8 compare was pruned under a wide guard");
console.log(failures === 0 ? "EITHER ENCLOSING STAMP ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
