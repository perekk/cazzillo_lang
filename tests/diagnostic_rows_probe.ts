// Diagnostic row probe: a union parameter used to expand
// its definition textually into one clone per member
// type before tokenizing, and the clones inserted their
// own lines into the row count, so every diagnostic
// below a union definition pointed rows too low (+6 in
// lib/c64-graphics.cazz below pen/paper/border, +315 in
// lib/core.cazz below the Integer comparisons). A union
// is a signature now -- one definition, parameter type
// sets -- so rows and columns are the written ones by
// construction. This probe pins exact rows and columns
// for the minimal shapes, the real libraries, and a
// warning and an error landing below a union definition.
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

// One-line union definition: one definition token, the
// marker below on its written row.
{
    const tokens = tokenize([
        `'Color [Byte Number]`, // 1
        `'pen :['c Color c]`,   // 2
        `'after 42`,            // 3
    ].join("\n"));
    check("one-line union: one definition on the written row",
        rowsOf(tokens, "pen"), [2]);
    check("one-line union: marker below exact",
        rowsOf(tokens, "after"), [3]);
    // Body c sits at column 17 as written, exactly: no
    // member type is ever substituted into the text.
    check("one-line union: body column",
        tokens.filter(t => t.txt === "c" && t.loc.col > 10)
            .map(t => t.loc.col),
        [17]);
}

// Multi-line definition: body tokens on the written
// body lines, marker below exact.
{
    const tokens = tokenize([
        `'Color [Byte Number]`, // 1
        `'border :['c Color`,   // 2
        `  c`,                  // 3
        `]`,                    // 4
        `'after 42`,            // 5
    ].join("\n"));
    check("multi-line union: one definition on the written row",
        rowsOf(tokens, "border"), [2]);
    // Parameter c on row 2, body c on row 3.
    check("multi-line union: body rows as written",
        rowsOf(tokens, "c"), [2, 3]);
    check("multi-line union: marker below exact",
        rowsOf(tokens, "after"), [5]);
}

// Two union parameters (the cell-color shape): still
// one definition, no cartesian clones.
{
    const tokens = tokenize([
        `'Color [Byte Number]`,                    // 1
        `'cell :['fg Color 'bg Color fg]`,         // 2
        `'after 42`,                               // 3
    ].join("\n"));
    check("two union parameters: one definition on the written row",
        rowsOf(tokens, "cell"), [2]);
    check("two union parameters: marker below exact",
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

// A union declaration spanning lines: rows below it
// stay as written.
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

// The real libraries. Graphics: pen/paper/border used
// to shift everything below by +6, cell-color by +12
// more, so plot (written 1006) reported 1040. Core:
// the Integer comparisons shifted 'and (written 99) to
// 414. A union-free library is untouched either way.
{
    const tokens = tokenize(`include "lib/c64-graphics.cazz"\n'x 1`);
    check("graphics: border definition on written row 195",
        rowsOf(tokens, "border", "lib/c64-graphics.cazz"), [195]);
    check("graphics: cell-color definitions on written rows",
        rowsOf(tokens, "cell-color", "lib/c64-graphics.cazz"),
        [1002, 1004]);
    check("graphics: plot on written rows 1006/1007",
        rowsOf(tokens, "plot", "lib/c64-graphics.cazz"), [1006, 1007]);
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

// End to end: a capture warning below a union definitiond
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
        check("warning below a union definition: one warning", warnings.length, 1);
        check("warning below a union definition: written row",
            warnings[0]?.row, 4);
    } finally {
        S.hostDiagnostics = null;
    }
}

// And an error below a union definitiond definition: the reserved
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
        check("error below a union definition: refused", "no error", "error");
    } catch {
        const errors = (S.hostDiagnostics ?? []).filter(d => !d.warning);
        check("error below a union definition: written row", errors[0]?.row, 3);
    } finally {
        S.hostDiagnostics = null;
    }
}

if (failures > 0) {
    console.log(`${failures} diagnostic row probe failures`);
    Deno.exit(1);
}
console.log("diagnostic rows probe: all cases pass");
