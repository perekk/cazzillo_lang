// Flat array Word splice inside !syntax templates
// (Perekk, 2026-12-27): an array Word is a token
// sequence, so {pezzi} inserts flat, with no block
// around it, and the surrounding template regroups
// across the splice -- template precedence can capture
// the spliced tokens. A programmer who wants a boundary
// writes the brackets in the template. This is
// deliberately different from a Syntax splice, which
// enters as one grouped tree, and from the old quoted
// template, whose exact splice keeps its group boundary.
// Spliced tokens keep their provenance and hygiene
// marks: captured names resolve at the call site,
// template names where the macro is defined. Tokens
// that do not balance against the template, an empty
// splice in expression position, and a type mismatch
// are clear errors at the splice.
//
// Run: deno run --allow-all tests/macro_array_word_syntax_probe.ts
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

const HEAD = `include "lib/std.cazz"\n'x 10\n`;
type Case = { name: string; source: string; error?: string; output?: string };
const cases: Case[] = [
    // The motivating form: captured expression spliced
    // flat into a !syntax template.
    {
        name: "flat splice expression",
        source: `${HEAD}'mia :['pezzi array Word Number '[print {pezzi}] !syntax]\nmia x + 1`,
        output: "11",
    },
    // Flat means flat: template precedence captures the
    // spliced tokens, x + 1 * 2, by design.
    {
        name: "flat splice precedence",
        source: `${HEAD}'doppia :['pezzi array Word Number '[{pezzi} * 2] !syntax]\nprint doppia x + 1`,
        output: "12",
    },
    // Brackets in the template are the boundary, when
    // the programmer wants one: [x + 1] * 2.
    {
        name: "brackets in template are the boundary",
        source: `${HEAD}'doppia :['pezzi array Word Number '[[{pezzi}] * 2] !syntax]\nprint doppia x + 1`,
        output: "22",
    },
    // A statement sequence splices flat in statement
    // position; an empty splice there is nothing.
    {
        name: "statement sequence",
        source: `${HEAD}'seq :['pezzi array Word any '[{pezzi} print 3] !syntax]\nseq [print 1 print 2]`,
        output: "1\n2\n3",
    },
    {
        name: "empty splice in statement position",
        source: `${HEAD}'seq :['pezzi array Word any '[{pezzi} print 3] !syntax]\nseq '[]`,
        output: "3",
    },
    // Empty in expression position: clear error at the
    // splice, naming the missing parameter.
    {
        name: "empty splice in expression position",
        source: `${HEAD}'m :['pezzi array Word any '[print {pezzi}] !syntax]\nm '[]`,
        error: "{pezzi} spliced flat into the !syntax template does not regroup there (the splice is empty)",
    },
    // Unbalanced spliced tokens: clear error at the
    // splice, not a bare bracket complaint.
    {
        name: "unbalanced spliced tokens",
        source: `${HEAD}'m :['n Number
  'w "[ [ print 10" !word
  'campi '[{w}]
  '[{campi}] !syntax]
m 10`,
        error: "{campi} splices unbalanced tokens into the !syntax template",
    },
    // Hygiene: the captured tmp is the caller's, the
    // template tmp is the template's; neither captures
    // the other. 100 + 1, not 1 + 1.
    {
        name: "hygiene shadowing",
        source: `${HEAD}'tmp 100
'm :['pezzi array Word Number '[ ['tmp 1 print {pezzi} + tmp] ] !syntax]
m tmp`,
        output: "101",
    },
    // An accumulator built in the macro body splices
    // flat too, its authored names resolving where the
    // macro is defined.
    {
        name: "accumulator splice",
        source: `${HEAD}'m :['n Number
  'campi '[print {n}]
  campi: '[{campi} print {n} + 1]
  '[{campi}] !syntax]
m 10`,
        output: "10\n11",
    },
    // Declared capture type is validated: a Bool where
    // array Word Number is declared is a signature
    // error naming both types, no any leaking.
    {
        name: "declared type mismatch",
        source: `${HEAD}'m :['pezzi array Word Number '[print {pezzi}] !syntax]\nm true`,
        error: "m(Array of Word of type number)",
    },
    // The binder forms are for one name, not a sequence.
    {
        name: "binder form refused",
        source: `${HEAD}'m :['pezzi array Word any '['{pezzi} print 1] !syntax]\nm '[x]`,
        error: "splice it as a token sequence",
    },
    // Invariants: a Syntax splice still enters as one
    // tree, so the same shape keeps its boundary.
    {
        name: "syntax splice keeps its boundary",
        source: `${HEAD}'doppia :['e Syntax Number '[{e} * 2] !syntax]\nprint doppia x + 1`,
        output: "22",
    },
    // The old quoted template keeps its group boundary:
    // twice x + 1 is [x + 1] + [x + 1].
    {
        name: "old quoted template boundary unchanged",
        source: `${HEAD}'twice :['e array Word Number '[ {e} + {e} ]]\nprint twice x + 1`,
        output: "22",
    },
    // Array Syntax still splices as a sequence of nodes.
    {
        name: "array syntax splice unchanged",
        source: `${HEAD}'tutti :['arms array Syntax any '[print [{arms}]] !syntax]\ntutti [ 10 ]`,
        output: "10",
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const pass = testCase.error === undefined
        ? result.ok && result.output === testCase.output
        : !result.ok && result.error.includes(testCase.error);
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok ? `output ${JSON.stringify(result.output)}` : result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `macro array word syntax probe: ${cases.length}/${cases.length}`
    : `macro array word syntax probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
