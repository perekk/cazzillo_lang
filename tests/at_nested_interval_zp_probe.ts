// At reads join the element interval when the base
// is a call, a nested at, or an either mixing them:
// the analysis joins element writes through the same
// iterable machinery foreach binders use, recursion
// included, and the read proves when the index sits
// inside the joined known length. An unproven index
// and a sized-allocation base prove nothing.
// Simulator and C64 zp agree, zero fallback apart
// from the declared pair-return form.
// Run: deno run --allow-all tests/at_nested_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-atnested-" });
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
const read = (setup: string, expr: string) => `include "lib/c64.cazz"
${setup}
'acc 0
'v ${expr}
if v < 10000000000 !2l [ acc: acc + 1 ]
if v > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`;
const small = `'nums array [1000000000 !2l 2000000000 !2l 3000000000 !2l]
'other array [500000000 !2l]
'flag [peek 49152] = 0 !<`;
// Call base joins the callee exits.
const call = await program("call",
    read(`${small}
'pick :['f Bool if f [return nums] other]`, "[pick flag] at 0"),
    "1 DONE", true);
check("call base at element interval prunes",
    wide(call) === 1, `wide compares: ${wide(call)}`);
// Nested at base joins the inner arrays.
const nested = await program("nested",
    read(`'rows array [array [1000000000 !2l 2000000000 !2l] array [3000000000 !2l]]`,
        "[rows at 1] at 0"), "11 DONE");
// Index 1 selects only the [3000000000] inner
// array, so both compares prove and no wide
// compare remains.
check("nested at base element interval prunes",
    wide(nested) === 0, `wide compares: ${wide(nested)}`);
// Either mixing a call branch and a word branch.
const either = await program("either",
    read(`${small}
'pick :['f Bool if f [return nums] other]`,
        "[either flag [pick flag] [other]] at 0"), "1 DONE", true);
check("either call/word base at interval prunes",
    wide(either) === 1, `wide compares: ${wide(either)}`);
// Recursive call base joins its base exit.
const recursive = await program("recursive",
    read(`${small}
'pick :['n Number if n = 0 [return nums] pick n - 1]`,
        "[pick 2] at 1"), "11 DONE", true);
check("recursive call base at interval prunes",
    wide(recursive) === 1, `wide compares: ${wide(recursive)}`);
// Guarded index over a call base.
const guarded = await program("guarded", `include "lib/c64.cazz"
${small}
'pick :['f Bool if f [return nums] other]
'acc 0
'i 0
while i < 1 [
  'v [pick flag] at i
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ]
  inc i ]
prin acc prin " DONE"
`, "1 DONE", true);
check("guarded index call base at interval prunes",
    wide(guarded) === 1, `wide compares: ${wide(guarded)}`);
// Unproven index over a call base proves nothing.
const unproven = await program("unproven",
    read(`${small}
'pick :['f Bool if f [return nums] other]
'idx [peek 49152] !<`, "[pick flag] at idx"), "1 DONE", true);
check("unproven index call base proves nothing",
    wide(unproven) === 2, `wide compares: ${wide(unproven)}`);
// Sized allocation behind a call proves nothing.
const sized = await program("sized",
    read(`${small}
'c array 1 2Long
change c 0 1000000000 !2l
'pick :['f Bool if f [return c] other]`, "[pick flag] at 0"),
    "1 DONE", true);
check("sized call base proves nothing",
    wide(sized) === 2, `wide compares: ${wide(sized)}`);
console.log(failures === 0 ? "AT NESTED INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
