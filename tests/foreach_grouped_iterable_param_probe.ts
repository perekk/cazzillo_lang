// Foreach over a grouped iterable that reads a
// parameter: foreach [p] and foreach [p -> arr]
// inside a function. The grouped iterable block is
// a direct child of the foreach like the body is;
// the simulator must write the binders only for
// the body child, or the element copy lands on
// the iterable frame's static link and the
// parameter read inside it goes undefined.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/foreach_grouped_iterable_param_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachgrouped-" });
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
}
await program("grouped-param-array", `include "lib/c64.cazz"
'vals array [10 20]
'acc 0
'run :['p array Number foreach [p] '_' 'v' [ acc: acc + v ] acc]
prin [run vals] prin " DONE"
`, "30 DONE");
await program("grouped-param-field", `include "lib/c64.cazz"
struct Box ['arr array Number]
'vals array [10 20]
'e new Box ['arr vals]
'acc 0
'run :['p Box foreach [p -> arr] '_' 'v' [ acc: acc + v ] acc]
prin [run e] prin " DONE"
`, "30 DONE");
// Index binder too, and a second call: the scan
// state resets between activations.
await program("grouped-param-field-index", `include "lib/c64.cazz"
struct Box ['arr array Number]
'vals array [10 20]
'e new Box ['arr vals]
'acc 0
'run :['p Box foreach [p -> arr] 'i' 'v' [ acc: acc + v + i ] acc]
prin [run e] prin " " prin [run e] prin " DONE"
`, "31 62 DONE");
console.log(failures === 0 ? "FOREACH GROUPED ITERABLE PARAM PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
