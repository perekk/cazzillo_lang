// Either with a condition proven by interval, not
// exact: v band 7 proves v < 10 always and v > 10
// never, so either [v < 10] [7] [9] is the exact 7
// and either [v > 10] [7] [9] the exact 9, and the
// interval of an either over wide branches is the
// selected branch alone. An unproven condition
// joins both branches as before. Simulator and
// C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/either_interval_condition_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-eitherinterval-" });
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
const body = (setup: string) => `include "lib/c64.cazz"
'v [[peek 49152] !n band 7]
${setup}
'x [peek 49152] !< + 1
'y x * k
prin y prin " DONE"
`;
const trueCond = await program("true-cond",
    body(`'k either v < 10 [7] [9]`), "7 DONE");
check("interval-true condition selects then branch exact",
    trueCond.includes("R0 * 7 by Horner"), "runtime multiply loop emitted");
const falseCond = await program("false-cond",
    body(`'k either v > 10 [7] [9]`), "9 DONE");
check("interval-false condition selects else branch exact",
    falseCond.includes("R0 * 9 by Horner"), "runtime multiply loop emitted");
// Interval of the either is the selected branch.
const wide = await program("wide", `include "lib/c64.cazz"
'v [[peek 49152] !n band 7]
'w either v < 10 [3000000000 !2l] [9000000000 !2l]
'acc 0
if w < 5000000000 !2l [ acc: acc + 1 ]
if w > 1000000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("either interval is selected branch alone",
    (wide.match(/64-bit three-way compare/g) ?? []).length === 0,
    `wide compares: ${(wide.match(/64-bit three-way compare/g) ?? []).length}`);
// Unproven condition joins both branches.
const unknown = await program("unknown",
    body(`'k either v < 5 [7] [9]`), "7 DONE");
check("unproven condition keeps runtime multiply",
    !unknown.includes("by Horner"), "multiply loop was pruned");
console.log(failures === 0 ? "EITHER INTERVAL CONDITION ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
