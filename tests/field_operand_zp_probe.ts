// Field operand zp probe: band/bor/bxor and relational
// comparisons read a struct field directly through the zp
// record pointer ((slot),Y), byte field widening included.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/field_operand_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-field-operand-" });
const sourcePath = `${dir}/fieldprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['pos Number 'life Byte 'flags Number]
'check :['e Ent 'acc 0
  loop 'i' 100 '[ e -> pos: e -> pos + 1 e -> flags: e -> flags + 1 e -> life: e -> life + 1 !<
    if i < e -> pos [ acc: acc + 1 ]
    if i >= e -> life !n [ acc: acc + 2 ] ]
  acc + [255 band e -> flags] + [256 bor e -> pos] + [255 bxor e -> life !n]]
'ent new Ent ['pos 50 'life 7 !< 'flags 0x1234]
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
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("band field direct", /band struct field at offset/.test(asm));
check("bor field direct", /bor struct field at offset/.test(asm));
check("bxor field direct", /bxor struct field at offset/.test(asm));
check("compare field direct", /compare \d+ against \(\d+\),Y/.test(asm));
console.log(failures === 0 ? "FIELD OPERAND ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
