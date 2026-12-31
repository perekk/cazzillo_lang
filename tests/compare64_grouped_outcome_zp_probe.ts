// 2Long/S2Long compare outcomes grouped by target: the
// bool select is the compact grouped form (one load per
// value, no LDA/JMP trampoline per outcome) and branch
// outcomes sharing a target share one JMP, with every
// fallthrough-target outcome falling through. Eq, lt and
// gteq branch forms plus a signed bool select.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/compare64_grouped_outcome_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-cmp64grp-" });
const sourcePath = `${dir}/cmp64grpprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
'check :['acc 0 !l 'b true 'huge 5000000000 !2l 'huge2 6000000000 !2l 'sh 0 !s2l 'zero64 0 !s2l
  sh: [0 !2l - 5000000000 !2l] !s2l
  loop 'i' 6 '[
    either huge = huge2 [acc: acc + 512 !l] [acc: acc + 1024 !l]
    b: huge < huge2
    if b [ acc: acc + 2048 !l ]
    either huge >= huge2 [acc: acc + 4096 !l] [acc: acc + 8192 !l]
    b: sh < zero64
    either b [acc: acc + 16384 !l] [acc: acc + 32768 !l]
    huge: huge + 200000000 !2l
    sh: sh + 2000000000 !2l ]
  acc]
prin check prin " DONE"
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
// Python oracle: huge crosses huge2 at i=5, sh crosses 0
// at i=3; per-iteration picks sum to 208384.
check("sim result", sim.stdout.includes("208384 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
// Grouped bool select: equal and greater labels share
// one load for the lt select, no per-outcome trampoline.
check("lt select groups equal/greater on one load",
    /zp64_cmp_equal_\d+:\nzp64_cmp_greater_\d+:\n\tLDA #0/.test(asm));
check("no LDA/JMP outcome trampolines",
    !/LDA #[01]\n\tJMP zp64_cmp_done/.test(asm));
console.log(failures === 0 ? "COMPARE64 GROUPED OUTCOME ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
