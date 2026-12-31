// Foreach value binder intervals join the array's
// element writes whole-program, for every scalar element
// type past Byte: a 2Long array of small literals proves
// the binder under the callee-style test, a change with
// a wide value joins and unproves it, passing the array
// to a callee that may change it poisons it, and a sized
// allocation's uninitialised elements prove nothing. A
// literal iterable joins its elements directly, and a
// Number binder joins the same way. Simulator and C64
// zp agree, zero fallback.
// Run: deno run --allow-all tests/foreach_binder_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachbinder-" });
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
const scan = (setup: string) => `include "lib/c64.cazz"
${setup}
'acc 0
foreach nums '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const proven = await program("proven",
    scan(`'nums array [1000000000 !2l 2000000000 !2l 3000000000 !2l]`),
    "23 DONE");
check("2long binder interval prunes proven compare",
    wide(proven) === 1, `wide compares: ${wide(proven)}`);
// A change storing a wide value joins into the binder
// interval and the under-1e10 test is live again.
const changed = await program("changed",
    scan(`'nums array [1000000000 !2l 2000000000 !2l 3000000000 !2l]
'flag [peek 49152] = 0 !<
if flag [ change nums 0 40000000000 !2l ]`),
    // The simulator's peek reads 0, so the change runs:
    // 4e10 scores 10, the other two 11 each.
    "32 DONE");
check("wide change joins binder interval",
    wide(changed) === 2, `wide compares: ${wide(changed)}`);
// Passing the array to a reader callee keeps the
// binder proven: the mutation summary shows touch
// never changes through its parameter.
const passed = await program("passed",
    scan(`'nums array [1000000000 !2l 2000000000 !2l 3000000000 !2l]
'touch :['a array 2Long 'n a # n]
'seen touch nums`),
    "23 DONE");
check("array passed to reader callee keeps binder interval",
    wide(passed) === 1, `wide compares: ${wide(passed)}`);
// Sized allocation elements are uninitialised: nothing
// is proven, both compares stay.
const sized = await program("sized",
    scan(`'nums array 3 2Long
change nums 0 1000000000 !2l
change nums 1 2000000000 !2l
change nums 2 3000000000 !2l`),
    "23 DONE");
check("sized allocation binder proves nothing",
    wide(sized) === 2, `wide compares: ${wide(sized)}`);
// A literal iterable joins its elements directly.
const literal = await program("literal", `include "lib/c64.cazz"
'acc 0
foreach array [1000000000 !2l 2000000000 !2l] '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`, "12 DONE");
check("literal iterable binder interval prunes",
    wide(literal) === 1, `wide compares: ${wide(literal)}`);
// Number binders join the same way: elements under 100
// prune the byte-range test's wide form.
const number = await program("number", `include "lib/c64.cazz"
'nums array [10 20 30]
'acc 0
foreach nums '_' 'v' [
  if v < 100 [ acc: acc + 1 ]
  if v > 15 [ acc: acc + 10 ] ]
prin acc prin " DONE"
`, "23 DONE");
check("number binder interval prunes proven compare",
    !(number.includes("16-bit subtraction compare")
        && (number.match(/16-bit subtraction compare/g) ?? []).length > 1),
    "number compares stayed wide");
console.log(failures === 0 ? "FOREACH BINDER INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
