// Materialised signed relational booleans against a
// struct field read the field directly: the sign bias
// stages in the accumulator and a scratch byte, never
// writing the field or a slot. Field against literal,
// field against field, scalar against field and field
// against scalar, values crossing zero both ways.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/field_signed_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-field-signed-" });
const sourcePath = `${dir}/fieldsignedprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['pos Number 'vel SNumber 'life Byte]
'check :['e Ent 'f Ent 'acc 0 'b false 'n -10 !sn
  loop 'i' 100 '[
    b: e -> vel < 0 !sn
    if b [ acc: acc + 1 ]
    b: e -> vel < f -> vel
    if b [ acc: acc + 2 ]
    b: n < e -> vel
    if b [ acc: acc + 4 ]
    b: e -> vel >= n
    if b [ acc: acc + 8 ]
    if e -> vel < f -> vel [ acc: acc + 16 ]
    e -> vel: e -> vel + 1 !sn
    f -> vel: f -> vel - 1 !sn ]
  acc]
'ent new Ent ['pos 50 'vel -50 !sn 'life 7 !<]
'foe new Ent ['pos 50 'vel 50 !sn 'life 7 !<]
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
check("sim result", sim.stdout.includes("1666 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("signed field against literal direct",
    /signed three-way compare R0 against #0, select lt\n\tLDY #3\n\tLDA \(\d+\),Y\n\tEOR #\$80/.test(asm));
check("signed field against field staged bias",
    /signed three-way compare R0 against \(\d+\),Y, select lt\n\tLDY #3\n\tLDA \(\d+\),Y\n\tEOR #\$80\n\tSTA R1/.test(asm));
check("signed scalar against field direct",
    /signed three-way compare R0 against \(\d+\),Y, select lt/.test(asm));
check("signed field against scalar direct",
    /signed three-way compare R0 against \d+, select gteq\n\tLDA \d+\n\tEOR #\$80\n\tSTA R1\n\tLDY #3\n\tLDA \(\d+\),Y\n\tEOR #\$80\n\tCMP R1/.test(asm));
check("signed branch field against field",
    /signed subtraction compare \(\d+\),Y against \(\d+\),Y, branch on lt/.test(asm));
console.log(failures === 0 ? "FIELD SIGNED ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
