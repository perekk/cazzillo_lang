// Ternary as an infix Syntax macro (Perekk's form):
//   'a eta >= 18 ? ["maggiorenne"] : ["minorenne"]
// The branches are blocks, so the grammar is fixed and
// unambiguous: condition, block, marker, block. The
// definition below is the whole operator -- it lives in
// this probe, not in the library, until Perekk decides
// it belongs there. What the engine owes it is general,
// not sewn on the ternary: an infix Syntax macro groups
// at its priority, the tighter operators on its left
// form the captured operand as written (">=", "and"),
// and a marker in a Syntax any parameter position -- an
// undefined word, or a bare ':' -- arrives as the
// lit-word node for the macro to validate, exactly as
// else does in the arms of case. A second infix macro
// with its own marker (..) proves the mechanism is not
// specific to ? or :.
//
// Run: deno run --allow-all tests/macro_ternary_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { parse, tokenizeProgram } from "../src/parser.ts";

type Result = { ok: boolean; error: string; row: number; col: number };
function probe(source: string): Result {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    const filename = "probe.cazz";
    try {
        const program = tokenizeProgram(source, filename, S.vocabulary, "sim");
        parse(S.vocabulary, program, filename);
        return { ok: true, error: "", row: 0, col: 0 };
    } catch (e) {
        const diag = (S.hostDiagnostics ?? [])[0];
        return {
            ok: false,
            error: diag?.message ?? (e as Error).message,
            row: diag?.row ?? 0,
            col: diag?.col ?? 0,
        };
    } finally {
        S.hostDiagnostics = null;
    }
}

const HEAD = `include "lib/std.cazz"
'? :[infix priority 40 'condizione Syntax Bool 'vero array Syntax any 'sep Syntax any 'falso array Syntax any
  if [sep -> parola !str = "':'"]! [error sep "?: expected : between the branches"]
  '[either [{condizione}] [{vero}] [{falso}]] !syntax]
'eta 20
'patente true
`;

type Case = { name: string; source: string; error?: string; row?: number; col?: number };
const cases: Case[] = [
    // The exact form, value and statement position.
    { name: "exact form", source: `${HEAD}'a eta >= 18 ? ["maggiorenne"] : ["minorenne"]\nprint a` },
    { name: "statement form", source: `${HEAD}eta >= 18 ? [print "si"] : [print "no"]` },
    // The left operand is the whole tighter expression:
    // comparisons and and/or bind into the capture.
    { name: "compound condition", source: `${HEAD}print eta >= 18 and patente ? ["guida"] : ["no"]` },
    { name: "or condition", source: `${HEAD}print eta < 18 or patente ? ["si"] : ["no"]` },
    { name: "bracketed condition", source: `${HEAD}print [eta >= 18] ? ["si"] : ["no"]` },
    // Branches are block sequences: expressions, several
    // statements, a nested ternary in a branch.
    { name: "expression branches", source: `${HEAD}print eta >= 18 ? [eta + 1] : [eta - 1]` },
    { name: "multi-statement branch", source: `${HEAD}print eta >= 18 ? [print "si" 1] : [2]` },
    { name: "nested in branch", source: `${HEAD}print eta >= 18 ? [eta >= 21 ? ["birra"] : ["succo"]] : ["latte"]` },
    { name: "explicit marker", source: `${HEAD}print eta >= 18 ? ["a"] ':' ["b"]` },
    // A second infix DSL macro with its own marker,
    // followed by a block: the mechanism is general.
    {
        name: "second infix marker macro",
        source: `${HEAD}'tra :[infix priority 40 'v Syntax any 'lo array Syntax any 'sep Syntax any 'hi array Syntax any
  if [sep -> parola !str = "'..'"]! [error sep "tra: expected .. between the bounds"]
  '[ [{v}] >= [{lo}] and [{v}] <= [{hi}] ] !syntax]
print eta tra [18] .. [65]`,
    },
    // Clear errors on the caller's node.
    {
        name: "wrong marker",
        source: `${HEAD}print eta >= 18 ? ["a"] else ["b"]`,
        error: "?: expected : between the branches", row: 7, col: 25,
    },
    {
        name: "missing marker",
        source: `${HEAD}print eta >= 18 ? ["a"] ["b"]`,
        error: "the operator ? expects 4 parameters, but got 3",
    },
    {
        name: "missing else branch",
        source: `${HEAD}print eta >= 18 ? ["a"]`,
        error: "the operator ? expects 4 parameters, but got 2",
    },
    {
        name: "branch types disagree",
        source: `${HEAD}print eta >= 18 ? ["a"] : [2]`,
        error: "the then branch returns 'string'",
    },
    {
        name: "condition not bool",
        source: `${HEAD}print eta ? ["a"] : ["b"]`,
        error: "expects one of the following signatures",
    },
    {
        name: "branch not a block",
        source: `${HEAD}print eta >= 18 ? "a" : ["b"]`,
        error: "expects one of the following signatures",
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const pass = testCase.error === undefined
        ? result.ok
        : !result.ok && result.error.includes(testCase.error)
            && (testCase.row === undefined || result.row === testCase.row)
            && (testCase.col === undefined || result.col === testCase.col);
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok ? "parsed" : `${result.error} at ${result.row}:${result.col}`}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `macro ternary probe: ${cases.length}/${cases.length}`
    : `macro ternary probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
