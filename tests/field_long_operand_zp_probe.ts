// Long/SLong struct field as a binary operand: plus,
// minus and bitwise read the field through (pointer),Y in
// the operation itself, no four-byte materialisation into
// a register pair. Covers field on the right, commutative
// field on the left against a pure non-direct right side,
// and slot-direct self assignment against a field.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/field_long_operand_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldlongop-" });
const sourcePath = `${dir}/fieldlongopprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['big Long 'sbig SLong 'pos Number]
'check :['e Ent 'lg Long 'acc 0 'x 1000 !l
  loop 'i' 10 '[
    acc: acc + [lg + e -> big] !n
    acc: acc + [lg - e -> big] !n
    acc: acc + [lg band e -> big] !n
    acc: acc + [e -> big bor [lg + 1 !l]] !n
    acc: acc + [e -> sbig bxor lg !sl] !n
    x: x + e -> big
    acc: acc + x !n
    x: e -> big - x
    acc: acc + x !n
    e -> big: e -> big + 3 !l ]
  acc]
'ent new Ent ['big 69995 !l 'sbig -5 !sl 'pos 50]
prin check ent 70000 !l prin " DONE"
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
check("sim result", sim.stdout.includes("47613 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
const fieldOps = asm.match(/struct field at offset \d+ through zp slot \d+ in place/g) ?? [];
check("field operand operations in place", fieldOps.length >= 3, `${fieldOps.length}`);
console.log(`sim: ${sim.stdout.trim()}`);
console.log(failures === 0 ? "FIELD LONG OPERAND ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
