// Scalar complex argument shapes past either/cast/
// arithmetic: an either nested inside arithmetic
// inside a call argument (g [either c [y] [big]] + 1
// passed for the recursive parameter x, g the
// identity) joins what the callee exits prove with
// the call arguments substituted, instead of the
// full range the plain reading of a call gives. A
// growing argument through the same call (g [x + 1])
// still widens. Simulator and C64 zp agree.
// Run: deno run --allow-all tests/arg_interval_shapes_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-argshapes-" });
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
const body = (call: string) => `include "lib/c64.cazz"
'acc 0
'g :['v 2Long v]
'f :['x 2Long 'y 2Long 'n Number
  if x < 10000000000 !2l [ acc: acc + 1 ]
  if x > 1500000000 !2l [ acc: acc + 10 ]
  if n > 0 [ ${call} ] ]
f 1000000000 !2l 2000000000 !2l 2
prin acc prin " DONE"
`;
// Either inside arithmetic inside a call argument.
const callArg = await program("call-arg",
    body("f [g [[either n = 1 [y] [3000000000 !2l]] + 1 !2l]] y n - 1"),
    "23 DONE");
check("either in arithmetic in call argument prunes",
    wide(callArg) === 1, `wide compares: ${wide(callArg)}`);
// Growing argument through the call widens.
const growing = await program("growing-call",
    body("f [g [x + 1 !2l]] y n - 1"), "3 DONE");
check("growing argument through call proves nothing",
    wide(growing) === 2, `wide compares: ${wide(growing)}`);
console.log(failures === 0 ? "ARG INTERVAL SHAPES ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
