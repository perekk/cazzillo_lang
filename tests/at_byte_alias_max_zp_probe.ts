// Byte maximum of an at read through an alias:
// the alias poisons the global element-maximum
// map, but the alias group interval still proves
// the element, so tab at [a at i] in a loop keeps
// the no-page-carry byte-index form the source
// gets. A big change through the alias widens it
// back to the page-carry form. Simulator and C64
// zp agree, zero fallback.
// Run: deno run --allow-all tests/at_byte_alias_max_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-atbytealias-" });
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
const alias = await program("at-byte-alias-index", `include "lib/c64.cazz"
'vals byte-array [10 20]
'a vals
${tab}
'acc 0
'i 0
while i < 2 [
  acc: acc + [tab at [vals at i]]
  acc: acc + [tab at [a at i]]
  inc i ]
prin acc prin " DONE"
`, "6400 DONE");
check("alias at index keeps no-page-carry form",
    pageCarry(alias) === 0, `page-carry forms: ${pageCarry(alias)}`);
// Big change through the alias widens the maximum.
const big = await program("at-byte-alias-big", `include "lib/c64.cazz"
'vals byte-array [10 20]
'a vals
change a 0 200 !<
${tab}
'acc 0
'i 0
while i < 2 [
  acc: acc + [tab at [a at i]]
  inc i ]
prin acc prin " DONE"
`, "22200 DONE");
check("big change through alias keeps page-carry form",
    pageCarry(big) >= 1, `page-carry forms: ${pageCarry(big)}`);
// Byte array field read as an index.
const field = await program("at-byte-field-index", `include "lib/c64.cazz"
struct Box ['arr array Byte]
'vals byte-array [10 20]
'e new Box ['arr vals]
${tab}
'acc 0
'i 0
while i < 2 [
  acc: acc + [tab at [[e -> arr] at i]]
  inc i ]
prin acc prin " DONE"
`, "3200 DONE");
check("field at index keeps no-page-carry form",
    pageCarry(field) === 0, `page-carry forms: ${pageCarry(field)}`);
console.log(failures === 0 ? "AT BYTE ALIAS MAX ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
