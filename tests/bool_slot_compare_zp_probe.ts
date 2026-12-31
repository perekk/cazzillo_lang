// Bool slot assignment from a general comparison: the
// 0/1 select stores straight into the slot, no R0 round
// trip. Byte, Number field, signed and Long compares.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/bool_slot_compare_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-boolslot-" });
const sourcePath = `${dir}/boolslotprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['pos Number 'vel SNumber 'big Long]
'check :['e Ent 'acc 0 'b false 'n 60 'lg 70000 !l
  loop 'i' 10 '[
    b: n < 100
    if b [ acc: acc + 1 ]
    b: e -> pos >= 55
    if b [ acc: acc + 2 ]
    b: e -> vel < 0 !sn
    if b [ acc: acc + 4 ]
    b: e -> big > lg
    if b [ acc: acc + 8 ]
    e -> pos: e -> pos + 1
    e -> big: e -> big + 1 !l ]
  acc]
'ent new Ent ['pos 50 'vel -50 !sn 'big 69995 !l]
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
check("sim result", sim.stdout.includes("92 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
const direct = asm.match(/assignment to b from a comparison select straight into its slot/g) ?? [];
check("four direct bool slot selects", direct.length === 4, `${direct.length}`);
check("compact grouped select, no outcome JMP",
    /zp_cmp_equal_\d+:\nzp_cmp_greater_\d+:\n\tLDA #0\n\tBEQ zp_cmp_done_\d+\nzp_cmp_less_\d+:\n\tLDA #1/.test(asm)
    && !/JMP zp_cmp_done/.test(asm));
check("no R0 store after select into slot",
    !/select (lt|gteq|gt)\n(?:.*\n)*?\tSTA R0\n\t; zp: store R0 into variable b/.test(asm));
console.log(failures === 0 ? "BOOL SLOT COMPARE ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
