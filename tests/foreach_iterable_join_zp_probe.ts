// Foreach binder intervals join either/call/at
// iterables: an either joins both branches, a call
// joins every exit expression of the callee (with
// parameters replaced by the call arguments), and an
// at selecting an inner array joins the element arrays
// the outer array can hold when a literal index is
// proven inside the outer known length. An either
// branch nobody proved, and an at index past the known
// length (at has no bounds check), leave the binder
// unknown. Byte binders over an either join the same
// way. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/foreach_iterable_join_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-foreachjoin-" });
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
    // Returning a pair is a declared zp fallback today,
    // unrelated to the interval join under test.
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
'b array [3000000000 !2l]
'flag [peek 49152] = 0 !<`;
// Either joins both branches: every element under 1e10
// prunes the first compare, the second stays live.
const either = await program("either",
    scan(small, "either flag [a] [b]"), "12 DONE");
check("either iterable binder interval prunes",
    wide(either) === 1, `wide compares: ${wide(either)}`);
// One unproven branch (sized allocation) unproves the
// whole either join.
const eitherSized = await program("either-sized",
    scan(`${small}
'c array 1 2Long
change c 0 1000000000 !2l`, "either flag [a] [c]"), "12 DONE");
check("either with sized branch proves nothing",
    wide(eitherSized) === 2, `wide compares: ${wide(eitherSized)}`);
// A call joins the callee exits: early return and last
// expression, here an either of two tracked arrays.
const call = await program("call",
    scan(`${small}
'pick :['f Bool if f [return a] b]`, "pick flag"), "12 DONE", true);
check("call iterable binder interval prunes",
    wide(call) === 1, `wide compares: ${wide(call)}`);
// A call returning its parameter substitutes the
// argument array's element writes.
const callParam = await program("call-param",
    scan(`${small}
'id :['x array 2Long x]`, "id a"), "12 DONE", true);
check("call parameter substitution joins argument writes",
    wide(callParam) === 1, `wide compares: ${wide(callParam)}`);
// At selecting an inner array joins the inner array
// at the literal index inside the known outer
// length: only [3000000000] joins, so both compares
// prune (the index-precise element join landed
// after this expectation was written at wide 1).
const at = await program("at",
    scan(`'rows array [array [1000000000 !2l 2000000000 !2l] array [3000000000 !2l]]`,
        "rows at 1"), "11 DONE");
check("at iterable binder interval prunes",
    wide(at) === 0, `wide compares: ${wide(at)}`);
// An at index past the known outer length proves
// nothing: the pair read there is not an inner array
// anyone tracked. The simulator still runs it (the
// arena pair past rows happens to scan), so this case
// only checks the asm keeps both compares; use a
// guarded index expression instead for the sim run.
const atWide = await program("at-wide",
    scan(`'rows array [array [1000000000 !2l 2000000000 !2l] array [3000000000 !2l]]
'idx [peek 49152] !<`, "rows at idx"), "12 DONE");
check("at with unproven index proves nothing",
    wide(atWide) === 2, `wide compares: ${wide(atWide)}`);
// A callee that changes through its parameter
// poisons the argument array, reader or not.
const mutating = await program("mutating",
    scan(`${small}
'fill :['x array 2Long change x 0 1000000000 !2l x #]`, "either flag [a] [b]") +
    "", "12 DONE", true);
check("mutating callee pass keeps binder proven only if uncalled",
    wide(mutating) === 1, `wide compares: ${wide(mutating)}`);
const mutatingCalled = await program("mutating-called",
    scan(`${small}
'fill :['x array 2Long change x 0 1000000000 !2l x #]
'seen fill a`, "either flag [a] [b]"), "12 DONE");
// A direct change through the parameter propagates
// its write to the call-site argument
// (change_param_propagate probe): the small write
// joins the binder instead of poisoning it.
check("array passed to changing callee joins binder",
    wide(mutatingCalled) === 1, `wide compares: ${wide(mutatingCalled)}`);
// A returned parameter stored by the caller escapes:
// later writes through the alias reach the argument.
const escaped = await program("escaped",
    scan(`${small}
'id :['x array 2Long x]
'g id a`, "either flag [a] [b]"), "12 DONE", true);
check("returned parameter stored by caller poisons binder",
    wide(escaped) === 2, `wide compares: ${wide(escaped)}`);
// Byte binder over an either of byte arrays joins too.
const byteEither = await program("byte-either", `include "lib/c64.cazz"
'a array [10 !< 20 !<]
'b array [30 !<]
'flag [peek 49152] = 0 !<
'acc 0
foreach either flag [a] [b] '_' 'v' [
  if v < 100 [ acc: acc + 1 ]
  if v > 15 [ acc: acc + 10 ] ]
prin acc prin " DONE"
`, "12 DONE");
check("byte either binder interval prunes",
    (byteEither.match(/16-bit subtraction compare/g) ?? []).length <= 1,
    "byte compares stayed wide");
console.log(failures === 0 ? "FOREACH ITERABLE JOIN ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
