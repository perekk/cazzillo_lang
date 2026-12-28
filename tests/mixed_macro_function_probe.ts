// Mixed macro/function overload probe: one name may
// carry a macro signature for one parameter type and
// ordinary function signatures for others, in either
// definition order. The library shape is !r in
// lib/sharp-real.cazz: a String macro that parses the
// literal at compile time, beside Number/SNumber/Byte
// functions that convert at runtime -- 90 !r must call
// the function, "90" !r must expand the macro. The
// reverse order is drop: scalar functions in
// lib/core.cazz, then a capture macro overload for a
// derived type in lib/sharp-real.cazz. Macro-ness is
// a property of the signature the call selects, not
// of the name.
//
// Run: deno run --allow-all tests/mixed_macro_function_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim } from "../src/sim.ts";

type Result = { ok: boolean; error: string; output: string };
function probe(source: string): Result {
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
        const diags = (S.hostDiagnostics ?? []).map(d => d.message).join("; ");
        return { ok: false, error: diags || (e as Error).message, output: lines.join("\n") };
    } finally {
        S.hostDiagnostics = null;
    }
}

const HEAD = `include "lib/std.cazz"\n`;
type Case = { name: string; source: string; output?: string; error?: string };
const cases: Case[] = [
    {
        // The !r shape: macro signature first, then the
        // function signature. Every position: plain,
        // nested in a call, assignment, a runtime
        // variable operand, a bracketed expression.
        name: "postfix, macro first",
        source: `${HEAD}'conv :[ postfix priority 120 's String '[ 111 ] ]
'conv :[ postfix priority 120 'n Number n + 1 ]
'doppio :['x Number x * 2]
'f :['n Number n conv]
print 90 conv
print "90" conv
print doppio 90 conv
'x 90 conv
print x
print f 90
print [40 + 50] conv
loop i 2 [print 90 conv]
loop i 2 [print "90" conv]`,
        output: "91\n111\n182\n91\n91\n91\n91\n91\n111\n111",
    },
    {
        // The function signature may recurse: it is
        // pre-registered like any recursive function,
        // although a macro signature came first.
        name: "recursive function after macro",
        source: `${HEAD}'fatt :[ 's String '[ 111 ] ]
'fatt :[ 'n Number either n = 0 [1] [n * fatt n - 1] ]
print fatt 5
print fatt "x"`,
        output: "120\n111",
    },
    {
        name: "recursive macro after macro",
        source: `${HEAD}'fatt :[ 's String '[ 111 ] ]
'fatt :['n Number 'result '[1] if n > 0 [result: '[ {n} * [fatt {n} - 1]]] result]
print fatt 5
print fatt "x"`,
        output: "120\n111",
    },
    {
        name: "postfix, function first",
        source: `${HEAD}'conv :[ postfix priority 120 'n Number n + 1 ]
'conv :[ postfix priority 120 's String '[ 111 ] ]
'f :['n Number n conv]
print 90 conv
print "90" conv
print f 90`,
        output: "91\n111\n91",
    },
    {
        name: "prefix, macro first",
        source: `${HEAD}'conv :[ 's String '[ 111 ] ]
'conv :[ 'n Number n + 1 ]
print conv 90
print conv "90"`,
        output: "91\n111",
    },
    {
        name: "prefix, function first",
        source: `${HEAD}'conv :[ 'n Number n + 1 ]
'conv :[ 's String '[ 111 ] ]
print conv 90
print conv "90"`,
        output: "91\n111",
    },
    {
        name: "infix, macro first",
        source: `${HEAD}'somma :[ infix priority 80 'a String 'b String '[ 111 ] ]
'somma :[ infix priority 80 'a Number 'b Number a + b ]
print 40 somma 2
print "x" somma "y"`,
        output: "42\n111",
    },
    {
        // The drop shape: core scalar functions first,
        // then a capture macro for a derived type.
        name: "capture macro after functions (drop)",
        source: `${HEAD}derive Peso Long
'drop :[ 'a array Word Peso '[ ] ]
'p 5 !l !Peso
drop p
drop 5
print 7`,
        output: "7",
    },
    {
        name: "no matching signature is a clear error",
        source: `${HEAD}'conv :[ postfix priority 120 's String '[ 111 ] ]
'conv :[ postfix priority 120 'n Number n + 1 ]
print true conv`,
        error: "conv",
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const pass = testCase.error !== undefined
        ? !result.ok && result.error.includes(testCase.error)
            && !result.error.includes("''")
        : result.ok && result.output === testCase.output;
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok ? `output '${result.output}'` : result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `mixed macro/function probe: ${cases.length}/${cases.length}`
    : `mixed macro/function probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
