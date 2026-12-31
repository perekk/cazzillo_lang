// Exact 2Long/S2Long interval from exact bits
// within the safe-integer range: an either with a
// proven condition and exact signed shr/div the
// interval transfer widens read as their exact
// value in zpIntervalOf, so the wide compare
// consumers prune. Past the safe range the
// interval stays unbounded and the test stays
// live, never a finite bound nobody proved.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/exact_2long_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-exact2longint-" });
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
// Exact signed shr: -64 shr 2 is -16.
const shr = await program("s2long-exact-shr", `include "lib/c64.cazz"
'x either 3 < 5 [-64 !s2l] [9 !s2l]
'y x shr 2 !s2l
'acc 0
if y < 0 !s2l [ acc: acc + 1 ]
if y > -100 !s2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("exact s2long shr interval prunes",
    wide(shr) === 0, `wide compares: ${wide(shr)}`);
// Exact unsigned div of an either-proven value.
const div = await program("2long-exact-div", `include "lib/c64.cazz"
'x either 3 < 5 [3000000000 !2l] [9 !2l]
'y x / 3 !2l
'acc 0
if y < 2000000000 !2l [ acc: acc + 1 ]
if y > 500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("exact 2long div interval prunes",
    wide(div) === 0, `wide compares: ${wide(div)}`);
// Exact field value through a cast consumer.
const field = await program("2long-exact-field", `include "lib/c64.cazz"
struct Box ['big 2Long]
'e new Box ['big [either 3 < 5 [3000000000 !2l] [9 !2l]]]
'y [e -> big] shr 1 !2l
'acc 0
if y < 2000000000 !2l [ acc: acc + 1 ]
if y > 1000000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("exact 2long field shr interval prunes",
    wide(field) === 0, `wide compares: ${wide(field)}`);
// Past the safe range: no finite bound, test live
// and the huge value does not prune to true.
const huge = await program("2long-past-safe", `include "lib/c64.cazz"
'x either 3 < 5 [18000000000000000000 !2l] [9 !2l]
'acc 0
if x < 10000000000000000 !2l [ acc: acc + 1 ]
if x > 10000000000000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "10 DONE");
check("past-safe exact keeps test live",
    wide(huge) >= 1, `wide compares: ${wide(huge)}`);
// Unproven either keeps the join and a live test.
const unproven = await program("s2long-unproven", `include "lib/c64.cazz"
'v [peek 49152] !n
'x either v < 10 [-64 !s2l] [9 !s2l]
'y x shr 2 !s2l
'acc 0
if y < 0 !s2l [ acc: acc + 1 ]
prin acc prin " DONE"
`, "DONE");
check("unproven s2long either keeps test live",
    wide(unproven) >= 1, `wide compares: ${wide(unproven)}`);
console.log(failures === 0 ? "EXACT 2LONG INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
