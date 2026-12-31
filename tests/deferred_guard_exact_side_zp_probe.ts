// Deferred step guards with an exact or
// interval-proven side: dec under if [x > 10] or b
// with b an exact-false Bool scalar (or field, or a
// chain through another exact scalar, or an
// interval-proven side) proves the whole-program lo
// like the literal-side form, because the step event
// carries its branch conditions and resolves them
// in the fixpoint once the exact join has run. The
// mirrored exact sides prove nothing. Simulator
// and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/deferred_guard_exact_side_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-defguard-" });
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
const decOr = await program("dec-or-exact-scalar",
    `${setup}'b [9 < 1]\nwhile n < 30 [\n  if [x > 10] or b [ dec x ]\n  inc n ]\n${tail}`,
    "1 DONE");
check("dec or exact-false scalar proves lo",
    !decOr.includes("against #5"), "x < 5 compare stayed live");
const decAndElse = await program("dec-andelse-exact-scalar",
    `${setup}'b [3 < 5]\nwhile n < 30 [\n  either [x < 10] and b [ n: n ] [ dec x ]\n  inc n ]\n${tail}`,
    "1 DONE");
check("dec and-else exact-true scalar proves lo",
    !decAndElse.includes("against #5"), "x < 5 compare stayed live");
const decInterval = await program("dec-or-interval",
    `${setup}'v [[peek 49153] !n band 7]\nwhile n < 30 [\n  if [x > 10] or [v > 10] [ dec x ]\n  inc n ]\n${tail}`,
    "1 DONE");
check("dec or interval-false side proves lo",
    !decInterval.includes("against #5"), "x < 5 compare stayed live");
const decField = await program("dec-or-exact-field",
    `${setup}struct Box ['b Bool]\n'e new Box ['b [9 < 1]]\nwhile n < 30 [\n  if [x > 10] or [e -> b] [ dec x ]\n  inc n ]\n${tail}`,
    "1 DONE");
check("dec or exact-false field proves lo",
    !decField.includes("against #5"), "x < 5 compare stayed live");
const decChain = await program("dec-or-exact-chain",
    `${setup}'b [9 < 1]\n'c b\nwhile n < 30 [\n  if [x > 10] or c [ dec x ]\n  inc n ]\n${tail}`,
    "1 DONE");
check("dec or exact chain proves lo",
    !decChain.includes("against #5"), "x < 5 compare stayed live");
// Mirrored sides prove nothing.
const decOrTrue = await program("dec-or-true-scalar",
    `${setup}'b [3 < 5]\nwhile n < 3 [\n  if [x > 10] or b [ dec x ]\n  inc n ]\n${tail}`,
    "1 DONE");
check("dec or exact-true scalar keeps tail live",
    decOrTrue.includes("against #5"),
    "x < 5 compare was pruned after or exact-true dec");
const decAndElseFalse = await program("dec-andelse-false-scalar",
    `${setup}'b [9 < 1]\nwhile n < 3 [\n  either [x < 10] and b [ n: n ] [ dec x ]\n  inc n ]\n${tail}`,
    "1 DONE");
check("dec and-else exact-false scalar keeps tail live",
    decAndElseFalse.includes("against #5"),
    "x < 5 compare was pruned after and-else exact-false dec");
// Inc dual form: or exact-false forces the upper guard.
const incOr = await program("inc-or-exact-scalar", `include "lib/c64.cazz"
'x [peek 49152] !n band 7
'n 0
'b [9 < 1]
while n < 30 [
  if [x < 100] or b [ inc x ]
  inc n ]
'acc 0
if x > 200 [ acc: acc + 100 ]
if x > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "1 DONE");
check("inc or exact-false scalar proves hi",
    !incOr.includes("against #200"), "x > 200 compare stayed live");
// Byte dec under the deferred guard keeps the byte
// maximum: no page-carry form on the array index.
const byteDec = await program("byte-dec-or-exact", `include "lib/c64.cazz"
'arr array [10 20 30 40 50 60 70 80 90 100 110 120]
'b [[peek 49152] !< band 100]
'n 0
'flag [9 < 1]
while n < 30 [
  if [b >= 10] or flag [ dec b ]
  inc n ]
'acc 0
'i 0
while i < 10 [
  acc: acc + [arr at b]
  inc i ]
prin acc prin " DONE"
`, "100 DONE");
check("byte dec deferred guard keeps byte maximum",
    !byteDec.includes("on offset carry"),
    "byte index kept the page-carry form");
console.log(failures === 0 ? "DEFERRED GUARD EXACT SIDE ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
