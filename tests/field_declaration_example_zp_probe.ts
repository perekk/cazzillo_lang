// A struct declaration's field example is a type
// example, not a write: it must not seed the field
// interval, byte maximum, known length or array
// poison. Seeding widened every proof toward the
// example (sound, but a field built and mutated
// inside 90..95 kept its wide compare against the
// example 1000, and a Byte field inside 3..4 kept
// the page-carry index form against the example
// 200). Construction initializers stay real writes
// for the alias group; field lengths join through
// construction and set_arrow values, so a longer
// set_arrow still widens the length test.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/field_declaration_example_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-fieldexample-" });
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
const wide = (asm: string) =>
    (asm.match(/compare .* against #232/g) ?? []).length;
const pageCarry = (asm: string) =>
    (asm.match(/on offset carry/g) ?? []).length;
// Interval: example 1000, writes 90 and 95.
const interval = await program("interval-example", `include "lib/c64.cazz"
struct Ent ['pos 1000]
'ent new Ent ['pos 90]
ent -> pos: 95
prin either ent -> pos < 1000 [1] [2] prin " DONE"
`, "1 DONE");
check("example does not widen field interval",
    wide(interval) === 0, `wide compares: ${wide(interval)}`);
// Byte maximum: example 200, writes 3 and 4, index
// into a 201-element table stays no-page-carry.
const tab = `'tab array [${Array.from({ length: 201 }, (_, i) => (i + 1) * 100).join(" ")}]`;
const byteMax = await program("bytemax-example", `include "lib/c64.cazz"
struct Ent ['b 200 !<]
'ent new Ent ['b 3 !<]
ent -> b: 4 !<
${tab}
'acc 0
'i 0
while i < 2 [
  acc: acc + [tab at [ent -> b]]
  inc i ]
prin acc prin " DONE"
`, "1000 DONE");
check("example does not widen field byte maximum",
    pageCarry(byteMax) === 0, `page-carry forms: ${pageCarry(byteMax)}`);
// Length: a longer set_arrow still widens, the
// length join is construction/set_arrow values.
const length = await program("length-set-arrow", `include "lib/c64.cazz"
struct Box ['arr array Byte]
'e new Box ['arr array [1 !< 2 !<]]
e -> arr: array [1 !< 2 !< 3 !< 4 !< 5 !< 6 !<]
prin either [e -> arr #] < 5 [1] [2] prin " DONE"
`, "2 DONE");
check("set_arrow length keeps compare",
    (length.match(/CMP #5\b/g) ?? []).length >= 1,
    "no CMP #5 in asm");
console.log(failures === 0
    ? "FIELD DECLARATION EXAMPLE ZP PROBE ALL OK"
    : `${failures} FAILURES`);
if (failures) Deno.exit(1);
