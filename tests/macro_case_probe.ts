// Case arm-shape probe (Syntax): the value and the
// arms arrive grouped as Syntax elements, so a label
// is a whole expression -- 70000 !l, a Decimal
// expression, x + 1, bracketed whole -- and case works
// in value position with a final else, as cond does.
// Else is a contextual marker (the lit-word 'else'
// with tipo Word), not a reserved definition, and any
// other marker in label position is an error there.
// A label without a body, a body without a label, a
// non-block body, an else that is not last, a label of
// an incompatible kind and a value of a non-comparable
// type are clear errors on the caller's node, never
// internal errors inside lib/std.cazz.
//
// Run: deno run --allow-all tests/macro_case_probe.ts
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

const HEAD = `include "lib/std.cazz"\n'x 2\n's "ciao"\n'b true\n'y 200 !<\n`;
const DEC = `include "lib/decimal.cazz"\n'd 3 !d / 2 !d\n`;
const BODY = "case: arm body without a label; write case x [ 1 [...] else [...] ]";
const LABEL = "case: label without a body; write case x [ 1 [...] else [...] ]";
const BLOCK = "case: arm body must be a block; write case x [ 1 [...] else [...] ]";
const ELSE = "case: else must be the last arm; write case x [ 1 [...] else [...] ]";
const TYPE = "case: label type does not match the value; write case x [ 1 [...] else [...] ]";
const VALUE = "case: value type is not comparable; write case x [ 1 [...] else [...] ]";
const MARKER = "case: unknown marker in label position; write else [...]";

type Case = { name: string; source: string; error?: string; row?: number; col?: number };
const cases: Case[] = [
    // Value and statement forms, expression labels.
    { name: "value with else", source: `${HEAD}print case x [ 2 [20] else [30] ]` },
    { name: "statement no match no else", source: `${HEAD}case x [ 1 [print 10] ]` },
    { name: "long label inline", source: `${HEAD}print case 70000 !l [ 70000 !l [40] else [50] ]` },
    { name: "expression label", source: `${HEAD}print case 3 [ x + 1 [60] else [70] ]` },
    { name: "bracketed value and label", source: `${HEAD}print case [x + 1] [ [3] [60] else [70] ]` },
    { name: "bracketed else", source: `${HEAD}print case x [ 1 [10] [else] [20] ]` },
    { name: "explicit else marker", source: `${HEAD}print case x [ 1 [10] 'else' [20] ]` },
    { name: "bracketed explicit else marker", source: `${HEAD}print case x [ 1 [10] ['else'] [20] ]` },
    { name: "user else label", source: `${HEAD}'else 2\nprint else\nprint case x [ else [20] 'else' [30] ]` },
    { name: "string value", source: `${HEAD}print case s [ "ciao" [10] else [20] ]` },
    { name: "bool value", source: `${HEAD}print case b [ true [10] else [20] ]` },
    { name: "byte value number label", source: `${HEAD}print case y [ 200 [10] else [20] ]` },
    { name: "signed and wide labels", source: `${HEAD}print case 5 !sb [ 5 !sb [1] else [0] ] print case 5 !sn [ 5 !sn [1] else [0] ] print case 5 !sl [ 5 !sl [1] else [0] ] print case 5 !2l [ 5 !2l [1] else [0] ] print case 5 !s2l [ 5 !s2l [1] else [0] ]` },
    { name: "decimal label expression", source: `${DEC}print case d [ 3 !d / 2 !d [10] else [20] ]` },
    { name: "recursive function", source: `${HEAD}'fatt :['m Number case m [ 0 [1] else [m * [fatt m - 1]] ]]\nprint fatt 5` },
    { name: "two top-level case", source: `${HEAD}case x [ 2 [print 10] else [print 20] ]\ncase x [ 2 [print 30] else [print 40] ]` },
    // Produced type not provable in capture reads any:
    // case accepts and the comparison validates the
    // expansion where it regroups.
    { name: "any value", source: `${HEAD}'eco :['e array Word any '[{e}]]\nprint case eco '[2] [ 2 [10] else [20] ]` },
    { name: "any label", source: `${HEAD}'eco :['e array Word any '[{e}]]\nprint case x [ eco '[2] [10] else [20] ]` },
    // Malformed arms are clear errors on the caller's node.
    {
        name: "label without body",
        source: `${HEAD}case x [ 1 ]`,
        error: LABEL, row: 6, col: 10,
    },
    {
        name: "bracketed label without body",
        source: `${HEAD}case x [ [x + 1] ]`,
        error: LABEL, row: 6, col: 10,
    },
    {
        name: "else without body",
        source: `${HEAD}case x [ 1 [print 10] else ]`,
        error: LABEL, row: 6, col: 23,
    },
    {
        name: "body without label",
        source: `${HEAD}case x [ [print 10] [print 20] ]`,
        error: BODY, row: 6, col: 10,
    },
    {
        name: "body not a block",
        source: `${HEAD}case x [ 1 print 10 else [print 20] ]`,
        error: BLOCK, row: 6, col: 12,
    },
    {
        name: "unknown marker label",
        source: `${HEAD}case x [ 1 [print 10] els [print 20] ]`,
        error: MARKER, row: 6, col: 23,
    },
    {
        name: "unknown bracketed marker label",
        source: `${HEAD}case x [ [els] [print 20] ]`,
        error: MARKER, row: 6, col: 11,
    },
    {
        name: "unknown explicit marker label",
        source: `${HEAD}case x [ 'els' [print 20] ]`,
        error: MARKER, row: 6, col: 10,
    },
    {
        name: "else not last",
        source: `${HEAD}case x [ else [print 10] 1 [print 20] ]`,
        error: ELSE, row: 6, col: 10,
    },
    {
        name: "string label number value",
        source: `${HEAD}case x [ "ciao" [print 10] else [print 20] ]`,
        error: TYPE, row: 6, col: 10,
    },
    {
        name: "number label string value",
        source: `${HEAD}case s [ 1 [print 10] else [print 20] ]`,
        error: TYPE, row: 6, col: 10,
    },
    {
        name: "decimal label number value",
        source: `${DEC}case 2 [ 3 !d / 2 !d [print 10] else [print 20] ]`,
        error: TYPE, row: 3, col: 15,
    },
    {
        name: "array value",
        source: `${HEAD}'arr array 3 Number\ncase arr [ 1 [print 10] else [print 20] ]`,
        error: VALUE, row: 7, col: 6,
    },
    // A struct value reads as its name in tipo, exactly
    // like a derived library type (Decimal, Real) whose
    // = overload makes it comparable: case cannot reject
    // it on the value without naming library types, so a
    // Number label against it is the label mismatch it
    // is, reported on the label. (A struct label against
    // it fails later, on the missing = overload.)
    {
        name: "struct value",
        source: `${HEAD}struct Point [ 'px Number 'py Number ]\n'p new Point [ 'px 1 'py 2 ]\ncase p [ 1 [print 10] else [print 20] ]`,
        error: TYPE, row: 8, col: 10,
    },
    {
        name: "void value",
        source: `${HEAD}case print x [ 1 [print 10] else [print 20] ]`,
        error: VALUE, row: 6, col: 6,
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
    ? `macro case probe: ${cases.length}/${cases.length}`
    : `macro case probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
