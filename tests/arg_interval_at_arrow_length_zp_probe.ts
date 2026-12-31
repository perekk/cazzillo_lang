// Argument intervals through at, arrow and length
// shapes whose base or index is an either, a call or
// an array parameter, plus the cycles those shapes
// close through a local alias or a struct field: an
// unproven definition joins nothing in the least
// fixpoint instead of the full range, an array
// parameter joins its call sites' arguments, and a
// length over either/call bases joins branch
// lengths. Growth through the same shapes still
// widens. Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/arg_interval_at_arrow_length_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-argat-" });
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
const body = (setup: string, call: string) => `include "lib/c64.cazz"
${setup}
'acc 0
'f :['x 2Long 'n Number
  if x < 10000000000 !2l [ acc: acc + 1 ]
  if x > 1500000000 !2l [ acc: acc + 10 ]
  if n > 0 [ ${call} ] ]
f 1000000000 !2l 2
prin acc prin " DONE"
`;
// Length over an either base joins branch lengths
// [2, 3]: the m < 10 test prunes, m > 1 stays.
const lengthEither = await program("length-either", `include "lib/c64.cazz"
'valsa array [1 2]
'valsb array [1 2 3]
'acc 0
'f :['m Number 'n Number
  if m < 10 [ acc: acc + 1 ]
  if m > 1 [ acc: acc + 10 ]
  if n > 0 [ f [[either n = 1 [valsa] [valsb]] #] n - 1 ] ]
f 2 2
prin acc prin " DONE"
`, "33 DONE");
check("length either base prunes upper test",
    (lengthEither.match(/CMP/g) ?? []).length <= 11,
    `CMP count: ${(lengthEither.match(/CMP/g) ?? []).length}`);
// Length over a call base joins exit lengths.
const lengthCall = await program("length-call", `include "lib/c64.cazz"
'valsa array [1 2]
'valsb array [1 2 3]
'pick :['n Number either n = 1 [valsa] [valsb]]
'acc 0
'f :['m Number 'n Number
  if m < 10 [ acc: acc + 1 ]
  if m > 1 [ acc: acc + 10 ]
  if n > 0 [ f [[pick n] #] n - 1 ] ]
f 2 2
prin acc prin " DONE"
`, "33 DONE");
check("length call base prunes upper test",
    (lengthCall.match(/CMP/g) ?? []).length <= 11,
    `CMP count: ${(lengthCall.match(/CMP/g) ?? []).length}`);
// Length of an array parameter joins call-site
// argument lengths.
const lengthParam = await program("length-param", `include "lib/c64.cazz"
'valsa array [1 2]
'valsb array [1 2 3]
'acc 0
'f :['m Number 'a array Number 'n Number
  if m < 10 [ acc: acc + 1 ]
  if m > 1 [ acc: acc + 10 ]
  if n > 0 [ f [a #] [either n = 1 [valsa] [valsb]] n - 1 ] ]
f 2 valsa 2
prin acc prin " DONE"
`, "33 DONE");
check("length array parameter prunes upper test",
    (lengthParam.match(/CMP/g) ?? []).length <= 11,
    `CMP count: ${(lengthParam.match(/CMP/g) ?? []).length}`);
// Element read on an array parameter joins call-site
// elements: x < 1e10 prunes, x > 1.5e9 stays wide.
const atParam = await program("at-param-base", `include "lib/c64.cazz"
'valsa array [1000000000 !2l 2000000000 !2l]
'valsb array [3000000000 !2l]
'acc 0
'f :['x 2Long 'a array 2Long 'n Number
  if x < 10000000000 !2l [ acc: acc + 1 ]
  if x > 1500000000 !2l [ acc: acc + 10 ]
  if n > 0 [ f [a at 0] [either n = 1 [valsa] [valsb]] n - 1 ] ]
f 1000000000 !2l valsa 2
prin acc prin " DONE"
`, "13 DONE");
check("at array parameter base prunes one wide compare",
    wide(atParam) === 1, `wide compares: ${wide(atParam)}`);
// The same read in the body, not as an argument.
const atParamBody = await program("at-param-body", `include "lib/c64.cazz"
'valsa array [1000000000 !2l 2000000000 !2l]
'acc 0
'g :['a array 2Long
  if [a at 0] < 10000000000 !2l [ acc: acc + 1 ]
  if [a at 0] > 1500000000 !2l [ acc: acc + 10 ] ]
g valsa
prin acc prin " DONE"
`, "1 DONE");
check("at array parameter body read prunes one wide compare",
    wide(atParamBody) === 1, `wide compares: ${wide(atParamBody)}`);
// A field initialised from the parameter and passed
// back for it converges to the initial value.
const arrowCyclic = await program("arrow-cyclic",
    body("struct Box ['big 2Long]",
        "'e new Box ['big x] f [e -> big] n - 1"),
    "3 DONE");
check("arrow field cycle prunes both wide compares",
    wide(arrowCyclic) === 0, `wide compares: ${wide(arrowCyclic)}`);
// Growth through the field still widens.
const arrowGrow = await program("arrow-grow",
    body("struct Box ['big 2Long]",
        "'e new Box ['big x + 1 !2l] f [e -> big] n - 1"),
    "3 DONE");
check("arrow field growth proves nothing",
    wide(arrowGrow) === 2, `wide compares: ${wide(arrowGrow)}`);
// A local alias cycle converges; growth through it
// widens.
const alias = await program("alias-local",
    body("", "'y x f y n - 1"), "3 DONE");
check("local alias cycle prunes both wide compares",
    wide(alias) === 0, `wide compares: ${wide(alias)}`);
const aliasGrow = await program("alias-grow",
    body("", "'y x + 1 !2l f y n - 1"), "3 DONE");
check("local alias growth proves nothing",
    wide(aliasGrow) === 2, `wide compares: ${wide(aliasGrow)}`);
// Either index and either base keep proving.
const atIndex = await program("at-either-index",
    body("'vals array [1000000000 !2l 2000000000 !2l]",
        "f [vals at [either n = 1 [1] [0]]] n - 1"),
    "13 DONE");
check("at either index prunes one wide compare",
    wide(atIndex) === 1, `wide compares: ${wide(atIndex)}`);
console.log(failures === 0 ? "ARG INTERVAL AT ARROW LENGTH ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
