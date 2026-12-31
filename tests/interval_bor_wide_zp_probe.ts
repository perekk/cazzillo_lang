// Interval of a bor/bxor with a Long-width operand: the
// bound loop must terminate. It shifted hi with <<=, a
// 32-bit operation, so a widest above 2^30 cycled hi
// through negative and zero and the compile hung.
// Simulator and C64 zp agree, zero classic fallback.
// Run: deno run --allow-all tests/interval_bor_wide_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-borwide-" });
const sourcePath = `${dir}/borwideprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['big Long 'pos Number]
'check :['e Ent 'acc 0 'lg 70000 !l
  loop 'i' 10 '[
    acc: acc + [e -> big bor lg] !n
    acc: acc + [e -> big bxor lg] !n
    e -> big: e -> big + 3 !l ]
  acc]
'ent new Ent ['big 69995 !l 'pos 50]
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
check("sim result", sim.stdout.includes("45914 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
console.log(`sim: ${sim.stdout.trim()}`);
console.log(failures === 0 ? "INTERVAL BOR WIDE ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
