// --show-macro-expansion regression probe: the named
// macro's rewrites print step by step, visually separated
// and pretty-printed as indented Cazzillo source. The
// compact default shows call, arguments, author-local
// assignments, returned template, hygiene renaming and
// final expansion, with unnamed nested expansions
// summarized indented; NAME:full adds the grouped body
// and the internal __ temporaries; naming a nested macro
// gives it the complete trace; without the flag nothing
// prints.
//
// Run: deno run --allow-all tests/macro_expansion_trace_probe.ts

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { parse, tokenizeProgram } from "../src/parser.ts";

function run(source: string, show: string[]): string {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.showMacroExpansion = new Set(
        show.map(entry => entry.endsWith(":full")
            ? entry.slice(0, -":full".length) : entry));
    S.showMacroExpansionFull = new Set(
        show.filter(entry => entry.endsWith(":full"))
            .map(entry => entry.slice(0, -":full".length)));
    S.vocabulary = createVocabulary();
    const lines: string[] = [];
    const original = console.log;
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    try {
        const program = tokenizeProgram(source, "probe.cazz", S.vocabulary, "sim");
        parse(S.vocabulary, program, "probe.cazz");
    } finally {
        console.log = original;
        S.hostDiagnostics = null;
        S.showMacroExpansion = new Set();
        S.showMacroExpansionFull = new Set();
    }
    return lines.join("\n");
}

const CASE2 = `
include "lib/std.cazz"
'x 1
case x [ 1 [print 10] else [print 20] ]
case x [ 1 [print 30] else [print 40] ]
`;

const FATT = `
include "lib/std.cazz"
'fatt-macro :['n Number
  'result '[1]
  if n > 0 [result: '[ {n} * [fatt-macro {n} - 1]]]
  result
]
print fatt-macro 3
`;

let failures = 0;
const check = (name: string, condition: boolean) => {
    console.log((condition ? "ok   " : "FAIL ") + name);
    if (!condition) failures++;
};

// Compact default.
const traced = run(CASE2, ["case"]);
check("two case expansions", traced.split("macro case — espansione").length === 3);
check("call site step", traced.includes("── chiamata ──"));
check("arguments step", traced.includes("argomenti come li riceve la macro"));
check("no grouped body in default", !traced.includes("corpo (raggruppato"));
check("body execution accumulates result",
    traced.includes("result :=") && traced.includes("'case_handled false"));
check("no internal temporaries in default assignments",
    !/__\w+ :=/.test(traced));
check("returned template step", traced.includes("template ritornato dal corpo"));
check("hygiene renaming step",
    traced.includes("rinomina hygiene") && traced.includes("case_handled  →"));
check("final expansion step", traced.includes("espansione finale"));
check("unnamed nested summarized, not traced",
    traced.includes("\n  ↳ macro print →")
    && traced.includes("\n  ↳ macro and →")
    && !traced.includes("macro print — espansione")
    && !traced.includes("macro and — espansione"));
check("default is compact", traced.split("\n").length < 229);

// NAME:full brings back grouped body and temporaries;
// unnamed nested expansions stay summarized.
const full = run(CASE2, ["case:full"]);
check("full shows grouped body with streq",
    full.includes("corpo (raggruppato") && full.includes("__d1_streq"));
check("full shows internal temporaries", /__h\d+_\d+_ok :=/.test(full));
check("full keeps unnamed nested summarized",
    full.includes("\n  ↳ macro print →")
    && !full.includes("macro print — espansione"));

// Naming a nested macro gives it the complete trace.
const named = run(CASE2, ["case", "print"]);
check("named nested traced in full",
    named.includes("\n  macro print — espansione")
    && !named.includes("↳ macro print"));
check("other nested still summarized", named.includes("\n  ↳ macro and →"));

// Recursive descent of the named macro stays complete.
const fatt = run(FATT, ["fatt-macro"]);
check("recursive descent indented",
    fatt.includes("\n  macro fatt-macro — espansione")
    && fatt.includes("\n    macro fatt-macro — espansione"));
check("descent templates", fatt.includes("3 * [ fatt-macro 3 - 1 ]")
    && fatt.includes("2 * [ fatt-macro 2 - 1 ]"));

const silent = run(CASE2, []);
check("no flag, no output", silent === "");

console.log(failures === 0
    ? "macro expansion trace probe: all ok"
    : `macro expansion trace probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
