// Field against field compares read both sides directly
// through their own (pointer),Y, Y reloading per byte:
// branch equality, byte equality, relations both
// subtraction directions, materialised booleans, and the
// aliased same-record case. Simulator and C64 zp agree,
// zero classic fallback.
// Run: deno run --allow-all tests/field_field_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-field-field-" });
const sourcePath = `${dir}/fieldfieldprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['pos Number 'life Byte 'alive Bool]
'check :['e Ent 'f Ent 'acc 0 'b false
  loop 'i' 100 '[
    if e -> pos = f -> pos [ acc: acc + 1 ]
    if e -> life = f -> life [ acc: acc + 2 ]
    if e -> pos < f -> pos [ acc: acc + 4 ]
    if e -> pos <= f -> pos [ acc: acc + 64 ]
    if e -> pos >= f -> pos [ acc: acc + 128 ]
    if e -> pos = e -> pos [ acc: acc + 32 ]
    b: e -> pos = f -> pos
    if b [ acc: acc + 8 ]
    b: e -> pos < f -> pos
    if b [ acc: acc + 16 ]
    e -> pos: e -> pos + 1
    f -> pos: f -> pos + 2 ]
  acc]
'ent new Ent ['pos 50 'life 7 !< 'alive true]
'foe new Ent ['pos 50 'life 7 !< 'alive true]
prin check ent foe prin " DONE"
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
check("sim result", sim.stdout.includes("11917 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("branch eq field against field",
    /three-way compare \(\d+\),Y against \(\d+\),Y, branch on eq/.test(asm));
// The life field interval is [7, 7] from both
// constructions and no write, so the byte equality is
// proven and pruned instead of compared.
check("branch byte eq field against field proven by field interval",
    !/\(byte operands\), branch on eq/.test(asm));
check("branch lt field against field",
    /subtraction compare \(\d+\),Y against \(\d+\),Y, branch on lt/.test(asm));
check("branch lteq swapped field against field",
    /subtraction compare \(\d+\),Y against \(\d+\),Y, branch on lteq/.test(asm));
check("materialised field against field reads left direct",
    /select eq\n\tLDY #1\n\tLDA \(\d+\),Y/.test(asm));
// The only field materialisations left are the two
// pos increments at the loop tail, not the compares.
check("field materialisation only in increments",
    (asm.match(/struct field pos at offset 0 through zp slot \d+ into R0/g) ?? []).length === 2);
console.log(failures === 0 ? "FIELD FIELD ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
