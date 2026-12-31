// Length interval of an array parameter read in
// the body: a # joins the live call sites' argument
// lengths ([2, 3] over arrays of 2 and 3), so the
// always-true test prunes and the live one stays a
// byte compare. A sized argument, a reassigned
// parameter and an unknown-referenced signature
// prove nothing; recursion passing the parameter
// back, either arguments, call exits and a wrapper
// forwarding its own parameter all join.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/param_length_interval_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-paramlen-" });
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
// Subtraction compares are the unproven 16-bit form;
// the proven interval leaves at most the byte form.
const wideCmp = (asm: string) =>
    (asm.match(/unsigned subtraction compare/g) ?? []).length;
const body = (setup: string, calls: string) => `include "lib/c64.cazz"
${setup}
'acc 0
'g :['a array Number
  if a # <= 3 [ acc: acc + 1 ]
  if a # > 2 [ acc: acc + 10 ] ]
${calls}
prin acc prin " DONE"
`;
const proven = await program("body-read", body(
    `'valsa array [1 2]\n'valsb array [1 2 3]`,
    "g valsa\ng valsb"), "12 DONE");
check("body length read prunes always-true test",
    wideCmp(proven) === 0, `wide compares: ${wideCmp(proven)}`);
const sized = await program("sized-arg", body(
    `'big array 100 Number`, "g big"), "10 DONE");
check("sized argument length stays exact, tests resolve",
    wideCmp(sized) === 0, `wide compares: ${wideCmp(sized)}`);
// A sized argument of unproven count: the count is a
// runtime value, so no length interval joins.
const unproven = await program("unproven-arg", `include "lib/c64.cazz"
'acc 0
'g :['a array Number
  if a # <= 3 [ acc: acc + 1 ]
  if a # > 2 [ acc: acc + 10 ] ]
'n [peek 49152] !n
'big array n Number
g big
prin acc prin " DONE"
`, "DONE");
check("unproven argument proves nothing",
    wideCmp(unproven) === 2, `wide compares: ${wideCmp(unproven)}`);
// Reassigning the parameter inside the body breaks
// the call-site join for later reads.
const reassigned = await program("reassigned", `include "lib/c64.cazz"
'valsa array [1 2]
'valsb array [1 2 3 4 5]
'acc 0
'g :['a array Number
  a: valsb
  if a # <= 3 [ acc: acc + 1 ]
  if a # > 2 [ acc: acc + 10 ] ]
g valsa
prin acc prin " DONE"
`, "10 DONE");
check("reassigned parameter proves nothing",
    wideCmp(reassigned) >= 1, `wide compares: ${wideCmp(reassigned)}`);
// Recursion passing the parameter back contributes
// nothing; the outer call sites bound it.
const recursive = await program("recursive", `include "lib/c64.cazz"
'valsa array [1 2]
'valsb array [1 2 3]
'acc 0
'g :['a array Number 'n Number
  if a # <= 3 [ acc: acc + 1 ]
  if a # > 2 [ acc: acc + 10 ]
  if n > 0 [ g a n - 1 ] ]
g valsa 1
g valsb 0
prin acc prin " DONE"
`, "13 DONE");
check("recursive parameter length prunes",
    wideCmp(recursive) === 0, `wide compares: ${wideCmp(recursive)}`);
// Either argument and call-exit argument join.
const eitherArg = await program("either-arg", body(
    `'valsa array [1 2]\n'valsb array [1 2 3]\n'flag true`,
    "g [either flag [valsa] [valsb]]"), "1 DONE");
check("either argument length prunes",
    wideCmp(eitherArg) === 0, `wide compares: ${wideCmp(eitherArg)}`);
const callArg = await program("call-arg", body(
    `'valsa array [1 2]\n'valsb array [1 2 3]\n'pick :['f Bool either f [valsa] [valsb]]`,
    "g [pick true]"), "1 DONE");
check("call exit length prunes",
    wideCmp(callArg) === 0, `wide compares: ${wideCmp(callArg)}`);
// A wrapper forwarding its own array parameter: the
// inner parameter joins through the outer one.
const wrapper = await program("wrapper", `include "lib/c64.cazz"
'valsa array [1 2]
'valsb array [1 2 3]
'acc 0
'g :['a array Number
  if a # <= 3 [ acc: acc + 1 ]
  if a # > 2 [ acc: acc + 10 ] ]
'wrap :['b array Number g b]
wrap valsa
wrap valsb
prin acc prin " DONE"
`, "12 DONE");
check("wrapper forwarded length prunes",
    wideCmp(wrapper) === 0, `wide compares: ${wideCmp(wrapper)}`);
console.log(failures === 0 ? "PARAM LENGTH INTERVAL ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
