// Field path probe: s/nome reads a struct field and
// s/nome: assigns it (Perekk, 2027-01-02). The attached
// slash is a tokenizer path divider, not division
// (a / b keeps its spaces); the component after it is
// the literal field name as written, never a variable
// or a string, resolved at compile time against the
// struct definition at the arrow's old highest
// priority. The old s -> nome form is gone.
//
// Run: deno run --allow-all tests/field_path_probe.ts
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

const STRUCTS = `
struct Coord ['x Number 'y Number]
struct Point ['label String 'loc Coord 'n Number]
'p new Point ['label "P1" 'loc new Coord ['x 1 'y 2] 'n 10]
`;

// Read, assign, nested path, bracketed base.
expectOut("read and nested path", `${STRUCTS}
print p/n
print p/loc/x
print p/loc/y`, "10\n1\n2");
expectOut("assign through path", `${STRUCTS}
p/n: 42
p/loc/x: 9
print p/n
print p/loc/x`, "42\n9");
expectOut("bracketed base", `${STRUCTS}
print [p/loc]/y
[p/loc]/y: 7
print p/loc/y`, "2\n7");
expectOut("array element base", `${STRUCTS}
'pts array [p]
print [pts at 0]/n
[pts at 0]/n: 3
print p/n`, "10\n3");

// Highest priority, like the old arrow: the path binds
// before arithmetic and comparisons, no brackets.
expectOut("path priority in expression", `${STRUCTS}
print p/loc/x + p/loc/y * 10
print p/n = 10`, "21\nY");

// Spaced division is untouched, and a variable that
// happens to share the field's name does not interfere:
// the component is literal.
expectOut("spaced division intact", `
'a 20
'b 4
print a / b`, "5");
expectOut("component is literal, not the variable", `${STRUCTS}
'x 999
print p/loc/x
print x`, "1\n999");

// Syntax fields read through the same path.
expectOut("syntax fields through path", `
'm :['e Syntax Number
  print e/tipo
  '[{e} + 1] !syntax
]
print m 41`, "Number\n42");

// A macro template carrying a field path materialises
// and re-tokenises as a path, not as a division.
expectOut("macro template with field path", `${STRUCTS}
'leggi :[ '[p/n * 2] ]
print leggi
'doppio-n :['q Syntax Point '[ {q}/n * 2 ] !syntax]
print doppio-n p`, "20\n20");

// The division operator can still be defined as an
// overload binder ('/ in decimal/sharp-real).
expectOut("division overload binder still defines", `
include "lib/decimal.cazz"
print 1`, "1");

// Errors are clear and at compile time.
expectError("unknown field is an error", `${STRUCTS}
print p/zzz`, "is not part of");
expectError("non-struct base is an error", `
'n 5
print n/x`, "is not a struct");
expectError("mixed spacing after slash is an error", `${STRUCTS}
print p/ n`, "written attached");
expectError("mixed spacing before slash is an error", `${STRUCTS}
print p /n`, "written attached");
expectError("string component is an error", `${STRUCTS}
print p/"n"`, "is not a literal field name");
expectError("old arrow form is gone", `${STRUCTS}
print p -> n`, "unknown word '->'");

// Real targets compile the same program.
const PROGRAM = `include "lib/std.cazz"
struct Coord ['x Number 'y Number]
struct Point ['loc Coord 'n Number]
'p new Point ['loc new Coord ['x 1 'y 2] 'n 10]
p/loc/x: p/loc/x + p/n
print p/loc/x
`;
for (const target of ["linux", "c64"] as const) {
    const result = await compileCazzillo({
        files: { ...libFiles, "probe.cazz": PROGRAM },
        entry: "probe.cazz", target, logLevel: "quiet",
    });
    const errors = result.diagnostics.filter(d => !d.warning);
    check(`${target} compiles field path`,
        errors.length === 0 && result.asm.length > 0,
        `errors=${errors.map(d => d.message).join("; ")}`);
}

if (failures > 0) {
    console.log(`field_path_probe: ${failures} failure(s)`);
    Deno.exit(1);
}
console.log("field_path_probe: all ok");
