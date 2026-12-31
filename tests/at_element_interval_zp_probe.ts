// At reads join the array element interval for every
// scalar element type past Byte, when the index
// interval sits inside the known length (at has no
// bounds check, so an unproven index keeps the full
// range). A wide change joins and unproves the read,
// an either of arrays joins both element intervals,
// and a Number array read prunes the same way.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/at_element_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-atinterval-" });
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
    (asm.match(/64-bit three-way compare/g) ?? []).length;
const read = (setup: string, expr: string) => `include "lib/c64.cazz"
${setup}
'acc 0
'v ${expr}
if v < 10000000000 !2l [ acc: acc + 1 ]
if v > 1500000000 !2l [ acc: acc + 10 ]
prin acc prin " DONE"
`;
const small = `'nums array [1000000000 !2l 2000000000 !2l 3000000000 !2l]`;
// Literal index inside the known length.
const literal = await program("literal",
    read(small, "nums at 1"), "11 DONE");
check("at literal index element interval prunes",
    wide(literal) === 1, `wide compares: ${wide(literal)}`);
// Guarded loop index inside the known length.
const guarded = await program("guarded", `include "lib/c64.cazz"
${small}
'acc 0
'i 0
while i < 3 [
  'v nums at i
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ]
  inc i ]
prin acc prin " DONE"
`, "23 DONE");
check("at guarded index element interval prunes",
    wide(guarded) === 1, `wide compares: ${wide(guarded)}`);
// Unproven index: no bounds check, full range.
const unproven = await program("unproven",
    read(`${small}
'idx [peek 49152] !<`, "nums at idx"), "1 DONE");
check("at unproven index proves nothing",
    wide(unproven) === 2, `wide compares: ${wide(unproven)}`);
// A wide change joins the element interval.
const changed = await program("changed",
    read(`${small}
'flag [peek 49152] = 0 !<
if flag [ change nums 0 40000000000 !2l ]`, "nums at 1"), "11 DONE");
check("wide change joins element interval",
    wide(changed) === 2, `wide compares: ${wide(changed)}`);
// Either of arrays joins both element intervals.
const either = await program("either",
    read(`${small}
'other array [500000000 !2l]
'flag [peek 49152] = 0 !<`, "[either flag [nums] [other]] at 0"), "1 DONE");
check("either at element interval prunes",
    wide(either) === 1, `wide compares: ${wide(either)}`);
// Number elements prune the byte-range form too.
const number = await program("number", `include "lib/c64.cazz"
'nums array [10 20 30]
'acc 0
'v nums at 2
if v < 100 [ acc: acc + 1 ]
if v > 15 [ acc: acc + 10 ]
prin acc prin " DONE"
`, "11 DONE");
check("number at element interval prunes",
    (number.match(/16-bit subtraction compare/g) ?? []).length <= 1,
    "number compares stayed wide");
console.log(failures === 0 ? "AT ELEMENT INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
