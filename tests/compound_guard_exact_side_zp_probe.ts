// Compound guard with an exact side: the dual
// shapes prove a side when the other side is exact.
// Dec under if [x > 10] or [9 < 1] runs only when
// x > 10 (the or's right side is exact false), and
// dec in the either else of [x < 10] and [3 < 5]
// runs only when x >= 10 (the and's right side is
// exact true), so both prove the whole-program lo.
// The mirrored exact sides prove nothing and keep
// the tail compare live. Simulator and C64 zp
// agree, zero fallback.
// Run: deno run --allow-all tests/compound_guard_exact_side_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-guardexact-" });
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
const setup = `include "lib/c64.cazz"
'x [peek 49152] !n + 20
'n 0
`;
const tail = `'acc 0
if x < 5 [ acc: acc + 100 ]
if x > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`;
// Or-true with exact-false right side proves left.
const orExact = await program("or-exact", `${setup}while n < 30 [
  if [x > 10] or [9 < 1] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("or exact-false side proves dec lo",
    !orExact.includes("against #5"), "x < 5 compare stayed live");
// And-else with exact-true right side proves left inverse.
const andElseExact = await program("and-else-exact", `${setup}while n < 30 [
  either [x < 10] and [3 < 5] [ n: n ] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("and-else exact-true side proves dec lo",
    !andElseExact.includes("against #5"), "x < 5 compare stayed live");
// Or-true with exact-true right side proves nothing.
const orTrue = await program("or-true", `${setup}while n < 3 [
  if [x > 10] or [3 < 5] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("or exact-true side keeps tail compare live",
    orTrue.includes("against #5"),
    "x < 5 compare was pruned after or exact-true dec");
// And-else with exact-false right side proves nothing.
const andElseFalse = await program("and-else-false", `${setup}while n < 3 [
  either [x < 10] and [9 < 1] [ n: n ] [ dec x ]
  inc n ]
${tail}`, "1 DONE");
check("and-else exact-false side keeps tail compare live",
    andElseFalse.includes("against #5"),
    "x < 5 compare was pruned after and-else exact-false dec");
// Read stamp inside an or branch whose other side
// is interval-proven false (v band 7): x > 10 holds
// for every read in the branch.
const stampInterval = await program("stamp-interval", `include "lib/c64.cazz"
'x [peek 49152] !n
'v [[peek 49153] !n band 7]
'acc 0
if [x > 10] or [v > 10] [
  if x < 5 [ acc: acc + 100 ]
  if x > 5 [ acc: acc + 1 ] ]
prin acc prin " DONE"
`, "0 DONE");
check("or interval-false side stamps branch reads",
    !stampInterval.includes("against #5"),
    "x < 5 compare stayed live inside or branch");
// Read stamp with an exact Bool scalar as the side.
const stampExact = await program("stamp-exact", `include "lib/c64.cazz"
'x [peek 49152] !n
'b [9 < 1]
'acc 0
if [x > 10] or b [
  if x < 5 [ acc: acc + 100 ]
  if x > 5 [ acc: acc + 1 ] ]
prin acc prin " DONE"
`, "0 DONE");
check("or exact-false scalar side stamps branch reads",
    !stampExact.includes("against #5"),
    "x < 5 compare stayed live inside or branch");
// Exact-true side stamps nothing.
const stampTrue = await program("stamp-true", `include "lib/c64.cazz"
'x [peek 49152] !n
'b [3 < 5]
'acc 0
if [x > 10] or b [
  if x < 5 [ acc: acc + 100 ]
  if x > 5 [ acc: acc + 1 ] ]
prin acc prin " DONE"
`, "100 DONE");
check("or exact-true side keeps branch compare live",
    stampTrue.includes("against #5"),
    "x < 5 compare was pruned inside or exact-true branch");
console.log(failures === 0 ? "COMPOUND GUARD EXACT SIDE ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
