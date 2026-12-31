// Foreach-field grouped argument: [pt], [pt -> loc]
// and [make] are ordinary value positions producing
// a struct, accepted like the plain variable form;
// a grouped non-struct still errors clearly.
// Simulator only, like foreach-field itself.
// Run: deno run --allow-all tests/foreach_field_grouped_arg_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-ffgrouped-" });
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
}
await program("grouped-word", `include "lib/std.cazz"
struct Persona ['nome String 'eta Number]
'pt new Persona ['nome "Ada" 'eta 36]
foreach-field [pt] nome tipo valore [prin nome prin "=" print valore at 0]
`, 'nome="Ada"');
await program("grouped-arrow", `include "lib/std.cazz"
struct Coord ['x Number 'y Number]
struct Point ['loc Coord]
'pt new Point ['loc new Coord ['x 1 'y 2]]
foreach-field [pt -> loc] nome tipo valore [prin nome prin "=" print valore at 0]
`, "x=1");
await program("grouped-call", `include "lib/std.cazz"
struct Persona ['nome String 'eta Number]
'make :[ new Persona ['nome "Ada" 'eta 36] ]
foreach-field [make] nome tipo valore [prin nome prin "=" print valore at 0]
`, 'eta=36');
const badPath = `${dir}/grouped-number.cazz`;
Deno.writeTextFileSync(badPath, `include "lib/std.cazz"
foreach-field [42] nome tipo valore [print nome]
`);
const bad = await runCli(["sim", badPath, "--quiet"]);
check("grouped number errors clearly",
    !bad.success && (bad.stdout + bad.stderr)
        .includes("foreach-field expects a struct value"),
    bad.stdout + bad.stderr);
console.log(failures === 0 ? "FOREACH FIELD GROUPED ARG PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
