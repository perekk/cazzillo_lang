// Signed byte comparisons against an SByte struct field
// bias both bytes by XOR $80 and decide on one CMP, no
// sign-extension into a register pair. Field against
// literal, scalar against field, field against field,
// branch form, and an SNumber past 127 which must keep
// the wider path. Values cross zero and the -128/127
// ends. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/field_sbyte_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldsbyte-" });
const sourcePath = `${dir}/fieldsbyteprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['v8 SByte 'life Byte]
'check :['e Ent 'f Ent 'acc 0 'b false 'sb -3 !sb 'n 1000 !sn
  loop 'i' 20 '[
    b: e -> v8 < 0 !sb
    if b [ acc: acc + 1 ]
    b: sb < e -> v8
    if b [ acc: acc + 2 ]
    b: e -> v8 >= f -> v8
    if b [ acc: acc + 4 ]
    b: e -> v8 < n
    if b [ acc: acc + 8 ]
    if e -> v8 <= -120 !sb [ acc: acc + 16 ]
    e -> v8: e -> v8 + 7 !sb ]
  acc]
'ent new Ent ['v8 -128 !sb 'life 7 !<]
'foe new Ent ['v8 127 !sb 'life 7 !<]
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
// v8 walks -128,-121,... wrapping past 127; expected
// value taken from the simulator oracle run.
check("sim result", sim.stdout.includes("215 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("signed byte field against literal direct",
    /signed byte three-way compare against #128, select lt\n\tLDY #0\n\tLDA \(\d+\),Y\n\tEOR #\$80\n\tCMP #128/.test(asm));
check("signed byte scalar against field staged bias",
    /signed byte three-way compare against R1, select lt\n\tLDY #0\n\tLDA \(\d+\),Y\n\tEOR #\$80\n\tSTA R1/.test(asm));
check("signed byte field against field staged bias",
    /signed byte three-way compare against R1, select gteq/.test(asm));
// The field interval routes the branch form through
// the signed subtraction compare now; three signed
// byte three-way selects remain, and the SNumber
// past 127 keeps the wider signed path.
check("signed byte branch form",
    /signed subtraction compare R0 against #136, branch on lteq/.test(asm));
check("SNumber past 127 keeps wider path",
    (asm.match(/signed byte three-way compare/g) ?? []).length === 3
    && /signed three-way compare R0 against 154, select lt/.test(asm));
console.log(failures === 0 ? "FIELD SBYTE ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
