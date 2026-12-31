// Static-array escape audit: a fixed buffer conflates
// successive array objects assigned to one variable, so
// it is sound only when no other live view of a previous
// object can observe the reinitialisation. The word-read
// check in analyzeZpStaticArrays already refuses explicit
// escapes (return, call argument, store, either, print,
// address). This probe pins the implicit views:
//   - a local array in a recursive function: the inner
//     activation reinitialised the shared buffer and the
//     outer read after the recursive call saw the inner
//     values (simulator 3, shared buffer 0);
//   - a foreach cursor over the array while the body
//     reassigns the variable, directly or through a call
//     (simulator 139, shared buffer 60);
//   - an at/change base snapshot while the index/value
//     expression reassigns the variable through a call
//     (simulator 99/10, shared buffer 10/99).
// Plain sequential locals, loop locals, a global read by
// a recursive function (sharing is the global semantics)
// and snapshot sites whose calls never assign the array
// keep their static buffer.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/static_array_escape_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-staticescape-" });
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
async function program(name: string, source: string, expected: string, staticsExpected: number) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, source);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes(expected), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    const asm = Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
    const statics = (asm.match(/ZPSTATIC_\d+ DS/g) ?? []).length;
    check(`${name} static buffers ${staticsExpected}`,
        statics === staticsExpected, `static buffers: ${statics}`);
}
const H = `include "lib/c64.cazz"\n`;
// Recursive local, literal and sized: inner activation
// must not reinitialise the outer array.
await program("recursive-local", H + `
'walk :['n Number
  'vals array [10 !< 20 !< 30 !<]
  change vals 0 [n !<]
  'r either n = 0 [0] [walk n - 1]
  [vals at 0] + r
]
prin walk 2 prin " DONE"
`, "3 DONE", 0);
await program("recursive-sized", H + `
'walk :['n Number
  'vals array 3 Byte
  change vals 0 [n !<]
  'r either n = 0 [0] [walk n - 1]
  [vals at 0] + r
]
prin walk 2 prin " DONE"
`, "3 DONE", 0);
// Foreach cursor snapshot across reassignment by a call.
await program("foreach-reset-call", H + `
'vals array [10 !< 20 !< 30 !<]
'reset :[ vals: array [10 !< 20 !< 30 !<] ]
'sum 0
foreach vals '_' 'v' [
  sum: sum + v
  change vals 1 99 !<
  reset
]
prin sum prin " DONE"
`, "139 DONE", 0);
// Foreach cursor snapshot across direct reassignment.
await program("foreach-reassign-local", H + `
'outer :[
  'vals array [10 !< 20 !< 30 !<]
  'sum 0
  foreach vals '_' 'v' [
    sum: sum + v
    change vals 1 99 !<
    vals: array [10 !< 20 !< 30 !<]
  ]
  sum
]
prin outer prin " DONE"
`, "139 DONE", 0);
// At base snapshot across an index call that reassigns.
await program("at-index-reassign", H + `
'vals array [10 !< 20 !< 30 !<]
'reset :[ change vals 0 99 !< vals: array [10 !< 20 !< 30 !<] 0 ]
prin [vals at reset] prin " DONE"
`, "99 DONE", 0);
// Change base snapshot across an index call that reassigns:
// the write lands on the old object, the variable reads
// the new one.
await program("change-index-reassign", H + `
'vals array [10 !< 20 !< 30 !<]
'reset :[noinline vals: array [10 !< 20 !< 30 !<] 0 ]
change vals reset 99 !<
prin [vals at 0] prin " DONE"
`, "10 DONE", 0);
// Sequential local called twice keeps its buffer: each
// assignment reinitialises before any read.
await program("twice-local", H + `
'make :[ 'vals array [10 !< 20 !<] change vals 0 99 !< vals at 0 ]
prin make prin make prin " DONE"
`, "9999 DONE", 1);
// Loop local keeps its buffer.
await program("loop-local", H + `
'sum 0
'i 0
while i < 3 [
  'vals array [10 !< 20 !<]
  change vals 0 [i !<]
  sum: sum + [vals at 0]
  inc i
]
prin sum prin " DONE"
`, "3 DONE", 1);
// Global array read/changed by a recursive function:
// sharing is exactly the global variable semantics.
await program("global-recursive-read", H + `
'vals array [10 !< 20 !<]
'walk :['n Number
  change vals 0 [n !<]
  'r either n = 0 [0] [walk n - 1]
  [vals at 0] + r
]
prin walk 2 prin " DONE"
`, "0 DONE", 1);
// Snapshot sites whose calls never assign the array keep
// the buffer: the refusal is may-assign, not any call.
await program("foreach-innocent-call", H + `
'vals array [10 20 30]
'ident :['n Number n]
'sum 0
foreach vals '_' 'v' [ sum: sum + v + [ident 0] ]
prin sum prin [vals at ident 1] prin " DONE"
`, "6020 DONE", 1);
// Explicit escapes stay heap (word-read check).
await program("escape-return", H + `
'make :[ 'vals array [10 !< 20 !<] vals ]
'e make
'f make
change e 0 99 !<
prin [f at 0] prin " DONE"
`, "10 DONE", 0);
await program("escape-store-field", H + `
struct Box ['arr array Byte]
'vals array [10 !< 20 !<]
'e new Box ['arr vals]
change vals 0 99 !<
prin [[e -> arr] at 0] prin " DONE"
`, "99 DONE", 0);
await program("escape-either", H + `
'vals array [10 !< 20 !<]
'other array [30 !< 40 !<]
'pick either true [vals] [other]
change vals 0 99 !<
prin [pick at 0] prin " DONE"
`, "99 DONE", 0);
await program("escape-set-arrow", H + `
struct Box ['arr array Byte]
'e new Box ['arr array [1 !<]]
'vals array [10 !< 20 !<]
e -> arr: vals
change vals 0 99 !<
prin [[e -> arr] at 0] prin " DONE"
`, "99 DONE", 0);
await program("escape-change-value", H + `
'rows array [array [1 !<] array [2 !<]]
'vals array [10 !< 20 !<]
change rows 0 vals
change vals 0 99 !<
prin [[rows at 0] at 0] prin " DONE"
`, "99 DONE", 0);
await program("escape-print", H + `
'vals array [10 !< 20 !<]
print vals
prin " DONE"
`, "[10 20]", 0);
// Nested struct and either field arrays stay heap.
await program("nested-struct-field", H + `
struct Inner ['arr array Byte]
struct Outer ['inner Inner]
'make :[ new Outer ['inner new Inner ['arr array [10 !< 20 !<]]] ]
'e make
'f make
change [e -> inner -> arr] 0 99 !<
prin [[f -> inner -> arr] at 0] prin " DONE"
`, "10 DONE", 0);
await program("either-field", H + `
struct Box ['arr array Byte]
'make :['c Bool new Box ['arr either c [array [10 !< 20 !<]] [array [30 !< 40 !<]]] ]
'e make true
'f make true
change [e -> arr] 0 99 !<
prin [[f -> arr] at 0] prin " DONE"
`, "10 DONE", 0);
// Rom-array field keeps its shared ROM table, no RAM buffer.
await program("rom-field", H + `
struct Box ['arr rom-array Byte]
'make :[ new Box ['arr rom-array Byte [10 20 30]] ]
'e make
'f make
prin [[e -> arr] at 0] prin [[f -> arr] at 0] prin " DONE"
`, "1010 DONE", 0);

// Change value snapshot across a value call that reassigns.
await program("change-value-reassign", H + `
'vals array [10 !< 20 !< 30 !<]
'reset :[ vals: array [10 !< 20 !< 30 !<] 99 !< ]
change vals 0 reset
prin [vals at 0] prin " DONE"
`, "10 DONE", 0);
// Transitive wrapper call in a foreach body.
await program("foreach-wrapper-reset", H + `
'vals array [10 !< 20 !< 30 !<]
'reset :[noinline vals: array [10 !< 20 !< 30 !<] ]
'wrap :[noinline reset 0 ]
'sum 0
foreach vals '_' 'v' [
  sum: sum + v
  change vals 1 99 !<
  sum: sum + wrap
]
prin sum prin " DONE"
`, "139 DONE", 0);
// Nested function defined in a foreach body but never
// called does not assign; calling it does.
await program("foreach-nested-uncalled", H + `
'vals array [10 20 30]
'sum 0
foreach vals '_' 'v' [
  'reset :[noinline vals: array [10 20 30] 0 ]
  sum: sum + v
]
prin sum prin " DONE"
`, "60 DONE", 1);
await program("foreach-nested-called", H + `
'vals array [10 !< 20 !< 30 !<]
'sum 0
foreach vals '_' 'v' [
  'reset :[noinline vals: array [10 !< 20 !< 30 !<] 0 ]
  sum: sum + v
  change vals 1 99 !<
  sum: sum + reset
]
prin sum prin " DONE"
`, "139 DONE", 0);
// Local of a non-recursive function called from a
// recursive one: each activation completes before the
// recursive call, buffer stays.
await program("local-called-from-recursive", H + `
'make :['n Number 'vals array [10 !< 20 !<] change vals 0 [n !<] vals at 0]
'walk :['n Number
  'mine make n
  'r either n = 0 [0] [walk n - 1]
  mine + r
]
prin walk 2 prin " DONE"
`, "3 DONE", 1);

// Conservative pins: a local of a recursive owner stays
// heap even when this activation reads it only before
// the recursive call, or recurses in tail position.
// Liveness across the reentering call is not proven.
await program("recursive-read-before", H + `
'walk :['n Number
  'vals array [10 !< 20 !<]
  change vals 0 [n !<]
  'mine vals at 0
  'r either n = 0 [0] [walk n - 1]
  mine + r
]
prin walk 2 prin " DONE"
`, "3 DONE", 0);
await program("tail-recursive-local", H + `
'walk :['n Number 'acc Number
  'vals array [10 !< 20 !<]
  change vals 0 [n !<]
  either n = 0 [acc] [walk n - 1 [acc + [vals at 0]]]
]
prin walk 2 0 prin " DONE"
`, "3 DONE", 0);
console.log(failures === 0
    ? "STATIC ARRAY ESCAPE ZP PROBE ALL OK"
    : `${failures} FAILURES`);
if (failures) Deno.exit(1);
