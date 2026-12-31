// Regression: an unused struct-typed parameter must
// stay registered through unused-definition removal.
// Its lit_word still emits the parameter store, but the
// type token carries no grabFromStack, so the registry
// filter dropped the definition and classic codegen
// reported it missing. Exposed when a field interval
// proof pruned the parameter's only read. Simulator and
// C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/unused_struct_param_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-unusedstruct-" });
const sourcePath = `${dir}/unusedstructprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['life Byte]
'check :['e Ent 'f Ent 'acc 0
  if e -> life = f -> life [ acc: acc + 2 ]
  acc]
'ent new Ent ['life 7 !<]
'foe new Ent ['life 7 !<]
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
check("sim result", sim.stdout.includes("2 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
console.log(failures === 0 ? "UNUSED STRUCT PARAM PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
