// loop-exit / loop-next probe: C break/continue
// semantics under Cazzillo names (Perekk, 2027-01-02:
// "per il break e il continue pensavo a loop-exit e
// loop-next... stessa semantica del c alla fine").
// The jumps bind to the innermost enclosing loop where
// the code lands after macro expansion, at the same
// function level as the loop: inside if/either/cond/
// case is fine, inside a nested function definition or
// outside any loop is a clear compile error. Quoted
// code is inert until spliced. loop-next increments a
// counted binder (the __loop-step marker before the
// increment), advances a foreach cursor, and retests
// a while condition. Leaving mid-body releases the
// crossed block frames in the simulator, exactly as
// reaching the end of those blocks would.
//
// Run: deno run --allow-all tests/loop_jump_probe.ts
// Exit code is non-zero when a case stops behaving.

import { compileCazzillo } from "../cazz.ts"; // wires callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import {
    absoluteFileName, analyzeDeadInits, bindLoopJumps,
    checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram,
} from "../src/parser.ts";
import { sim as runSim } from "../src/sim.ts";

const libFiles: Record<string, string> = {};
for await (const entry of Deno.readDir(new URL("../lib", import.meta.url))) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`lib/${entry.name}`] = await Deno.readTextFile(
            new URL(`../lib/${entry.name}`, import.meta.url));
    }
}

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
    if (condition) {
        console.log(`ok   ${name}`);
    } else {
        failures++;
        console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
    }
}

function sim(source: string) {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.compileTarget = "sim";
    S.hostCwd = "";
    S.hostVirtualFiles = new Map(Object.entries(libFiles)
        .map(([path, text]) => [absoluteFileName(path), text]));
    S.vocabulary = createVocabulary();
    const lines: string[] = [];
    const savedLog = console.log;
    console.log = (...args: unknown[]) =>
        lines.push(args.map(a => String(a)).join(" "));
    try {
        const program = tokenizeProgram(
            `include "lib/std.cazz"\n${source}\n`,
            "probe.cazz", S.vocabulary, "sim");
        const prog = parse(S.vocabulary, program, "probe.cazz");
        bindLoopJumps(prog);
        optimizeSecondPass(prog);
        checkForUnusedCode(prog);
        buildLinks(prog, undefined);
        analyzeDeadInits(prog);
        runSim(S.vocabulary, prog, false);
    } catch {
        // Diagnostics below carry the error.
    } finally {
        console.log = savedLog;
    }
    const errors = (S.hostDiagnostics ?? []).filter(d => !d.warning)
        .map(d => d.message).join("\n");
    S.hostDiagnostics = null;
    S.hostVirtualFiles = null;
    return { out: lines.join("\n"), errors };
}

function expectOut(name: string, source: string, expected: string) {
    const { out, errors } = sim(source);
    check(name, errors === "" && out === expected,
        `out=${JSON.stringify(out)} errors=${errors}`);
}

function expectError(name: string, source: string, needle: string) {
    const { errors } = sim(source);
    check(name, errors.includes(needle), `errors=${errors}`);
}

// Counted loop: loop-next still increments the binder
// and retests the limit; loop-exit leaves at once.
expectOut("counted next increments, exit leaves", `
loop i 10 [
  if i = 3 [loop-next]
  if i = 6 [loop-exit]
  print i
]
print 99`, "0\n1\n2\n4\n5\n99");

// Plain while: loop-next retests the condition (the
// increment before it is the programmer's, as in C).
expectOut("while next retests condition", `
'i 0
while i < 6 [
  i: i + 1
  if i = 3 [loop-next]
  print i
]`, "1\n2\n4\n5\n6");

// Foreach: loop-next advances the cursor, loop-exit
// stops the scan; the index binder advances too.
expectOut("foreach next advances, exit stops", `
'nums array [10 20 30 40 50]
foreach nums 'i' 'v' [
  if v = 20 [loop-next]
  if v = 40 [loop-exit]
  print i * 100 + v
]
print 99`, "10\n230\n99");

// Innermost loop only: the inner exit/next never touch
// the outer loop.
expectOut("nested loops bind innermost", `
loop i 3 [
  loop j 5 [
    if j = 1 [loop-next]
    if j = 3 [loop-exit]
    print i * 10 + j
  ]
]`, "0\n2\n10\n12\n20\n22");

// Inside either / cond / case arms in the body.
expectOut("either arm exit", `
loop i 5 [
  either i = 2 [loop-exit] [print i]
]
print 99`, "0\n1\n99");
expectOut("cond arm next", `
loop i 5 [
  cond [ i = 2 [loop-next] true [print i] ]
]`, "0\n1\n3\n4");
expectOut("case arm exit", `
loop i 5 [
  case i [ 2 [loop-exit] else [print i] ]
]
print 99`, "0\n1\n99");

// Outside any loop, and inside a nested function --
// including one defined in the loop body capturing the
// binder, which is legal code today (0 2 4) -- the
// jump is a clear compile error.
expectError("exit outside loop is an error",
    `loop-exit`, "not inside a loop body");
expectError("next outside loop is an error",
    `print 1\nloop-next`, "not inside a loop body");
expectOut("function defined in loop captures binder", `
loop i 3 [
  'doppio :[i * 2]
  print doppio
]`, "0\n2\n4");
expectError("exit inside function defined in loop is an error", `
loop i 3 [
  'f :[loop-exit 1]
  print f
]`, "not inside a loop body");
expectError("next inside plain function is an error", `
'f :[loop-next 1]
loop i 3 [print f]`, "not inside a loop body");

// A loop inside a function binds its own jumps; the
// function returns normally after it.
expectOut("loop inside function", `
'cerca :['n Number
  'trovato 0
  loop i 100 [
    if i = n [trovato: i loop-exit]
  ]
  trovato
]
print cerca 42`, "42");

// Quoted code is inert: an array of Word holding
// loop-exit never executes it and never errors.
expectOut("array of Word occurrence is inert", `
'codice '[loop-exit]
print 7`, "7");

// Binding where the code lands: a macro splicing a
// block with loop-exit into a loop body exits that
// loop; splicing it outside any loop errors there.
expectOut("macro splice into loop body binds there", `
'esci :['[loop-exit]]
loop i 5 [
  if i = 2 [esci]
  print i
]
print 99`, "0\n1\n99");
expectError("macro splice outside loop errors there", `
'esci :['[loop-exit]]
esci`, "not inside a loop body");

// A macro that wraps the user body in its own loop
// offers loop-exit in the body as a contextual marker,
// even though the user wrote no loop.
expectOut("macro loop offers exit to user body", `
'conta 0
'ripeti :['body array Word any
  '[ loop 'i' 5 [conta: conta + 1 {body}] ]
]
ripeti '[ if conta = 3 [loop-exit] print conta ]
print 99`, "1\n2\n99");

// Mid-body exit releases crossed block frames: locals
// defined in nested blocks inside the body, iteration
// after iteration, leave the context stack balanced
// (a leak would corrupt the reads after the loop).
expectOut("mid-body exit releases block frames", `
'totale 0
loop i 4 [
  'a i * 10
  if i = 2 [
    'b a + 1
    totale: totale + b
    loop-exit
  ]
  totale: totale + a
]
print totale
'x 5
print x`, "31\n5");
expectOut("mid-body next releases block frames", `
'totale 0
loop i 4 [
  if i = 1 [
    'b i * 100
    totale: totale + b
    loop-next
  ]
  totale: totale + i
]
print totale`, "105");

// Code after an unconditional loop-exit is ordinary
// dead code: compiled, never run, no special case.
expectOut("unreachable after exit", `
loop i 5 [
  print i
  loop-exit
  print 999
]
print 99`, "0\n99");

// Real targets: the same program compiles for linux
// (x86) and c64 (zp, classic fallback for the jumping
// loop) and the jumps are in the asm.
async function targetAsm(target: "linux" | "c64" | "vic20" | "amiga", source: string) {
    const result = await compileCazzillo({
        files: { ...libFiles, "probe.cazz": source },
        entry: "probe.cazz", target, logLevel: "quiet",
    });
    const errors = result.diagnostics.filter(d => !d.warning);
    return { asm: result.asm, errors: errors.map(d => d.message) };
}

const PROGRAM = `include "lib/std.cazz"
loop i 10 [
  if i = 3 [loop-next]
  if i = 6 [loop-exit]
  print i
]
'nums array [10 20 30 40]
foreach nums 'i' 'v' [
  if v = 20 [loop-next]
  if v = 40 [loop-exit]
  print v
]
print 99
`;
for (const target of ["linux", "c64", "vic20", "amiga"] as const) {
    const { asm, errors } = await targetAsm(target, PROGRAM);
    check(`${target} compiles with jumps`,
        errors.length === 0 && asm.includes("loop-exit")
        && asm.includes("loop-next"),
        `errors=${errors.join("; ")}`);
}

// A counted loop without loop-next keeps no marker:
// the asm is the same as the hand-written while form
// the macro expands to, step label included nowhere.
const counted = await targetAsm("linux", `include "lib/std.cazz"
loop i 3 [print i]
`);
check("counted loop without next has no step label",
    counted.errors.length === 0
    && !counted.asm.includes("loop_step"),
    `errors=${counted.errors.join("; ")}`);

if (failures > 0) {
    console.log(`loop_jump_probe: ${failures} failure(s)`);
    Deno.exit(1);
}
console.log("loop_jump_probe: all ok");
