// Change through an at-selected inner array at an
// index whose whole-program scalar interval proves
// it inside the known length (assignments join below
// the length, a parameter whose call sites all pass
// small indices, a variable guard bound whose
// interval proves small) records its element write
// under every inner array instead of poisoning
// every array: the deferred resolution runs a
// second pass after the scalar fixpoint, before the
// array consumers seed. An interval reaching the
// length, a bare Byte parameter (its seeded maximum
// reads zero before the fixpoint), and an index
// read from a foreach binder over the very array
// being changed (the binder interval does not yet
// include the held write) prove nothing. Simulator
// and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/change_at_interval_index_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-changeatinterval-" });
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
const interval = await program("interval",
    body(`${rows}\n'i 0\nif 1 < 2 [ i: 1 ]\nchange [rows at i] 0 1200000000 !2l`,
        "inner"), "12 DONE");
check("small change at interval index joins inner binder",
    wide(interval) === 1, `wide compares: ${wide(interval)}`);
const intervalOther = await program("interval-other",
    body(`${rows}\n'i 0\nif 1 < 2 [ i: 1 ]\nchange [rows at i] 0 1200000000 !2l`,
        "other"), "12 DONE");
check("small change at interval index joins other binder",
    wide(intervalOther) === 1, `wide compares: ${wide(intervalOther)}`);
const paramInterval = await program("param-interval",
    body(`${rows}\n'f :['i Number change [rows at i] 0 1200000000 !2l]\nf 1\nf 0`,
        "inner"), "12 DONE");
check("small change at param interval index joins inner binder",
    wide(paramInterval) === 1, `wide compares: ${wide(paramInterval)}`);
const varGuard = await program("var-guard",
    body(`${rows}\n'lim 2\n'f :['i Number while i < lim [ change [rows at i] 0 1200000000 !2l inc i ]]\nf 1`,
        "inner"), "12 DONE");
check("small change at variable guard index joins inner binder",
    wide(varGuard) === 1, `wide compares: ${wide(varGuard)}`);
const intervalWide = await program("interval-wide",
    body(`${rows}\n'i 0\nif 1 < 2 [ i: 1 ]\nif 2 < 3 [ i: 2 ]\nchange [rows at [i band 1]] 0 1200000000 !2l`,
        "inner"), "12 DONE");
check("band index still joins inner binder",
    wide(intervalWide) === 1, `wide compares: ${wide(intervalWide)}`);
const intervalTooWide = await program("interval-too-wide",
    body(`${rows}\n'f :['c Number 'i 0 if c = 1 [ i: 2 ] if c = 0 [ change [rows at i] 0 1200000000 !2l ]]\nf 0`,
        "inner"), "12 DONE");
check("param interval reaching past length proves nothing",
    wide(intervalTooWide) === 2, `wide compares: ${wide(intervalTooWide)}`);
const byteParam = await program("byte-param",
    body(`'idx byte-array [1]\n${rows}\n'f :['i Byte change [rows at i] 0 1200000000 !2l]\nforeach idx '_' 'b' [ f b ]`,
        "inner"), "12 DONE");
check("binder-fed Byte parameter index proves nothing",
    wide(byteParam) === 2, `wide compares: ${wide(byteParam)}`);
const binderIndex = await program("binder-index", `include "lib/c64.cazz"
'idx byte-array [0 1]
${rows}
foreach idx '_' 'i' [ change [rows at i] 0 1200000000 !2l ]
'acc 0
foreach inner '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`, "12 DONE");
check("binder index change joins inner binder",
    wide(binderIndex) === 1, `wide compares: ${wide(binderIndex)}`);
console.log(failures === 0 ? "CHANGE AT INTERVAL INDEX ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures !== 0) Deno.exit(1);
