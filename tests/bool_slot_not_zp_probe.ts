// Bool slot assignment from not (postfix !): the negated
// condition branches with swapped labels and the 0/1
// select stores straight into the slot, no R0
// materialisation. Covers not of a comparison, not of
// the slot itself, not of an and, not of a struct field.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/bool_slot_not_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-boolnot-" });
const sourcePath = `${dir}/boolnotprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['alive Bool 'pos Number]
'check :['e Ent 'acc 0 'b true 'n 60 'm 3
  loop 'i' 10 '[
    b: [n < 100] !
    if b [ acc: acc + 1 ]
    b: b !
    if b [ acc: acc + 2 ]
    b: [n > 50 and m > 1] !
    if b [ acc: acc + 4 ]
    b: e -> alive !
    if b [ acc: acc + 8 ]
    m: m + 1
    n: n + 7 ]
  acc]
'ent new Ent ['alive true 'pos 50]
prin check ent prin " DONE"
`);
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
const sim = await runCli(["sim", sourcePath, "--quiet"]);
check("sim succeeds", sim.success, sim.stderr);
// Per iteration n=60+7i, m=3+i: not(n<100) true i>=6
// (n>=102) = 4; b! flips it, true i<6 = 6;
// not(n>50 and m>1) always false (both always true);
// not alive always false. Total 4 + 12 = 16.
check("sim result", sim.stdout.includes("16 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
const selects = asm.match(/assignment to b from a not select straight into its slot/g) ?? [];
check("four direct bool slot not selects", selects.length === 4, `${selects.length}`);
check("no short-circuit R0 materialisation for b",
    !/short-circuit (and|or) into R0/.test(asm));
console.log(failures === 0 ? "BOOL SLOT NOT ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
