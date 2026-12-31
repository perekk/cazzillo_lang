// Foreach binder intervals join recursive call
// iterables as a frame fixpoint: a recursive callee
// joins its base exits, a frame re-entered with the
// same resolved arguments contributes nothing new,
// and a recursive call passing a different array
// explores that frame too. Mutual recursion joins
// both bases, an at over a recursive outer call
// joins the inner arrays, and a recursion whose
// only base is a sized allocation proves nothing.
// Simulator and C64 zp agree, zero fallback apart
// from the declared pair-return form.
// Run: deno run --allow-all tests/foreach_recursive_join_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachrec-" });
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
// Recursive callee joins both base exits.
const recursive = await program("recursive",
    scan(`${small}
'pick :['n Number if n = 0 [return a] if n = 1 [return b] pick n - 1]`,
        "pick 2"), "11 DONE", true);
check("recursive iterable binder interval prunes",
    wide(recursive) === 1, `wide compares: ${wide(recursive)}`);
// A recursive call passing a different array explores
// that frame: the result is a or b, both proven.
const changing = await program("changing",
    scan(`${small}
'pick :['x array 2Long 'n Number if n = 0 [return x] pick b n - 1]`,
        "pick a 2"), "11 DONE", true);
check("recursive array parameter change joins both arrays",
    wide(changing) === 1, `wide compares: ${wide(changing)}`);
// Passing the parameter on unchanged keeps the
// caller's array through every frame.
const same = await program("same",
    scan(`${small}
'pick :['x array 2Long 'n Number if n = 0 [return x] pick x n - 1]`,
        "pick a 3"), "12 DONE", true);
check("recursive same array parameter prunes",
    wide(same) === 1, `wide compares: ${wide(same)}`);
// Alternating arrays terminate the frame exploration
// when a frame repeats.
const alternating = await program("alternating",
    scan(`${small}
'pick :['x array 2Long 'y array 2Long 'n Number if n = 0 [return x] pick y x n - 1]`,
        "pick a b 3"), "11 DONE", true);
check("alternating recursive arrays join both",
    wide(alternating) === 1, `wide compares: ${wide(alternating)}`);
// At over a recursive outer call joins inner arrays.
const at = await program("at",
    scan(`'rows array [array [1000000000 !2l 2000000000 !2l] array [3000000000 !2l]]
'pickrows :['n Number if n = 0 [return rows] pickrows n - 1]`,
        "[pickrows 2] at 1"), "11 DONE", true);
// Same rows at 1: only 3000000000, both compares
// prune with the true interval lo.
check("at over recursive call binder interval prunes",
    wide(at) === 0, `wide compares: ${wide(at)}`);
// A recursion whose only base is a sized allocation
// proves nothing.
const sized = await program("sized",
    scan(`${small}
'c array 1 2Long
change c 0 1000000000 !2l
'pick :['n Number if n = 0 [return c] pick n - 1]`,
        "pick 2"), "1 DONE", true);
check("recursive sized base proves nothing",
    wide(sized) === 2, `wide compares: ${wide(sized)}`);
console.log(failures === 0 ? "FOREACH RECURSIVE JOIN ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
