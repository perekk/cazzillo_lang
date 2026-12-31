// Change through a call result or an at-selected
// inner array records its element write under the
// tracked names the base can reach (call exits,
// inner arrays at a proven index) instead of
// poisoning every array: a small change joins the
// binder over the source, a big change widens only
// the arrays it can reach, a fresh literal return
// reaches none, and an unproven base (index past
// the known length, a literal inner array stored
// in a tracked outer) still proves nothing.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/change_call_at_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-changecallat-" });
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
const body = (setup: string, iterable: string) => `include "lib/c64.cazz"
${setup}
'acc 0
foreach ${iterable} '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const vals = `'vals array [1000000000 !2l 2000000000 !2l]`;
const callSmall = await program("change-call-small",
    body(`${vals}\n'get :[vals]\nchange [get] 0 1200000000 !2l`, "vals"),
    "12 DONE");
check("small change through call joins source binder",
    wide(callSmall) === 1, `wide compares: ${wide(callSmall)}`);
const callBig = await program("change-call-big",
    body(`${vals}\n'get :[vals]\nchange [get] 0 20000000000 !2l`, "vals"),
    "21 DONE");
check("big change through call widens source binder",
    wide(callBig) === 2, `wide compares: ${wide(callBig)}`);
const callParam = await program("change-call-param",
    body(`${vals}\n'id :['x array 2Long x]\nchange [id vals] 0 1200000000 !2l`,
        "vals"),
    "12 DONE");
check("change through identity call joins argument binder",
    wide(callParam) === 1, `wide compares: ${wide(callParam)}`);
const fresh = await program("change-fresh-return",
    body(`${vals}\n'mk :[array [1000000000 !2l 2000000000 !2l]]\nchange [mk] 0 20000000000 !2l`,
        "vals"),
    "12 DONE");
check("change through fresh literal return reaches no tracked array",
    wide(fresh) === 1, `wide compares: ${wide(fresh)}`);
const rows = `'inner array [1000000000 !2l 2000000000 !2l]
'other array [1100000000 !2l 2100000000 !2l]
'rows array [inner other]`;
const atSmall = await program("change-at-small",
    body(`${rows}\nchange [rows at 0] 0 1200000000 !2l`, "inner"),
    "12 DONE");
check("small change through at joins inner binder",
    wide(atSmall) === 1, `wide compares: ${wide(atSmall)}`);
const atBig = await program("change-at-big",
    body(`${rows}\nchange [rows at 0] 0 20000000000 !2l`, "inner"),
    "21 DONE");
check("big change through at widens inner binder",
    wide(atBig) === 2, `wide compares: ${wide(atBig)}`);
const atOther = await program("change-at-other",
    body(`${rows}\nchange [rows at 0] 0 20000000000 !2l`, "other"),
    "12 DONE");
check("big change through at leaves sibling inner proven",
    wide(atOther) === 1, `wide compares: ${wide(atOther)}`);
const throughParam = await program("change-through-param",
    body(`${vals}\n'id :['x array 2Long x]\n'f :['y array 2Long change [id y] 0 1200000000 !2l]\nf vals`,
        "vals"),
    "12 DONE");
// The resolved parameter key propagates the write
// to the call-site argument (change_param_propagate
// probe), so the small change joins the caller
// binder instead of poisoning it.
check("change through a parameter via call joins the caller array",
    wide(throughParam) === 1, `wide compares: ${wide(throughParam)}`);
const literalInner = await program("change-literal-inner",
    body(`'rows array [array [1000000000 !2l 2000000000 !2l]]\nchange [rows at 0] 0 1200000000 !2l`,
        "[rows at 0]"),
    "12 DONE");
check("change through stored literal inner proves nothing",
    wide(literalInner) === 2, `wide compares: ${wide(literalInner)}`);
console.log(failures === 0 ? "CHANGE CALL AT ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
