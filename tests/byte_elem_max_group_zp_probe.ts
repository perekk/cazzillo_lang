// Byte element maximum per alias group: an at
// read through an alias or a struct field bounds
// by the group-joined maximum however the index
// sits (here a loop index past the proven length,
// where the element interval cannot help), instead
// of one alias poisoning every byte array. A big
// change through the alias or the field widens
// the group, a mutating pass proves nothing.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/byte_elem_max_group_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-bytemaxgroup-" });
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
async function program(name: string, source: string, expected: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, source);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes(expected), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const pageCarry = (asm: string) =>
    (asm.match(/on offset carry/g) ?? []).length;
const tab = `'tab array [${Array.from({ length: 201 }, (_, i) => (i + 1) * 100).join(" ")}]`;
const body = (setup: string, src: string) => `include "lib/c64.cazz"
struct Box ['arr array Byte]
${tab}
'vals byte-array '[10 20]
'e new Box ['arr vals]
${setup}
'acc 0
'idx [peek 49152] !n
'i 0
while i < 2 [
  acc: acc + [tab at [${src} at idx]]
  inc i ]
prin acc prin " DONE"
`;
// The read index is a peek, unproven against the
// length, so the element interval cannot bound:
// only the group element maximum keeps the
// no-page-carry form. Sim peek reads 0.
const alias = await program("alias-group-max",
    body("'a vals", "a"), "2200 DONE");
check("alias read keeps no-page-carry form",
    pageCarry(alias) === 0, `page-carry forms: ${pageCarry(alias)}`);
const field = await program("field-group-max",
    body("", "[e -> arr]"), "2200 DONE");
check("field read keeps no-page-carry form",
    pageCarry(field) === 0, `page-carry forms: ${pageCarry(field)}`);
const changeField = await program("change-field-group-max",
    body("change [e -> arr] 0 30 !<", "[e -> arr]"), "6200 DONE");
check("small change through field keeps form",
    pageCarry(changeField) === 0,
    `page-carry forms: ${pageCarry(changeField)}`);
const bigAlias = await program("big-change-alias-group-max",
    body("'a vals\nchange a 0 200 !<", "a"), "40200 DONE");
check("big change through alias widens group",
    pageCarry(bigAlias) >= 1,
    `page-carry forms: ${pageCarry(bigAlias)}`);
const bigField = await program("big-change-field-group-max",
    body("change [e -> arr] 0 200 !<", "vals"), "40200 DONE");
check("big change through field widens source",
    pageCarry(bigField) >= 1,
    `page-carry forms: ${pageCarry(bigField)}`);
const mutating = await program("mutating-pass-group-max",
    body("'bump :['x array Byte change x 0 200 !<]\n'a vals\nbump a", "a"),
    "40200 DONE");
check("mutating pass proves nothing",
    pageCarry(mutating) >= 1,
    `page-carry forms: ${pageCarry(mutating)}`);
console.log(failures === 0 ? "BYTE ELEM MAX GROUP ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
