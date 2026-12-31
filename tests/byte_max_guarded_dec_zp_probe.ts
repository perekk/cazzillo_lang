// Byte maximum under a guarded dec, the mirror of
// the guarded inc byte maximum: dec under b >= 10
// cannot wrap (the result stays at or above 9), and
// a guarded self-minus b: b - 5 under b > 10 cannot
// either, so the byte maximum stays with the other
// writes instead of widening to 255. A dec under
// b >= 0 wraps from 0 to 255 and keeps the maximum
// at 255. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/byte_max_guarded_dec_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-bytemaxdec-" });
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
// Non-strict lower guard with bound at least 1.
const decGe = await program("dec-ge", `${setup}while n < 30 [
  if b >= 10 [ dec b ]
  inc n ]
${tail}`, "100 DONE");
check("dec under b >= 10 keeps byte maximum",
    !decGe.includes("on offset carry"),
    "byte index kept the page-carry form");
// Guarded self-minus assignment form.
const selfMinus = await program("self-minus", `${setup}while n < 30 [
  if b > 10 [ b: b - 5 ]
  inc n ]
${tail}`, "100 DONE");
check("guarded self-minus keeps byte maximum",
    !selfMinus.includes("on offset carry"),
    "byte index kept the page-carry form");
// Dec under b >= 0 wraps: maximum 255, compare live.
const wrap = await program("wrap", `${setup}while n < 3 [
  if b >= 0 [ dec b ]
  inc n ]
'acc 0
if b > 200 [ acc: acc + 100 ]
if b > 5 [ acc: acc + 1 ]
prin acc prin " DONE"
`, "101 DONE");
check("dec under b >= 0 keeps maximum at 255",
    wrap.includes("against #200"),
    "b > 200 compare was pruned after wrapping dec");
console.log(failures === 0 ? "BYTE MAX GUARDED DEC ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
