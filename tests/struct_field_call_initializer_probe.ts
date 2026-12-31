// Struct field initializer that is a bare call probe
// (Giulia, 2026-12-31, from Carlo's native phase):
// in a struct construction, a field initializer that
// is a call without brackets,
//   new Box ['a closed 'b ""]
//   new Box ['a dbl 21 'b 0]
// must call the word, exactly as the bracketed form
// ['a [closed] ...] and the same initializer in an
// ordinary definition ('x closed) already did, and
// as linux/x86 codegen always did. The simulator
// instead died with stack underflow on a zero-argument
// call and silently stored the argument on a call
// with arguments ('a dbl 21 stored 21, not 42).
//
// Root cause: the record sim evaluates each component
// expression with a recursive sim() whose root token
// is the component itself. For a bare call that root
// is the call token, and a call's sim returns the
// jump into the function body -- but the sim loop
// broke on "root token executed" before following
// any jump, so the body never ran. The loop now
// follows a jump out of the root and stops when the
// callee's return jump lands back on the root call,
// instead of stepping to the root's sibling/parent,
// which belong to the outer walk. This probe pins:
//   - zero-argument call, first and last field;
//   - call with an argument (result, not argument);
//   - string and derived-type results (the original
//     'sock socket-closed 'reason "" shape);
//   - nested record returned by the call;
//   - recursive, tail-recursive and early-return
//     callees (their return jumps land on the root);
//   - a captured local function as the callee;
//   - the bracketed form still agreeing.
//
// Run: deno run --allow-all tests/struct_field_call_initializer_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim } from "../src/sim.ts";

function probe(source: string): { ok: boolean; error: string; output: string } {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    const filename = "probe.cazz";
    const lines: string[] = [];
    const originalLog = console.log;
    try {
        const program = tokenizeProgram(source, filename, S.vocabulary, "sim");
        const ast = parse(S.vocabulary, program, filename);
        optimizeSecondPass(ast);
        checkForUnusedCode(ast);
        buildLinks(ast, undefined);
        console.log = (...args: unknown[]) => lines.push(args.join(" "));
        try {
            sim(S.vocabulary, ast, false);
        } finally {
            console.log = originalLog;
        }
        return { ok: true, error: "", output: lines.join("\n") };
    } catch (e) {
        console.log = originalLog;
        const diag = (S.hostDiagnostics ?? [])[0];
        return {
            ok: false,
            error: diag?.message ?? (e as Error).message,
            output: lines.join("\n"),
        };
    } finally {
        S.hostDiagnostics = null;
    }
}

const HEAD = `include "lib/std.cazz"\nstruct Box ['a Number 'b Number]\n`;
const cases: { name: string; source: string; output: string }[] = [
    {
        name: "zero-argument call, first field",
        source: `include "lib/std.cazz"\nstruct Box ['a Number 'b String 'c Number]\n'closed :[ 42 ]\n'x new Box ['a closed 'b "" 'c 0]\nprint x -> a\nprint x -> b #\nprint x -> c\n`,
        output: "42\n0\n0",
    },
    {
        name: "zero-argument call, last field",
        source: `${HEAD}'closed :[ 42 ]\n'x new Box ['a 1 'b closed]\nprint x -> a\nprint x -> b\n`,
        output: "1\n42",
    },
    {
        name: "call with argument stores the result, not the argument",
        source: `${HEAD}'dbl :['n Number n * 2]\n'x new Box ['a dbl 21 'b 0]\nprint x -> a\nprint x -> b\n`,
        output: "42\n0",
    },
    {
        name: "bracketed call still agrees",
        source: `${HEAD}'closed :[ 42 ]\n'x new Box ['a [closed] 'b 0]\nprint x -> a\nprint x -> b\n`,
        output: "42\n0",
    },
    {
        name: "string result",
        source: `include "lib/std.cazz"\nstruct Box ['a String 'b Number]\n'hi :[ "ciao" ]\n'x new Box ['a hi 'b 0]\nprint x -> a\nprint x -> b\n`,
        output: "ciao\n0",
    },
    {
        name: "derived result, the socket-closed shape",
        source: `include "lib/std.cazz"\nderive Sock SNumber\nstruct Box ['a Sock 'b String]\n'closed :[ -1 !sn !Sock ]\n'x new Box ['a closed 'b ""]\nprint [x -> a] !SNumber\nprint x -> b #\n`,
        output: "-1\n0",
    },
    {
        name: "nested record returned by the call",
        source: `include "lib/std.cazz"\nstruct Inner ['v Number]\nstruct Box ['a Inner 'b Number]\n'mk :[ new Inner ['v 42] ]\n'x new Box ['a mk 'b 0]\nprint x -> a -> v\nprint x -> b\n`,
        output: "42\n0",
    },
    {
        name: "recursive callee",
        source: `${HEAD}'fact :['n Number either n <= 1 [1] [n * fact n - 1] ]\n'x new Box ['a fact 5 'b 0]\nprint x -> a\n`,
        output: "120",
    },
    {
        name: "tail-recursive callee",
        source: `${HEAD}'count :['n Number either n = 0 [42] [count n - 1] ]\n'x new Box ['a count 1000 'b 0]\nprint x -> a\n`,
        output: "42",
    },
    {
        name: "early-return callee",
        source: `${HEAD}'f :['n Number if n = 0 [return 42] 0 ]\n'x new Box ['a f 0 'b 0]\nprint x -> a\nprint x -> b\n`,
        output: "42\n0",
    },
    {
        name: "captured local function as callee",
        source: `${HEAD}'make :['base Number\n  'inner :[ base + 1 ]\n  new Box ['a inner 'b base] ]\n'x make 41\nprint x -> a\nprint x -> b\n`,
        output: "42\n41",
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const pass = result.ok && result.output === testCase.output;
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok
            ? `output ${JSON.stringify(result.output)} expected ${JSON.stringify(testCase.output)}`
            : result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `struct field call initializer probe: ${cases.length}/${cases.length}`
    : `struct field call initializer probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
