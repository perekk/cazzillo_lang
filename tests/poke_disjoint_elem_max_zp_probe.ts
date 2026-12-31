// A computed poke poisons byte element maxima
// only when its address may reach the arena: a
// sequential pointer reset to a literal past the
// arena and advanced inside literal-bound loops,
// and a literal-plus-index address whose interval
// stays below the arena, both prove disjoint, so
// the derived-pointer form (which needs the
// element maxima for its no-wrap proof) survives.
// A poke through an unproven address still
// poisons and the derived form stays off.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/poke_disjoint_elem_max_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-pokedisjoint-" });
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
async function program(name: string, source: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, source);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes("DONE"), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const fold = Array.from({ length: 94 }, (_, i) => i % 16).join(" ");
const body = (setup: string, poke: string) => `include "lib/c64.cazz"
'sine byte-array '[0 10 20 30]
'fold byte-array '[${fold}]
'col byte-array '[0 20 40 60]
'ptr 0
'x 0 !<
'y 0 !<
'rowval 0 !<
'idx 0 !<
${setup}
y: 0
while y < [2 !<] [
  rowval: sine at y
  x: 0
  while x < [4 !<] [
    idx: [col at x] + rowval
    poke ${poke} fold at idx
    inc ptr
    inc x ]
  inc y ]
prin "DONE"
`;
const derived = (asm: string) =>
    (asm.match(/LICM derived: fold/g) ?? []).length;
const sequential = await program("sequential-poke-disjoint",
    body("ptr: 55296", "ptr"));
check("sequential poke keeps derived pointer",
    derived(sequential) === 1, `derived forms: ${derived(sequential)}`);
const interval = await program("interval-poke-disjoint",
    body("'i 0\nwhile i < 1000 [\n  poke 1024 + i 160 !<\n  inc i ]\nptr: 55296", "ptr"));
check("interval poke keeps derived pointer",
    derived(interval) === 1, `derived forms: ${derived(interval)}`);
const unknown = await program("unknown-poke-poisons",
    body("ptr: [[256 * [peek 49152] !n] + peek 49153]", "ptr"));
check("unknown poke poisons element maxima",
    derived(unknown) === 0, `derived forms: ${derived(unknown)}`);
console.log(failures === 0 ? "POKE DISJOINT ELEM MAX ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
