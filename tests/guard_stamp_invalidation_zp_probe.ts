// A guard stamp (while i < 2) proves reads in the
// body only until something may assign the guarded
// variable: an assignment inside an if/either branch
// (the branch copy of the guard map used to keep the
// stamp alive after the branch), a call whose callee
// assigns the global or the captured variable, and a
// poke/asm all kill it, so the wider test after them
// keeps its compare. A call that assigns nothing the
// guard names keeps the stamp and the test prunes.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/guard_stamp_invalidation_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-stampinv-" });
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
const cmp10 = (asm: string) => (asm.match(/CMP #10/g) ?? []).length;
// Assignment inside an if branch: after the branch i
// may be 100, the i < 10 test must compare.
const branch = await program("branch-assign", `include "lib/c64.cazz"
'acc 0
'f :['i Number 'c Number while i < 2 [ if c = 1 [ i: 100 ] if i < 10 [ acc: acc + 1 ] i: 5 ] ]
f 1 1
f 5000 0
prin acc prin " DONE"
`, "0 DONE");
check("branch assignment kills stamp", cmp10(branch) === 1,
    `CMP #10: ${cmp10(branch)}`);
// Either branch assignment in a statement either.
const eitherBranch = await program("either-assign", `include "lib/c64.cazz"
'acc 0
'f :['i Number 'c Number while i < 2 [ either c = 1 [ i: 100 ] [ i: 5 ] if i < 10 [ acc: acc + 1 ] i: 5 ] ]
f 1 1
f 5000 0
prin acc prin " DONE"
`, "0 DONE");
check("either branch assignment kills stamp", cmp10(eitherBranch) === 1,
    `CMP #10: ${cmp10(eitherBranch)}`);
// Call assigning the guarded global.
const callGlobal = await program("call-global", `include "lib/c64.cazz"
'acc 0 'i 1
'bump :[ i: 100 ]
while i < 2 [ bump if i < 10 [ acc: acc + 1 ] i: 5 ]
prin acc prin " DONE"
`, "0 DONE");
check("call assigning global kills stamp", cmp10(callGlobal) === 1,
    `CMP #10: ${cmp10(callGlobal)}`);
// Call assigning the captured parameter.
const callCaptured = await program("call-captured", `include "lib/c64.cazz"
'acc 0
'f :['i Number 'bump :[ i: 100 ] while i < 2 [ bump if i < 10 [ acc: acc + 1 ] i: 5 ] ]
f 1
prin acc prin " DONE"
`, "0 DONE");
check("call assigning captured kills stamp", cmp10(callCaptured) === 1,
    `CMP #10: ${cmp10(callCaptured)}`);
// Transitive call assigning the global.
const callTransitive = await program("call-transitive", `include "lib/c64.cazz"
'acc 0 'i 1
'bump :[ i: 100 ]
'wrap :[ bump ]
while i < 2 [ wrap if i < 10 [ acc: acc + 1 ] i: 5 ]
prin acc prin " DONE"
`, "0 DONE");
check("transitive call kills stamp", cmp10(callTransitive) === 1,
    `CMP #10: ${cmp10(callTransitive)}`);
// A call assigning something else keeps the stamp:
// the wider test prunes.
const callClean = await program("call-clean", `include "lib/c64.cazz"
'acc 0 'other 0
'bump :[ other: 100 ]
'f :['i Number while i < 2 [ bump if i < 10 [ acc: acc + 1 ] inc i ] ]
f 1
f 5000
prin acc prin " DONE"
`, "1 DONE");
check("clean call keeps stamp", cmp10(callClean) === 0,
    `CMP #10: ${cmp10(callClean)}`);
// No assignment at all: stamp prunes as before.
const clean = await program("clean", `include "lib/c64.cazz"
'acc 0
'f :['i Number while i < 2 [ if i < 10 [ acc: acc + 1 ] inc i ] ]
f 1
f 5000
prin acc prin " DONE"
`, "1 DONE");
check("clean guard stamp prunes", cmp10(clean) === 0,
    `CMP #10: ${cmp10(clean)}`);
console.log(failures === 0 ? "GUARD STAMP INVALIDATION ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures !== 0) Deno.exit(1);
