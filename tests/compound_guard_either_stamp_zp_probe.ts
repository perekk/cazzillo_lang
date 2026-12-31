// Step under a compound guard whose exact side
// comes from an either selected by the enclosing
// guard stamp: while v < 10, either v < 20
// [false] [true] is proven false, so dec under
// [x > 10] or [either ...] is guarded and the
// whole-program lo survives. The mirror inc under
// and, a struct field step, and an either with both
// branches proven the same way join; an either the
// stamp cannot select proves nothing. Simulator
// and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/compound_guard_either_stamp_zp_probe.ts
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
const tail = (asm: string, bound: number, kind = "gteq") =>
    (asm.match(new RegExp(`against #${bound}, branch on ${kind}`, "g")) ?? []).length;
const dec = (cond: string) => `include "lib/c64.cazz"
'x 100
'v 0
'acc 0
while v < 10 [
  if ${cond} [ dec x ]
  inc v ]
if x >= 10 [ acc: acc + 1 ]
if x <= 100 [ acc: acc + 10 ]
prin acc prin " DONE"
`;
const stamp = await program("dec-either-stamp",
    dec("[x > 10] or [either v < 20 [false] [true]]"), "11 DONE");
check("dec under or either-stamp prunes tail tests",
    tail(stamp, 10) === 0 && tail(stamp, 100, "lteq") === 0,
    `ge10 ${tail(stamp, 10)} le100 ${tail(stamp, 100, "lteq")}`);
const plain = await program("dec-either-plain",
    dec("[x > 10] or [either v < 5 [false] [true]]"), "11 DONE");
check("unselected either proves nothing",
    tail(plain, 10) >= 1, `ge10 ${tail(plain, 10)}`);
const both = await program("dec-either-both-false",
    dec("[x > 10] or [either v < 5 [false] [false]]"), "11 DONE");
check("either both branches false prunes tail tests",
    tail(both, 10) === 0 && tail(both, 100, "lteq") === 0,
    `ge10 ${tail(both, 10)} le100 ${tail(both, 100, "lteq")}`);
// Mirror: inc under and with an either-stamp true side.
const inc = await program("inc-either-stamp", `include "lib/c64.cazz"
'x 0
'v 0
'acc 0
while v < 10 [
  if [x < 90] and [either v < 20 [true] [false]] [ inc x ]
  inc v ]
if x <= 90 [ acc: acc + 1 ]
if x >= 0 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("inc under and either-stamp prunes tail test",
    tail(inc, 90, "lteq") === 0, `le90 ${tail(inc, 90, "lteq")}`);
// Struct field step under the same compound guard.
const field = await program("field-dec-either-stamp", `include "lib/c64.cazz"
struct Box ['pos Number]
'e new Box ['pos 100]
'v 0
'acc 0
while v < 10 [
  if [e -> pos > 10] or [either v < 20 [false] [true]] [ dec e -> pos ]
  inc v ]
if e -> pos >= 10 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "1 DONE");
check("field dec under or either-stamp prunes tail test",
    tail(field, 10) === 0, `ge10 ${tail(field, 10)}`);
console.log(failures === 0 ? "COMPOUND GUARD EITHER STAMP ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
