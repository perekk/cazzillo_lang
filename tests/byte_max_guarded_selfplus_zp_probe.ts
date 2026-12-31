// Byte maximum under a guarded self-plus assignment,
// the mirror of the guarded inc byte maximum: b: b + 5
// under b < 100 lands at most at 104 and cannot wrap,
// so the byte maximum stays bounded instead of the
// self-referential expression widening it to 255. A
// guard past 127 keeps the page-carry form, and an
// unguarded self-plus wraps and keeps 255. Simulator
// and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/byte_max_guarded_selfplus_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-bytemaxplus-" });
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
const setup = `include "lib/c64.cazz"
'arr array [10 20 30 40 50 60 70 80 90 100 110 120]
'b [[peek 49152] !< band 100]
'n 0
`;
const tail = `'acc 0
'i 0
while i < 10 [
  acc: acc + [arr at b]
  inc i ]
prin acc prin " DONE"
`;
// Strict guard: result at most bound - 1 + step.
const strict = await program("strict", `${setup}while n < 30 [
  if b < 100 [ b: b + 5 ]
  inc n ]
${tail}`, "0 DONE");
check("guarded self-plus keeps byte maximum",
    !strict.includes("on offset carry"),
    "byte index kept the page-carry form");
// Non-strict guard under while.
const nonStrict = await program("non-strict", `${setup}while b <= 90 [
  b: b + 5 ]
${tail}`, "0 DONE");
check("while-guarded self-plus keeps byte maximum",
    !nonStrict.includes("on offset carry"),
    "byte index kept the page-carry form");
// Guard past 127: maximum over 127, page carry stays.
const wide = await program("wide", `${setup}while n < 30 [
  if b < 200 [ b: b + 5 ]
  inc n ]
${tail}`, "0 DONE");
check("self-plus guard past 127 keeps page carry",
    wide.includes("on offset carry"),
    "byte index lost the page-carry form");
// Unguarded self-plus wraps: maximum 255.
const wrap = await program("wrap", `${setup}while n < 3 [
  b: b + 5
  inc n ]
'acc 0
if b > 200 [ acc: acc + 100 ]
if b > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "1 DONE");
check("unguarded self-plus keeps maximum at 255",
    wrap.includes("against #200"),
    "b > 200 compare was pruned after unguarded self-plus");
console.log(failures === 0 ? "BYTE MAX GUARDED SELFPLUS ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
