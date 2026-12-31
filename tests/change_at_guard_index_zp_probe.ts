// Change through an at-selected inner array at a
// guard-stamped index (while i < 2, if i < 2, a
// signed index stamped at or above zero, a field
// index under its guard) records its element write
// under every inner array the index can reach,
// instead of poisoning every array: the early guard
// stamp runs ahead of the deferred change
// resolution and the index prover reads the stamp.
// A guard wider than the length, an assignment in a
// branch before the change, and a call assigning
// the index variable all prove nothing. The same
// stamped join serves a foreach over the at-selected
// inner array. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/change_at_guard_index_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-changeatguard-" });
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
const rows = `'inner array [1000000000 !2l 2000000000 !2l]
'other array [1100000000 !2l 2100000000 !2l]
'rows array [inner other]`;
const guardWhile = await program("guard-while",
    body(`${rows}\n'i 1\nwhile i < 2 [ change [rows at i] 0 1200000000 !2l inc i ]`,
        "inner"), "12 DONE");
check("small change at guard index joins inner binder",
    wide(guardWhile) === 1, `wide compares: ${wide(guardWhile)}`);
const guardWhileOther = await program("guard-while-other",
    body(`${rows}\n'i 1\nwhile i < 2 [ change [rows at i] 0 1200000000 !2l inc i ]`,
        "other"), "12 DONE");
check("small change at guard index joins other binder",
    wide(guardWhileOther) === 1, `wide compares: ${wide(guardWhileOther)}`);
const guardBig = await program("guard-big",
    body(`${rows}\n'i 1\nwhile i < 2 [ change [rows at i] 0 20000000000 !2l inc i ]`,
        "inner"), "12 DONE");
check("big change at guard index widens inner binder",
    wide(guardBig) === 2, `wide compares: ${wide(guardBig)}`);
const guardIf = await program("guard-if",
    body(`${rows}\n'f :['i Number if i < 2 [ change [rows at i] 0 1200000000 !2l ]]\nf 1`,
        "inner"), "12 DONE");
check("small change at if guard index joins inner binder",
    wide(guardIf) === 1, `wide compares: ${wide(guardIf)}`);
const guardSigned = await program("guard-signed",
    body(`${rows}\n'f :['i SNumber if [i >= 0] and [i < 2] [ change [rows at i] 0 1200000000 !2l ]]\nf 1`,
        "inner"), "12 DONE");
check("small change at signed guard index joins inner binder",
    wide(guardSigned) === 1, `wide compares: ${wide(guardSigned)}`);
const guardField = await program("guard-field",
    body(`struct Ent ['pos 0]\n${rows}\n'e new Ent ['pos 1]\nwhile e -> pos < 2 [ change [rows at e -> pos] 0 1200000000 !2l inc e -> pos ]`,
        "inner"), "12 DONE");
check("small change at field guard index joins inner binder",
    wide(guardField) === 1, `wide compares: ${wide(guardField)}`);
const guardWide = await program("guard-too-wide",
    body(`${rows}\n'i 1\nwhile i < 3 [ change [rows at i] 0 1200000000 !2l inc i ]`,
        "inner"), "12 DONE");
check("change at guard wider than length proves nothing",
    wide(guardWide) === 2, `wide compares: ${wide(guardWide)}`);
const branchAssign = await program("branch-assign",
    body(`${rows}\n'f :['i Number 'c Number while i < 2 [ if c = 1 [ i: 100 ] change [rows at i] 0 1200000000 !2l i: 5 ]]\nf 1 0`,
        "inner"), "12 DONE");
check("branch assignment before change proves nothing",
    wide(branchAssign) === 2, `wide compares: ${wide(branchAssign)}`);
const callAssign = await program("call-assign",
    body(`${rows}\n'i 1\n'bump :[ i: 1 ]\nwhile i < 2 [ bump change [rows at i] 0 1200000000 !2l i: 5 ]`,
        "inner"), "12 DONE");
check("call assigning index before change proves nothing",
    wide(callAssign) === 2, `wide compares: ${wide(callAssign)}`);
const readSide = await program("foreach-at-guard", `include "lib/c64.cazz"
${rows}
'i 1 'acc 0
while i < 2 [ foreach [rows at i] '_' 'v' [ if v < 10000000000 !2l [ acc: acc + 1 ] if v > 1500000000 !2l [ acc: acc + 10 ] ] inc i ]
prin acc prin " DONE"
`, "12 DONE");
check("foreach over at guard index joins both inners",
    wide(readSide) === 1, `wide compares: ${wide(readSide)}`);
console.log(failures === 0 ? "CHANGE AT GUARD INDEX ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures !== 0) Deno.exit(1);
