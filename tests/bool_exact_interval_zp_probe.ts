// Exact Bool interval: a Bool field constructed
// from an either with a proven condition is [0, 0]
// or [1, 1], not just [0, 1], so cast consumers
// prune and the byte maximum is the exact value.
// An unproven either keeps [0, 1] and its live
// test. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/bool_exact_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-boolexact-" });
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
const field = (init: string) => `include "lib/c64.cazz"
struct Box ['b Bool]
'e new Box ['b ${init}]
'acc 0
if e -> b [ acc: acc + 1 ]
if [e -> b !n] < 1 [ acc: acc + 10 ]
prin acc prin " DONE"
`;
const exactFalse = await program("field-either-exact-false",
    field("[either 3 < 5 [false] [true]]"), "10 DONE");
check("exact false field cast test prunes",
    lt(exactFalse) === 0, `lt compares: ${lt(exactFalse)}`);
const exactTrue = await program("field-either-exact-true",
    field("[either 3 < 5 [true] [false]]"), "1 DONE");
check("exact true field cast test prunes",
    lt(exactTrue) === 0, `lt compares: ${lt(exactTrue)}`);
const unproven = await program("field-either-unproven",
    field("[either [peek 49152] !n = 0 [true] [false]]"), "DONE");
check("unproven either cast test stays",
    lt(unproven) >= 1, `lt compares: ${lt(unproven)}`);
// Scalar exact Bool from either, same interval.
const scalar = await program("scalar-either-exact", `include "lib/c64.cazz"
'b either 3 < 5 [false] [true]
'acc 0
if [b !n] < 1 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "10 DONE");
check("exact scalar cast test prunes",
    lt(scalar) === 0, `lt compares: ${lt(scalar)}`);
// Byte maximum of the exact field as an array index
// keeps the no-page-carry form.
const index = await program("field-exact-index", `include "lib/c64.cazz"
struct Box ['b Bool]
'arr array [10 20 30 40 50 60 70 80 90 100 110 120]
'e new Box ['b [either 3 < 5 [false] [true]]]
'acc 0
'i 0
while i < 10 [
  acc: acc + [arr at [e -> b !<]]
  inc i ]
prin acc prin " DONE"
`, "100 DONE");
check("exact bool field index keeps no page carry",
    !index.includes("on offset carry"),
    "byte index kept the page-carry form");
console.log(failures === 0 ? "BOOL EXACT INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
