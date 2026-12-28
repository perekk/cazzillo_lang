// Diagnostic row probe: union expansion is textual --
// a definition with a union parameter is cloned once per
// member type before tokenizing -- and the clones used to
// insert their own lines into the row count, so every
// diagnostic below a union definition pointed rows too
// low (+6 in lib/c64-graphics.cazz below pen/paper/
// border, +315 in lib/core.cazz below the Integer
// comparisons). The expansion now carries a row map back
// to the written lines. This probe pins exact rows (and
// the column after a padded member type) for the minimal
// shapes, the real libraries, and a warning and an error
// landing below a cloned definition.
//
// Run: deno run --allow-all tests/diagnostic_rows_probe.ts

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { parse, tokenizeProgram } from "../src/parser.ts";

let failures = 0;
function check(name: string, got: unknown, expected: unknown) {
    const ok = JSON.stringify(got) === JSON.stringify(expected);
    if (ok) {
        console.log(`ok   ${name}`);
    } else {
        failures++;
        console.log(`FAIL ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
    }
}

type Tok = {
    txt: string;
    loc: { row: number; col: number; filename: string };
    childs?: Tok[];
};

function tokenize(source: string): Tok[] {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.caxxEnabled = false;
    S.vocabulary = createVocabulary();
    try {
        const program = tokenizeProgram(
            source, "probe.cazz", S.vocabulary, "c64") as unknown as Tok[];
        const flat: Tok[] = [];
        const walk = (t: Tok) => {
            flat.push(t);
            (t.childs ?? []).forEach(walk);
        };
        program.forEach(walk);
        return flat;
    } finally {
        S.hostDiagnostics = null;
    }
}

// Rows of every token with this text, in a file whose
// name ends with the suffix (the probe file by default).
function rowsOf(tokens: Tok[], txt: string, suffix = "probe.cazz"): number[] {
    return tokens
        .filter(t => t.txt === txt && t.loc.filename.endsWith(suffix))
        .map(t => t.loc.row);
}

// One-line definition cloned twice: the marker below was
// reported one row low, the second clone on the marker's
// written row.
{
    const tokens = tokenize([
        `'Color [Byte Number]`, // 1
        `'pen :['c Color c]`,   // 2
        `'after 42`,            // 3
    ].join("\n"));
    check("one-line clone: both clones on the written row",
        rowsOf(tokens, "pen"), [2, 2]);
    check("one-line clone: marker below exact",
        rowsOf(tokens, "after"), [3]);
    // Body c sits at column 17 as written; the Byte clone
    // pads the shorter member type to keep it there. The
    // Number clone is one character wider than the union
    // name, so its body column shifts by that one -- the
    // textual expansion cannot do better, and the row,
    // which the caret line is read by, stays exact.
    check("one-line clone: body columns",
        tokens.filter(t => t.txt === "c" && t.loc.col > 10)
            .map(t => t.loc.col),
        [17, 18]);
}

// Multi-line definition: body tokens of every clone map
// to the written body lines, marker below exact.
{
    const tokens = tokenize([
        `'Color [Byte Number]`, // 1
        `'border :['c Color`,   // 2
        `  c`,                  // 3
        `]`,                    // 4
        `'after 42`,            // 5
    ].join("\n"));
    check("multi-line clone: clones on the written row",
        rowsOf(tokens, "border"), [2, 2]);
    // Parameter c on row 2, body c on row 3, per clone.
    check("multi-line clone: body rows as written",
        rowsOf(tokens, "c"), [2, 3, 2, 3]);
    check("multi-line clone: marker below exact",
        rowsOf(tokens, "after"), [5]);
}

// Two union parameters, four clones (the cell-color
// shape): the shift used to grow by six rows per such
// definition.
{
    const tokens = tokenize([
        `'Color [Byte Number]`,                    // 1
        `'cell :['fg Color 'bg Color fg]`,         // 2
        `'after 42`,                               // 3
    ].join("\n"));
    check("cartesian clones: all four on the written row",
        rowsOf(tokens, "cell"), [2, 2, 2, 2]);
    check("cartesian clones: marker below exact",
        rowsOf(tokens, "after"), [3]);
}

// Inline union block in the parameter, no declaration.
{
    const tokens = tokenize([
        `'pen :['c [Byte Number] c]`, // 1
        `'after 42`,                  // 2
    ].join("\n"));
    check("inline union: marker below exact",
        rowsOf(tokens, "after"), [2]);
}

// A union declaration spanning lines is erased by
// blanking: rows below it stay as written.
{
    const tokens = tokenize([
        `'Color [Byte`,   // 1
        `  Number]`,      // 2
        `'pen :['c Color c]`, // 3
        `'after 42`,      // 4
    ].join("\n"));
    check("multi-line declaration: marker below exact",
        rowsOf(tokens, "after"), [4]);
}

// The real libraries. Graphics: pen/paper/border clones
// used to shift everything below by +6, cell-color by
// +12 more, so plot (written 856) reported 874. Core:
// the Integer comparisons shifted 'and (written 99) to
// 414. A union-free library is untouched either way.
{
    const tokens = tokenize(`include "lib/c64-graphics.cazz"\n'x 1`);
    check("graphics: border clones on written row 197",
        rowsOf(tokens, "border", "lib/c64-graphics.cazz"), [197, 197]);
    check("graphics: cell-color clones on written rows",
        rowsOf(tokens, "cell-color", "lib/c64-graphics.cazz"),
        [852, 852, 852, 852, 854, 854, 854, 854]);
    check("graphics: plot on written rows 856/857",
        rowsOf(tokens, "plot", "lib/c64-graphics.cazz"), [856, 857]);
}
{
    const tokens = tokenize(`include "lib/core.cazz"\n'x 1`);
    check("core: and on written row 99",
        rowsOf(tokens, "and", "lib/core.cazz"), [99]);
}
{
    const tokens = tokenize(`include "lib/c64.cazz"\n'x 1`);
    check("c64 (no unions): gotoxy on written row 119",
        rowsOf(tokens, "gotoxy", "lib/c64.cazz")[0], 119);
}

// End to end: a capture warning below a cloned
// definition reports the written row, so the caret
// lands on the line the programmer sees.
{
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.caxxEnabled = false;
    S.vocabulary = createVocabulary();
    const source = [
        `include "lib/c64.cazz"`,        // 1
        `'Color [Byte Number]`,          // 2
        `'pen :['c Color c]`,            // 3
        `'pos 1024 + 40 * rnd 25 + rnd 40`, // 4
    ].join("\n");
    try {
        const program = tokenizeProgram(
            source, "probe.cazz", S.vocabulary, "c64");
        parse(S.vocabulary, program, "probe.cazz");
        const warnings = (S.hostDiagnostics ?? [])
            .filter(d => d.warning && d.message.includes("captures '"));
        check("warning below a clone: one warning", warnings.length, 1);
        check("warning below a clone: written row",
            warnings[0]?.row, 4);
    } finally {
        S.hostDiagnostics = null;
    }
}

// And an error below a cloned definition: the reserved
// __ prefix is refused at tokenize time.
{
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.caxxEnabled = false;
    S.vocabulary = createVocabulary();
    const source = [
        `'Color [Byte Number]`, // 1
        `'pen :['c Color c]`,   // 2
        `'__bogus 1`,           // 3
    ].join("\n");
    try {
        tokenizeProgram(source, "probe.cazz", S.vocabulary, "c64");
        check("error below a clone: refused", "no error", "error");
    } catch {
        const errors = (S.hostDiagnostics ?? []).filter(d => !d.warning);
        check("error below a clone: written row", errors[0]?.row, 3);
    } finally {
        S.hostDiagnostics = null;
    }
}

if (failures > 0) {
    console.log(`${failures} diagnostic row probe failures`);
    Deno.exit(1);
}
console.log("diagnostic rows probe: all cases pass");
