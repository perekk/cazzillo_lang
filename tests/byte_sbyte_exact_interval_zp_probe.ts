// Exact Byte/SByte interval from exact bits: an
// either with a proven condition, an exact field and
// exact signed arithmetic the interval transfer
// widens (signed shr/div, a wrapping cast to
// Number) read as their exact value in zpIntervalOf,
// not just the type range, so interval-only
// consumers prune. An unproven either keeps the
// join and its live test. Simulator and C64 zp
// agree, zero fallback.
// Run: deno run --allow-all tests/byte_sbyte_exact_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-byteexact-" });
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
// SByte either exact -7 cast to Number sign-extends to 65529:
// only the exact interval proves both tests.
const sbyteCast = await program("sbyte-either-cast", `include "lib/c64.cazz"
'b either 3 < 5 [-7 !sb] [100 !sb]
'acc 0
if [b !n] > 200 [ acc: acc + 1 ]
if [b !n] < 65530 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("exact sbyte cast interval prunes",
    lt(sbyteCast) === 0, `lt compares: ${lt(sbyteCast)}`);
// Byte field either exact, same cast consumer.
const byteField = await program("byte-field-cast", `include "lib/c64.cazz"
struct Box ['b Byte]
'e new Box ['b [either 3 < 5 [7 !<] [200 !<]]]
'acc 0
if [e -> b !n] < 8 [ acc: acc + 1 ]
if [e -> b !n] > 6 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("exact byte field cast interval prunes",
    lt(byteField) === 0, `lt compares: ${lt(byteField)}`);
// Exact signed shr: -64 shr 2 is -16, cast sign-extends.
const sbyteShr = await program("sbyte-exact-shr", `include "lib/c64.cazz"
'b either 3 < 5 [-64 !sb] [9 !sb]
'c b shr 2 !sb
'acc 0
if [c !n] > 200 [ acc: acc + 1 ]
if [c !n] < 65530 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("exact sbyte shr interval prunes",
    lt(sbyteShr) === 0, `lt compares: ${lt(sbyteShr)}`);
// Unproven either keeps the join and a live test.
const unproven = await program("sbyte-unproven", `include "lib/c64.cazz"
'v [peek 49152] !n
'b either v < 10 [-7 !sb] [100 !sb]
'acc 0
if [b !n] > 200 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "DONE");
check("unproven sbyte either keeps test live",
    lt(unproven) >= 1, `lt compares: ${lt(unproven)}`);
console.log(failures === 0 ? "BYTE SBYTE EXACT INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
