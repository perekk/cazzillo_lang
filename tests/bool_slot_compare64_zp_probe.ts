// Bool slot from a 64-bit comparison: the compact select
// stores straight into the bool slot. Before this, the
// assignment passed boolDest down but the 64-bit compare
// ignored it and stored the select into R0, leaving the
// bool slot stale. The 2Long cast-to-bool assignment
// takes the same direct store. Simulator and C64 zp
// agree, zero fallback.
// Run: deno run --allow-all tests/bool_slot_compare64_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-boolslot64-" });
const sourcePath = `${dir}/boolslot64probe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
'check :['acc 0 'b false 'q 5000000000 !2l 'r 4000000000 !2l 'z 0 !2l
  loop 'i' 10 '[
    b: q > r
    if b [ acc: acc + 1 ]
    b: q < r
    if b [ acc: acc + 2 ]
    b: q !bool
    if b [ acc: acc + 4 ]
    b: z !bool
    if b [ acc: acc + 8 ] ]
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
// Per iteration: q > r and q !bool hold, q < r and z !bool
// do not: 1 + 4 = 5, ten iterations = 50.
check("sim result", sim.stdout.includes("50 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback",
    (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("64-bit compare select never stores into R0",
    !/zp64_cmp_done_\d+:\n\tSTA R0/.test(asm), asm);
const slot = asm.match(/assignment to b from a comparison select straight into its slot at (\d+)/)?.[1];
check("bool slot address found", slot !== undefined, asm);
check("64-bit compare select stores into bool slot",
    slot !== undefined
        && new RegExp(`zp64_cmp_done_\\d+:\\n\\tSTA ${slot}\\b`).test(asm), asm);
check("2long cast bool stores into bool slot",
    slot !== undefined
        && new RegExp(`zp64_bool_zero_\\d+:\\n\\tSTA ${slot}\\b`).test(asm), asm);
console.log(failures === 0 ? "BOOL SLOT COMPARE64 ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
