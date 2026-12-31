// A direct change through an array parameter
// (change y 0 v in the callee) propagates its
// element write to every live call site's argument
// instead of mutating the parameter and poisoning
// the caller's array: a small change joins the
// caller binder, a big change widens it, through a
// wrapper parameter, an either argument, a field
// argument and an at-selected inner argument alike.
// A reassigned parameter and an argument nobody can
// resolve keep the old widening. Simulator and C64
// zp agree, zero fallback.
// Run: deno run --allow-all tests/change_param_propagate_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-changeparam-" });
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
const body = (setup: string, iterable: string) => `include "lib/c64.cazz"
${setup}
'acc 0
foreach ${iterable} '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const vals = `'vals array [1000000000 !2l 2000000000 !2l]`;
const direct = await program("direct",
    body(`${vals}\n'f :['y array 2Long change y 0 1200000000 !2l]\nf vals`,
        "vals"), "12 DONE");
check("small param change joins caller binder",
    wide(direct) === 1, `wide compares: ${wide(direct)}`);
const big = await program("big",
    body(`${vals}\n'f :['y array 2Long change y 0 20000000000 !2l]\nf vals`,
        "vals"), "21 DONE");
check("big param change widens caller binder",
    wide(big) === 2, `wide compares: ${wide(big)}`);
const wrapper = await program("wrapper",
    body(`${vals}\n'g :['z array 2Long change z 0 1200000000 !2l]\n'f :['y array 2Long g y]\nf vals`,
        "vals"), "12 DONE");
check("small param change through wrapper joins caller binder",
    wide(wrapper) === 1, `wide compares: ${wide(wrapper)}`);
const eitherArg = await program("either-arg",
    body(`${vals}\n'other array [1100000000 !2l 2100000000 !2l]\n'f :['y array 2Long change y 0 1200000000 !2l]\nf [either 1 < 2 [vals] [other]]`,
        "vals"), "12 DONE");
check("small param change either arg joins caller binder",
    wide(eitherArg) === 1, `wide compares: ${wide(eitherArg)}`);
const fieldArg = await program("field-arg",
    body(`struct Box ['arr array 2Long]\n${vals}\n'e new Box ['arr vals]\n'f :['y array 2Long change y 0 1200000000 !2l]\nf e -> arr`,
        "vals"), "12 DONE");
check("small param change field arg joins caller binder",
    wide(fieldArg) === 1, `wide compares: ${wide(fieldArg)}`);
const atArg = await program("at-arg",
    body(`${vals}\n'other array [1100000000 !2l 2100000000 !2l]\n'rows array [vals other]\n'f :['y array 2Long change y 0 1200000000 !2l]\nf [rows at 0]`,
        "vals"), "12 DONE");
check("small param change at arg joins caller binder",
    wide(atArg) === 1, `wide compares: ${wide(atArg)}`);
const recursive = await program("recursive",
    body(`${vals}\n'f :['y array 2Long 'n Number if n > 0 [ change y 0 1200000000 !2l f y n - 1 ]]\nf vals 1`,
        "vals"), "12 DONE");
check("small recursive param change joins caller binder",
    wide(recursive) === 1, `wide compares: ${wide(recursive)}`);
const twoSites = await program("two-sites",
    body(`${vals}\n'other array [1100000000 !2l 2100000000 !2l]\n'f :['y array 2Long change y 0 1200000000 !2l]\nf vals\nf other`,
        "other"), "12 DONE");
check("small param change joins both call sites",
    wide(twoSites) === 1, `wide compares: ${wide(twoSites)}`);
const reassigned = await program("reassigned",
    body(`${vals}\n'other array [1100000000 !2l 2100000000 !2l]\n'f :['y array 2Long y: other change y 0 1200000000 !2l]\nf vals`,
        "vals"), "12 DONE");
check("reassigned param change proves nothing for caller",
    wide(reassigned) === 2, `wide compares: ${wide(reassigned)}`);
const freshArg = await program("fresh-arg",
    body(`${vals}\n'f :['y array 2Long change y 0 1200000000 !2l]\nf vals\nf [array [1000000000 !2l 2000000000 !2l]]`,
        "vals"), "12 DONE");
check("fresh arg site does not block tracked site",
    wide(freshArg) === 1, `wide compares: ${wide(freshArg)}`);
console.log(failures === 0 ? "CHANGE PARAM PROPAGATE ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures !== 0) Deno.exit(1);
