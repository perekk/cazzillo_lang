// Bool slot from a cast-to-bool at any width: the 0/1
// select stores straight into the bool slot, Long/SLong
// and the narrow widths alike, no STA R0 / LDA R0 /
// STA slot tail. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/bool_slot_castbool_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-boolslotcastbool-" });
const sourcePath = `${dir}/boolslotcastboolprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
'check :['acc 0 'b false 'q 3000000000 !l 'z 0 !l 's -5 !sl 'n 300 'm 0
  loop 'i' 10 '[
    b: q !bool
    if b [ acc: acc + 1 ]
    b: z !bool
    if b [ acc: acc + 2 ]
    b: s !bool
    if b [ acc: acc + 4 ]
    b: n !bool
    if b [ acc: acc + 8 ]
    b: m !bool
    if b [ acc: acc + 16 ] ]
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
// Per iteration q, s and n hold, z and m do not:
// 1 + 4 + 8 = 13, ten iterations = 130.
check("sim result", sim.stdout.includes("130 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback",
    (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
const slot = asm.match(/assignment to b from a comparison select straight into its slot at (\d+)/)?.[1];
check("bool slot address found", slot !== undefined, asm);
check("long cast bool stores into bool slot",
    slot !== undefined
        && new RegExp(`zp_long_bool_zero_\\d+:\\n\\tSTA ${slot}\\b`).test(asm), asm);
check("narrow cast bool stores into bool slot",
    slot !== undefined
        && new RegExp(`zp_bool_zero_\\d+:\\n\\tSTA ${slot}\\b`).test(asm), asm);
check("cast bool select never stores into R0",
    !/zp_(?:long_)?bool_zero_\d+:\n\tSTA R0/.test(asm), asm);
console.log(failures === 0 ? "BOOL SLOT CASTBOOL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
