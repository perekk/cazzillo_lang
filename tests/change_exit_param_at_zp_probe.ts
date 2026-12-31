// A complex exit selecting through a parameter
// (return x at 0, x an array of arrays) resolves
// its inner arrays in the caller's frame: change
// through pick x inside f records its element write
// under the inner arrays f's call sites pass, a big
// change widens them, an either argument joins both
// sides, and a zero-argument call base joins its
// exits the same way. A call site passing stored
// literal inners proves nothing.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/change_exit_param_at_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-changeexitparamat-" });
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
const rows = `'inner array [1000000000 !2l 2000000000 !2l]
'other array [1100000000 !2l 2100000000 !2l]
'rows array [inner other]
'pick :['x array array 2Long x at 0]`;
const throughParam = await program("through-param",
    body(`${rows}\n'f :['x array array 2Long change [pick x] 0 1200000000 !2l]\nf rows`,
        "inner"), "12 DONE");
check("small change through exit x at 0 joins caller inner",
    wide(throughParam) === 1, `wide compares: ${wide(throughParam)}`);
const throughParamBig = await program("through-param-big",
    body(`${rows}\n'f :['x array array 2Long change [pick x] 0 20000000000 !2l]\nf rows`,
        "inner"), "21 DONE");
check("big change through exit x at 0 widens caller inner",
    wide(throughParamBig) === 2, `wide compares: ${wide(throughParamBig)}`);
const eitherParam = await program("either-param",
    body(`${rows}\n'f :['x array array 2Long 'c Bool change [pick [either c [x] [rows]]] 0 1200000000 !2l]\nf rows true`,
        "inner"), "12 DONE");
check("small change through either parameter argument joins inner",
    wide(eitherParam) === 1, `wide compares: ${wide(eitherParam)}`);
const argCall = await program("arg-call",
    body(`${rows}\n'getrows :[rows]\nchange [pick getrows] 0 1200000000 !2l`,
        "inner"), "12 DONE");
check("small change through zero-argument call base joins inner",
    wide(argCall) === 1, `wide compares: ${wide(argCall)}`);
const recursive = await program("recursive",
    body(`${rows}\n'pickr :['x array array 2Long 'n Number if n = 0 [return x at 0] pickr x n - 1]\nchange [pickr rows 2] 0 1200000000 !2l`,
        "inner"), "12 DONE");
check("small change through recursive exit x at 0 joins inner",
    wide(recursive) === 1, `wide compares: ${wide(recursive)}`);
const twoSites = await program("two-sites",
    body(`${rows}\n'inner2 array [1300000000 !2l 2300000000 !2l]\n'rows2 array [inner2 other]\n'f :['x array array 2Long change [pick x] 0 1200000000 !2l]\nf rows\nf rows2`,
        "inner2"), "12 DONE");
check("small change joins inners from both call sites",
    wide(twoSites) === 1, `wide compares: ${wide(twoSites)}`);
const literalSite = await program("literal-site",
    body(`${rows}\n'f :['x array array 2Long change [pick x] 0 1200000000 !2l]\nf rows\nf array [array [1000000000 !2l 2000000000 !2l] other]`,
        "inner"), "12 DONE");
check("stored literal inner at a call site proves nothing",
    wide(literalSite) === 2, `wide compares: ${wide(literalSite)}`);
console.log(failures === 0 ? "CHANGE EXIT PARAM AT ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures !== 0) Deno.exit(1);
