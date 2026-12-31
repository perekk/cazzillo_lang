// Three-way branch compare outcomes grouped by target:
// the fallthrough group last with no JMP, equal branching
// over the far trampoline on the CMP zero flag. Covers
// signed byte field relations, slot against immediate
// bound, and multiple-of-256, in lteq/gteq/lt/gt forms.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/threeway_branch_outcome_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-threeway-" });
const sourcePath = `${dir}/threewayprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['sb SByte 'pos Number]
'check :['e Ent 'acc 0 'n 5000
  loop 'i' 10 '[
    if e -> sb <= -60 !sb [ acc: acc + 1 ]
    if e -> sb >= -60 !sb [ acc: acc + 2 ]
    if n <= 8191 [ acc: acc + 4 ]
    if n >= 5120 [ acc: acc + 8 ]
    if n > 5120 [ acc: acc + 16 ]
    if n <= 5120 [ acc: acc + 32 ]
    e -> sb: e -> sb + 7 !sb
    n: n + 40 ]
  acc]
'ent new Ent ['sb -90 !sb 'pos 50]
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
// sb: -90,-83,-76,-69,-62,-55,...: <=-60 first 5,
// >=-60 last 5 (from -55). n: 5000..5360 step 40:
// <=8191 always 10, >=5120 from i=3 (5120) 7,
// >5120 from i=4 6, <=5120 i<=3 4.
// Total 5 + 10 + 40 + 56 + 96 + 128 = 335.
check("sim result", sim.stdout.includes("335 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
// The SByte field interval now routes both outcomes
// through the signed subtraction compare; the branch
// outcomes are still grouped with no equal trampoline.
check("signed byte branch outcomes present",
    (asm.match(/signed subtraction compare .* branch on/g) ?? []).length === 2);
check("no equal trampoline label left",
    !/zp_br_equal_\d+:/.test(asm));
console.log(failures === 0 ? "THREEWAY BRANCH OUTCOME ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
