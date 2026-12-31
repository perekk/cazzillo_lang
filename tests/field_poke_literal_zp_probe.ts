// Literal poke against the field interval: on the C64
// the heap lives between the program image and $C000, so
// a literal poke into the hires screen page at $C400
// cannot reach a record and the proven SNumber field
// interval (and its biased byte compare) survives. A
// literal poke into the arena range itself still poisons
// every field interval. Simulator and C64 zp agree, zero
// fallback.
// Run: deno run --allow-all tests/field_poke_literal_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldpoke-" });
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
async function program(name: string, extra: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['sb SByte 'delta SNumber]
'check :['e Ent 'acc 0
  loop 'i' 10 '[
    e -> delta: [i % 10] !sn - 3
    if e -> sb < e -> delta [ acc: acc + 1 ]
    if e -> delta < 100 [ acc: acc + 2 ] ]
  ${extra}
  acc]
'ent new Ent ['sb 2 !sb 'delta -30]
prin check ent prin " DONE"
`);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes("24 DONE"), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const screen = await program("screen", "poke 0xc400 0 !<");
check("literal poke past heap keeps field interval",
    /signed byte three-way compare/.test(screen));
const arena = await program("arena", "poke 8192 0 !<");
check("literal poke into arena poisons field interval",
    !/signed byte three-way compare/.test(arena));
console.log(failures === 0 ? "FIELD POKE LITERAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
