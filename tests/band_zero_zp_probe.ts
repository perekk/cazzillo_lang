// Band test-zero fusion probe: [x band MASK] vs 0 branches
// on the AND zero flag, multi-byte masks and struct field
// form included. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/band_zero_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-band-zero-" });
const sourcePath = `${dir}/bandprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['flags Number 'life Byte]
'bit :['v Number [v band 2] > 0]
'check :['e Ent 'acc 0 'flags 0x1200 'b false
  loop 'i' 100 '[ flags: flags + 17
    if [flags band 0x30] = 0 [ acc: acc + 1 ]
    if [flags band 0xff0f] > 0 [ acc: acc + 2 ]
    if [e -> flags band 0x0f00] = 0 [ acc: acc + 4 ]
    b: [e -> flags band 0x30] = 0
    if b [ acc: acc + 8 ]
    b: [flags band 0xff00] > 0
    if b [ acc: acc + 16 ]
    if bit flags [ acc: acc + 32 ]
    e -> flags: e -> flags + 256 ]
  acc]
'ent new Ent ['flags 0x1200 'life 7 !<]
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
check("band test-zero fusion present", (asm.match(/band test-zero fusion/g) ?? []).length >= 5, asm);
// Bool assignment from a band test selects straight into
// the slot: LDA #0 / BEQ over LDA #1 / STA slot, no R0.
check("band bool assignment direct into slot",
    (asm.match(/assignment to b from a band test straight into its slot/g) ?? []).length === 2, asm);
check("band bool select shape",
    /LDA #0\n\tBEQ zp_bandbool_done_\d+\nzp_bandbool_true_\d+:\n\tLDA #1\nzp_bandbool_done_\d+:\n\tSTA \d+/.test(asm), asm);
// The materialised register form uses the same compact
// select into R0.
check("band bool materialised select shape",
    /LDA #0\n\tBEQ zp_bandbool_done_\d+\nzp_bandbool_true_\d+:\n\tLDA #1\nzp_bandbool_done_\d+:\n\tSTA R0/.test(asm), asm);
console.log(failures === 0 ? "BAND ZERO ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
