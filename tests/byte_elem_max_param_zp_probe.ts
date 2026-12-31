// Byte element maximum for an array parameter:
// the call sites' argument element writes join
// under the parameter key, so an at read through
// the parameter bounds like a read over the
// argument however the index sits (here a peek
// index past the proven length, where the element
// interval cannot help). A big argument at any
// site, a sized argument, or a parameter the
// callee changes proves nothing; the parameter
// passed back for itself contributes nothing.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/byte_elem_max_param_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-bytemaxparam-" });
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
const body = (setup: string, call: string) => `include "lib/c64.cazz"
${tab}
'vals byte-array '[10 20]
'big byte-array '[200 20]
'scan :['a array Byte
  'acc 0
  'idx [peek 49152] !n
  'i 0
  while i < 2 [
    acc: acc + [tab at [a at idx]]
    inc i ]
  acc]
${setup}
prin ${call} prin " DONE"
`;
const small = await program("param-max-small",
    body("", "scan vals"), "2200 DONE");
check("small argument keeps no-page-carry form in callee",
    pageCarry(small) === 0, `page-carry forms: ${pageCarry(small)}`);
const big = await program("param-max-big",
    body("", "scan big"), "40200 DONE");
check("big argument widens parameter maximum",
    pageCarry(big) >= 1, `page-carry forms: ${pageCarry(big)}`);
const twoSites = await program("param-max-two-sites",
    body("'other scan big", "[scan vals] + other"), "42400 DONE");
check("big argument at another site widens parameter maximum",
    pageCarry(twoSites) >= 1,
    `page-carry forms: ${pageCarry(twoSites)}`);
const sized = await program("param-max-sized",
    body("'c array 2 Byte\nchange c 0 10 !<", "scan c"), "2200 DONE");
check("sized argument proves nothing",
    pageCarry(sized) >= 1, `page-carry forms: ${pageCarry(sized)}`);
const recursive = await program("param-max-recursive",
    `include "lib/c64.cazz"
${tab}
'vals byte-array '[10 20]
'scan :['a array Byte 'n Number
  'acc 0
  'idx [peek 49152] !n
  'i 0
  either n > 0 [scan a n - 1] [
    while i < 2 [
      acc: acc + [tab at [a at idx]]
      inc i ]
    acc]]
prin scan vals 1 prin " DONE"
`, "2200 DONE");
check("parameter passed back for itself contributes nothing",
    pageCarry(recursive) === 0,
    `page-carry forms: ${pageCarry(recursive)}`);
console.log(failures === 0 ? "BYTE ELEM MAX PARAM ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
