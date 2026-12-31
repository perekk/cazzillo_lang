// Bool slot assignment from and/or/either: the condition
// branches short-circuiting and the 0/1 select stores
// straight into the slot, no R0 materialisation. Either
// recurses into its bool branches. The slot may itself be
// an operand. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/bool_slot_logic_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-boollogic-" });
const sourcePath = `${dir}/boollogicprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['alive Bool 'pos Number]
'check :['e Ent 'acc 0 'b true 'n 60 'm 3
  loop 'i' 10 '[
    b: [n < 100 and m > 1]
    if b [ acc: acc + 1 ]
    b: [n > 100 or m = 3]
    if b [ acc: acc + 2 ]
    b: either n < 100 [m > 1] [m > 5]
    if b [ acc: acc + 4 ]
    b: [b and e -> alive]
    if b [ acc: acc + 8 ]
    b: either e -> alive [n < 90 and m < 20] [false]
    if b [ acc: acc + 16 ]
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
// Per iteration n=60+7i, m=3+i: and true i<6 (n<100, m>1
// always) = 6; or m=3 only i=0 plus n>100 i>=6 = 5;
// either m>1 i<6, m>5 i>=6 (m>=9) = 10; b and alive
// keeps previous b (either result, always true) = 10;
// either alive branch n<90 and m<20: i<5 (n=60..88) = 5.
// Total 6 + 10 + 40 + 80 + 80 = 216.
check("sim result", sim.stdout.includes("216 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
const selects = asm.match(/assignment to b from a (and|or|either) select straight into its slot/g) ?? [];
check("five direct bool slot logic selects", selects.length === 5, `${selects.length}`);
check("no short-circuit R0 materialisation for b",
    !/short-circuit (and|or) into R0/.test(asm));
check("no value either into R0 for b",
    !/value either into R0/.test(asm));
console.log(failures === 0 ? "BOOL SLOT LOGIC ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
