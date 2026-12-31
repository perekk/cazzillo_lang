// Generic LICM zp probe: scalar invariant survives a
// consumer impure call in the loop (spr-move shape: the
// call takes the result, it is not part of the pure
// expression), pure-readonly trig table call hoists when
// its angle is invariant, a change on a mutable table /
// poke in the loop invalidates memory plans, foreach and
// nested loops hoist. Simulator and C64 zp must agree.
//
// Run: deno run --allow-all tests/licm_general_zp_probe.ts

const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-licm-" });

async function runCli(args: string[]) {
    const p = new Deno.Command("deno", {
        args: ["run", "--allow-all", "cazz.ts", ...args],
        cwd: root, stdout: "piped", stderr: "piped",
    });
    const out = await p.output();
    return {
        success: out.success,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
    };
}

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -- ${detail}`}`);
    if (!ok) failures++;
}

async function probe(name: string, source: string, expected: string,
    licm: boolean) {
    const path = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(path, source);
    const sim = await runCli(["sim", path, "--quiet"]);
    check(`${name} sim`, sim.success && sim.stdout.trim() === expected,
        `${sim.stdout.trim()} ${sim.stderr}`);
    const zp = await runCli(["c64", "compile", path, "--quiet",
        "--zp-fallback-report"]);
    check(`${name} zp compile`, zp.success, zp.stderr);
    const asm = zp.success ? Deno.readTextFileSync(`${dir}/${name}.asm`) : "";
    const hasLicm = asm.includes("zp LICM:");
    check(`${name} licm=${licm}`, hasLicm === licm,
        hasLicm ? "hoisted" : "not hoisted");
}

// Scalar invariant + impure consumer call in counted loop.
await probe("consumer", `include "lib/c64.cazz"
'sink 0
'consume :['v Number sink: sink + v sink]
'run :['base Number 'acc 0 loop 'i' 10 '[ acc: acc + consume [base * 7 + 3] + i ] acc]
prin run 30 prin " " prin sink
`, "11880 2175", true);

// Pure-readonly trig: invariant angle hoists sin call.
await probe("trig", `include "lib/c64.cazz"
include "lib/trig.cazz"
'ang 32 !<
'acc 0
loop 'i' 10 '[ acc: acc + [sin ang] !n + i ]
prin acc
`, "945", true);

// Mutable table change in loop: memory plan must not hoist
// the field/table-dependent value; scalar invariant may.
await probe("mutate", `include "lib/c64.cazz"
'tab array 4 Byte
change tab 0 5 !<
'acc 0
loop 'i' 4 '[ change tab 0 [i + 1] !< acc: acc + [tab at 0] !n ]
prin acc
`, "10", false);

// Foreach body invariant.
await probe("foreach", `include "lib/c64.cazz"
'xs array 5 Byte
'run :['base Number 'acc 0 foreach xs '_' 'v' [ acc: acc + base * 3 + v !n ] acc]
prin run 11
`, "165", true);

// Nested loops: invariant of both hoists once.
await probe("nested", `include "lib/c64.cazz"
'run :['base Number 'acc 0 loop 'i' 3 '[ loop 'j' 4 '[ acc: acc + base * 5 + j ] ] acc]
prin run 9
`, "558", true);

// Foreach binder is written implicitly every iteration:
// a pure expression reading it must never hoist.
await probe("foreach-binder", `include "lib/c64.cazz"
'xs array [10 20 30]
'acc 0
foreach xs '_' 'v' [ acc: acc + v * 7 + 3 ]
prin acc
`, "429", false);

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
