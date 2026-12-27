// --show-macro-expansion regression probe: the named
// macro's rewrites print step by step, each step separated
// by a horizontal rule and pretty-printed as indented
// Cazzillo source; simple values stay inline after :=
// or =, complex templates keep their indented block. The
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
import {
    S, parseMacroTraceFilter, resetCompilerState, splitMacroTraceEntries,
} from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { parse, tokenizeProgram } from "../src/parser.ts";

function run(source: string, show: string[]): string {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.showMacroExpansion = show.map(entry => {
        const filter = parseMacroTraceFilter(entry);
        if (filter === undefined) throw new Error("bad filter " + entry);
        return filter;
    });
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
        S.showMacroExpansion = [];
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
check("call site step, section rule",
    /── chiamata ─{10,}/.test(traced));
check("arguments step, inline values",
    traced.includes("argomenti come li riceve la macro")
    && traced.includes("\n  v = x\n")
    && traced.includes("\n  arms =\n    1\n    [ print 10 ]\n    'else'\n    [ print 20 ]\n"));
check("no grouped body in default", !traced.includes("corpo (raggruppato"));
check("body execution accumulates result",
    traced.includes("result := [ print 20 ]")
    && /either \[ __g\d+ = 1 \]/.test(traced)
    && !traced.includes("case_handled"));
check("simple assignments inline",
    traced.includes("\n  i := 4\n")
    && traced.includes("\n  label := 'else'\n")
    && traced.includes("\n  corpo := [ print 20 ]\n")
    && traced.includes("\n  is-else := true\n")
    && traced.includes("\n  label := 1\n"));
check("complex template stays a block",
    /\n  result :=\n    either \[ __g\d+ = 1 \]\n    \[ print 10 \]/.test(traced));
check("horizontal rule between assignment steps",
    traced.split("\n  " + "─".repeat(36) + "\n").length >= 20);
check("no internal temporaries in default assignments",
    !/__\w+ :=/.test(traced));
check("returned template step", traced.includes("template ritornato dal corpo"));
check("hygiene renaming step",
    traced.includes("rinomina hygiene") && traced.includes("(nessuna)"));
check("final expansion step", traced.includes("espansione finale"));
check("unnamed nested summarized inline, not traced",
    !traced.includes("macro print — espansione")
    && !traced.includes("macro either — espansione"));
check("default is compact", traced.split("\n").length < 160);

// NAME:full brings back grouped body and temporaries;
// unnamed nested expansions stay summarized.
const full = run(CASE2, ["case:full"]);
check("full shows grouped body with streq",
    full.includes("corpo (raggruppato") && full.includes("__d1_streq"));
check("full shows internal temporaries", /__h\d+_\d+_ok :=/.test(full));
check("full keeps unnamed nested summarized",
    !full.includes("macro print — espansione"));

// Naming a nested macro gives it the complete trace.
const named = run(CASE2, ["case", "print"]);
check("named nested traced in full",
    named.includes("macro print — espansione")
    && !named.includes("↳ macro print"));
check("other nested still summarized",
    !named.includes("macro either — espansione"));

// Recursive descent of the named macro stays complete.
const fatt = run(FATT, ["fatt-macro"]);
check("recursive descent indented",
    fatt.includes("\n  macro fatt-macro — espansione")
    && fatt.includes("\n    macro fatt-macro — espansione"));
check("descent templates", fatt.includes("3 * [ fatt-macro 3 - 1 ]")
    && fatt.includes("2 * [ fatt-macro 2 - 1 ]"));

const silent = run(CASE2, []);
check("no flag, no output", silent === "");
check("no filters, no suppressed summary",
    !traced.includes("soppresse dai filtri"));

// Signature filter: only the named overload traces, the
// others are counted in the closing summary.
const OVERLOADS = `
include "lib/std.cazz"
'mostra :['n Number '[ print {n} ]]
'mostra :['b Bool '[ print 9 ]]
mostra 1
mostra true
mostra 2
`;
const byNumber = run(OVERLOADS, ["mostra[Number]"]);
check("signature filter shows only that overload",
    byNumber.split("macro mostra — espansione").length === 3);
check("suppressed counted in summary",
    byNumber.includes("riepilogo trace")
    && byNumber.includes("1 espansione di mostra soppresse dai filtri"));
const byString = run(OVERLOADS, ["mostra[Bool]"]);
check("other overload, other count",
    byString.split("macro mostra — espansione").length === 2
    && byString.includes("2 espansioni di mostra soppresse dai filtri"));
const byFull = run(OVERLOADS, ["mostra[Number]:full"]);
check("signature combines with :full",
    byFull.includes("corpo (raggruppato")
    && byFull.split("macro mostra — espansione").length === 3);
const byBoth = run(OVERLOADS, ["mostra[Number]", "mostra[Bool]"]);
check("two signature filters show both, nothing suppressed",
    byBoth.split("macro mostra — espansione").length === 4
    && !byBoth.includes("soppresse dai filtri"));

// Short captured type and long declared form select the
// same capture overload; the wrong capture kind matches
// nothing and says so in the summary.
const CAPTURES = `
include "lib/std.cazz"
'tag :['a array Word Number '[ print {a} ]]
'tag :['a array Word String '[ print {a} ]]
tag 1
tag "x"
`;
const shortForm = run(CAPTURES, ["tag[Number]"]);
check("short captured type selects the overload",
    shortForm.split("macro tag — espansione").length === 2
    && shortForm.includes("1 espansione di tag soppresse dai filtri"));
const longForm = run(CAPTURES, ["tag[array Word Number]"]);
check("long declared form selects the same overload",
    longForm.split("macro tag — espansione").length === 2);
const wrongKind = run(CAPTURES, ["tag[Syntax Number]"]);
check("wrong capture kind matches nothing, counted",
    !wrongKind.includes("macro tag — espansione")
    && wrongKind.includes("2 espansioni di tag soppresse dai filtri"));

// cond's declared parameter, spelled long.
const COND = `
include "lib/std.cazz"
cond [ true [print 1] ]
`;
const condTraced = run(COND, ["cond[array Syntax any]"]);
check("cond[array Syntax any] traces cond",
    condTraced.includes("macro cond — espansione"));

// Position filter: one call site, name optional.
const PING = "include \"lib/std.cazz\"\n'ping :['n Number '[ print {n} ]]\n"
    + "ping 1\n"
    + "ping 2\n";
const atSite = run(PING, ["@probe.cazz:3:1"]);
check("position without name traces that call only",
    atSite.split("macro ping — espansione").length === 2
    && atSite.includes("probe.cazz:3:1"));
const namedSite = run(PING, ["ping@probe.cazz:4:1"]);
check("position with name traces that call, suppresses the other",
    namedSite.split("macro ping — espansione").length === 2
    && namedSite.includes("probe.cazz:4:1")
    && namedSite.includes("1 espansione di ping soppresse dai filtri"));
const suffixSite = run(PING, ["ping@probe.cazz:3:1", "mostra[Number]"]);
check("position combines in a list with a signature filter",
    suffixSite.split("macro ping — espansione").length === 2);

// Entry parsing: comma list keeps signature commas, and
// malformed entries are refused, never guessed.
check("comma list respects signature brackets",
    JSON.stringify(splitMacroTraceEntries("<[Real,Real],cond:full"))
        === JSON.stringify(["<[Real,Real]", "cond:full"]));
check("signature entry parses",
    JSON.stringify(parseMacroTraceFilter("<[Real,Real]:full"))
        === JSON.stringify({
            name: "<", signature: ["Real", "Real"], full: true,
        }));
check("position entry parses without name",
    JSON.stringify(parseMacroTraceFilter("@probe.cazz:3:12"))
        === JSON.stringify({
            position: { file: "probe.cazz", row: 3, col: 12 },
            full: false,
        }));
for (const bad of ["", ":full", "mostra[Number", "mostra[]x",
    "mostra[Number,,String]", "@probe.cazz:3", "@probe.cazz:0:1",
    "@:3:12", "mo stra", "mostra:fullx", "[Number]"]) {
    check("malformed refused: " + JSON.stringify(bad),
        parseMacroTraceFilter(bad) === undefined);
}

console.log(failures === 0
    ? "macro expansion trace probe: all ok"
    : `macro expansion trace probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
