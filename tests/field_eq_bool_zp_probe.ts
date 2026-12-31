// Equality against a struct field reads the field directly
// through (pointer),Y on either side, a naked bool field
// branches on its byte, and a materialised boolean from a
// field comparison compares in place. Simulator and C64 zp
// agree, zero classic fallback.
// Run: deno run --allow-all tests/field_eq_bool_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-field-eq-bool-" });
const sourcePath = `${dir}/fieldeqprobe.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['pos Number 'life Byte 'flags Number 'alive Bool]
'check :['e Ent 'acc 0 'b false
  loop 'i' 100 '[
    if e -> pos = 50 [ acc: acc + 1 ]
    if e -> life = 7 !< [ acc: acc + 2 ]
    if i = e -> pos [ acc: acc + 4 ]
    b: e -> pos = 50
    if b [ acc: acc + 8 ]
    if e -> alive [ acc: acc + 16 ]
    if e -> pos < 120 [ acc: acc + 32 ]
    b: i < 50
    if b [ acc: acc + 64 ]
    e -> alive: i < 50
    e -> pos: e -> pos + 1 ]
  acc]
'ent new Ent ['pos 50 'life 7 !< 'flags 0x1234 'alive true]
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
check("sim result", sim.stdout.includes("6465 DONE"), sim.stdout);
const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback", (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
check("eq field left direct", /three-way compare \(\d+\),Y against #50, branch on eq/.test(asm));
check("eq field right direct", /against \(\d+\),Y, branch on eq/.test(asm));
check("naked bool field direct", /naked bool struct field/.test(asm));
check("relational field left direct", /high-first compare \(\d+\),Y/.test(asm));
check("naked bool slot direct", /naked bool slot/.test(asm));
check("materialised field compare direct",
    /select eq\n\tLDY #1\n\tLDA \(\d+\),Y/.test(asm));
console.log(failures === 0 ? "FIELD EQ BOOL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
