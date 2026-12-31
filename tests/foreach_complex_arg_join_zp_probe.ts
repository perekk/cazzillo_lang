// Foreach binder intervals join recursive calls whose
// array argument is a complex expression built from
// the callee's own parameters: either c [x] [b] and
// x at 0 resolve frame-safely by substituting the
// caller's binding, and either frames deduplicate so
// the fixpoint terminates. A complex argument over a
// sized allocation still proves nothing.
// Simulator and C64 zp agree, zero fallback apart
// from the declared pair-return form.
// Run: deno run --allow-all tests/foreach_complex_arg_join_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachcomplex-" });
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
async function program(name: string, source: string, expected: string, allowFallback = false) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, source);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes(expected), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    if (!allowFallback) check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const wide = (asm: string) =>
    (asm.match(/64-bit three-way compare/g) ?? []).length;
const scan = (setup: string, iterable: string) => `include "lib/c64.cazz"
${setup}
'acc 0
foreach ${iterable} '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const small = `'a array [1000000000 !2l 2000000000 !2l]
'b array [3000000000 !2l]`;
// Recursive call passing either n = 1 [b] [x]: the
// result joins a and b through the substituted frame.
const eitherArg = await program("either-arg",
    scan(`${small}
'pick :['x array 2Long 'n Number if n = 0 [return x] pick [either n = 1 [b] [x]] n - 1]`,
        "pick a 2"), "11 DONE", true);
check("complex either argument joins both arrays",
    wide(eitherArg) === 1, `wide compares: ${wide(eitherArg)}`);
// Deeper recursion nests the either one level per
// frame; deduplicated frame keys still terminate.
const deep = await program("deep",
    scan(`${small}
'pick :['x array 2Long 'n Number if n = 0 [return x] pick [either n = 1 [b] [x]] n - 1]`,
        "pick a 5"), "11 DONE", true);
check("deep complex either argument terminates and prunes",
    wide(deep) === 1, `wide compares: ${wide(deep)}`);
// Recursive call passing x at 0, an inner array of
// the parameter rows.
const atArg = await program("at-arg",
    scan(`'rows array [array [1000000000 !2l 2000000000 !2l] array [3000000000 !2l]]
'pick :['x array array 2Long 'n Number if n = 0 [return x at 1] pick [either n = 1 [rows] [x]] n - 1]`,
        "pick rows 2"), "11 DONE", true);
// The inner array at 1 holds only 3000000000, so
// both compares prune once the interval seed stops
// dragging the lo down to 65536.
check("complex argument over rows parameter prunes",
    wide(atArg) === 0, `wide compares: ${wide(atArg)}`);
// A complex argument over a sized allocation proves
// nothing, substitution or not.
const sized = await program("sized",
    scan(`${small}
'c array 1 2Long
change c 0 1000000000 !2l
'pick :['x array 2Long 'n Number if n = 0 [return x] pick [either n = 1 [c] [x]] n - 1]`,
        "pick a 2"), "1 DONE", true);
check("complex sized argument proves nothing",
    wide(sized) === 2, `wide compares: ${wide(sized)}`);
console.log(failures === 0 ? "FOREACH COMPLEX ARG JOIN ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
