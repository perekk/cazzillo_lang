// At over an either or call whose branches hold
// arrays of different lengths joins only the element
// at the proven index of each branch, not every
// inner array either branch holds: a huge element in
// another position no longer widens the binder. An
// index past the shorter branch still proves
// nothing, at has no bounds check.
// Simulator and C64 zp agree, zero fallback apart
// from the declared pair-return form.
// Run: deno run --allow-all tests/at_either_lengths_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-ateither-" });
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
const rows = `'rowsa array [array [20000000000 !2l] array [1000000000 !2l 2000000000 !2l]]
'rowsb array [array [20000000000 !2l] array [3000000000 !2l] array [1000000000 !2l]]`;
// Either of different lengths at index 1: only the
// second elements join, the huge first ones do not.
const eitherAt = await program("either-at",
    scan(`${rows}
'flag [peek 49152] !n = 0`,
        "[either flag [rowsa] [rowsb]] at 1"), "12 DONE", true);
check("either lengths at index joins only that element",
    wide(eitherAt) === 1, `wide compares: ${wide(eitherAt)}`);
// Call exits of different lengths, same precision.
const callAt = await program("call-at",
    scan(`${rows}
'pickrows :['n Number either n = 0 [rowsa] [rowsb]]`,
        "[pickrows 1] at 1"), "11 DONE", true);
check("call lengths at index joins only that element",
    wide(callAt) === 1, `wide compares: ${wide(callAt)}`);
// Index past the shorter branch proves nothing even
// when the longer branch element is small.
const pastShort = await program("past-short",
    scan(`${rows}
'flag [peek 49152] !n > 0`,
        "[either flag [rowsa] [rowsb]] at 2"), "1 DONE", true);
check("index past shorter branch proves nothing",
    wide(pastShort) === 2, `wide compares: ${wide(pastShort)}`);
console.log(failures === 0 ? "AT EITHER LENGTHS ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
