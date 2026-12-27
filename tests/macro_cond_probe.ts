// Cond arm-shape probe (Syntax prototype): the arms
// arrive grouped as Syntax elements, so a condition is
// written as it reads -- unbracketed, bracketed whole,
// mixed arm by arm, bracketed subexpressions included.
// A body without a condition, a condition without a
// body, a non-block body and a non-Bool condition are
// clear errors on the caller's node, never internal
// errors inside lib/std.cazz.
//
// Run: deno run --allow-all tests/macro_cond_probe.ts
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

const HEAD = `include "lib/std.cazz"\n'x 1\n'a 2\n'b 1\n'vero :['e array Word Number '[ [{e}] = 1]]\n'numero :['e array Word Number '[ [{e}] + 1]]\n`;
const BODY = "cond: arm body without a condition; write cond [ x = 1 [...] true [...] ]";
const COND = "cond: condition without a body; write cond [ x = 1 [...] true [...] ]";
const BLOCK = "cond: arm body must be a block; write cond [ x = 1 [...] true [...] ]";
const BOOL = "cond: condition must be Bool; write cond [ x = 1 [...] true [...] ]";

type Case = { name: string; source: string; error?: string; row?: number; col?: number };
const cases: Case[] = [
    // Both condition forms parse, mixed and in value position.
    { name: "unbracketed", source: `${HEAD}cond [ x = 1 [print 10] true [print 30] ]` },
    { name: "bracketed whole", source: `${HEAD}cond [ [x = 1] [print 10] [x = 2] [print 20] true [print 30] ]` },
    { name: "mixed arms", source: `${HEAD}cond [ [x = 2] [print 20] x = 1 [print 10] true [print 30] ]` },
    { name: "bracketed value", source: `${HEAD}print cond [ [x = 1] [10] true [30] ]` },
    { name: "bracketed true else", source: `${HEAD}print cond [ [x = 2] [20] [true] [30] ]` },
    { name: "compound unbracketed", source: `${HEAD}cond [ a > 1 and b < 2 [print 10] true [print 20] ]` },
    { name: "bracketed subexpression", source: `${HEAD}cond [ [a > 1] and [b < 2] [print 10] true [print 20] ]` },
    { name: "bracketed subexpression after and", source: `${HEAD}cond [ a > 1 and [b < 2] [print 10] true [print 20] ]` },
    { name: "no match, no else", source: `${HEAD}cond [ x = 2 [print 99] ]` },
    // Bracketed macro conditions carry their produced
    // type: Bool macro accepted, Number macro rejected
    // by cond itself on the bracketed node.
    { name: "bracketed bool macro", source: `${HEAD}cond [ [vero x] [print 10] true [print 20] ]` },
    // Produced type not provable in capture reads any,
    // never Syntax any: cond accepts and either
    // validates the expansion where it regroups.
    { name: "bracketed unknown macro", source: `${HEAD}'eco :['e array Word any '[{e}]]\ncond [ [eco '[x = 1]] [print 10] true [print 20] ]` },
    {
        name: "bracketed number macro",
        source: `${HEAD}cond [ [numero x] [print 10] true [print 20] ]`,
        error: BOOL, row: 7, col: 8,
    },
    {
        name: "bracketed number expression",
        source: `${HEAD}cond [ [x + 1] [print 10] true [print 20] ]`,
        error: BOOL, row: 7, col: 8,
    },
    // Malformed arms are clear errors on the caller's token.
    {
        name: "body without condition",
        source: `${HEAD}cond [ [print 10] true [print 20] ]`,
        error: BODY, row: 7, col: 24,
    },
    {
        name: "second body without condition",
        source: `${HEAD}cond [ x = 1 [print 10] [print 20] true [print 30] ]`,
        error: BODY, row: 7, col: 41,
    },
    {
        name: "condition without body",
        source: `${HEAD}cond [ x = 1 ]`,
        error: COND, row: 7, col: 10,
    },
    {
        name: "body not a block",
        source: `${HEAD}cond [ x = 1 print 10 true [print 20] ]`,
        error: BLOCK, row: 7, col: 14,
    },
    {
        name: "condition not Bool",
        source: `${HEAD}cond [ x + 1 [print 10] true [print 20] ]`,
        error: BOOL, row: 7, col: 10,
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const pass = testCase.error === undefined
        ? result.ok
        : !result.ok && result.error === testCase.error &&
            result.row === testCase.row && result.col === testCase.col;
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok ? "parsed" : `${result.error} at ${result.row}:${result.col}`}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `macro cond probe: ${cases.length}/${cases.length}`
    : `macro cond probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
