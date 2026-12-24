// Generate syntaxes/cazzillo.tmLanguage.json from the compiler itself.
//
// The word lists are not maintained by hand here: types and casts come
// from the vocabulary (a type word is a grabFromStack instruction, the
// same test the union expander and isTypeToken make), library words
// come from the definitions in lib/core.cazz and lib/std.cazz. Only the
// classification into keywords versus builtins is editorial, below.
// When the language grows a type or a library word, rerun:
//
//   deno run --allow-read --allow-write editors/vscode/generate.ts
//
// and commit the regenerated grammar with the language change.

import { createVocabulary } from "../../src/vocabulary.ts";

const here = new URL(".", import.meta.url).pathname;
const repo = new URL("../../", import.meta.url).pathname;

// Control flow and declaration words: the stable syntax of the
// language, coloured as keywords. Everything else the vocabulary or
// the core libraries define is a builtin function/macro word.
const KEYWORDS = new Set([
    "include", "if", "either", "while", "loop", "foreach", "forval",
    "struct", "new", "return", "asm", "naked", "sim", "infix",
    "postfix", "prefix", "priority", "inline", "noinline", "error",
    "gensym", "def", "define", "local", "global",
]);

const vocabulary = createVocabulary();
const types = new Set<string>();
const casts = new Set<string>();
const builtins = new Set<string>();

for (const instr of Object.values(vocabulary)) {
    if (!instr.txt || instr.txt.startsWith("__")) continue;
    if (instr.grabFromStack) types.add(instr.txt);
    else if (instr.txt.startsWith("!")) casts.add(instr.txt);
    else if (/^[A-Za-z]/.test(instr.txt)) builtins.add(instr.txt);
}
// array and rom-array are type constructors in type position and
// value constructors elsewhere; highlight them with the types.
types.add("array");
types.add("rom-array");

// Library words defined in Cazzillo itself: 'name :[ ... ] at the
// start of a line in the core libraries every program includes.
for (const lib of ["lib/core.cazz", "lib/std.cazz"]) {
    const source = await Deno.readTextFile(repo + lib);
    for (const match of source.matchAll(/^'([A-Za-z_][A-Za-z0-9_?!<>=-]*) :\[/gm)) {
        builtins.add(match[1]);
    }
}
for (const word of KEYWORDS) builtins.delete(word);
for (const word of types) builtins.delete(word);

// A Cazzillo word may contain - ? ! and friends, so \b is the wrong
// boundary: a word ends where a word character ends.
const WORD_CHAR = "[A-Za-z0-9_?!<>=-]";
function alternation(words: Iterable<string>): string {
    const sorted = [...words].sort((a, b) => b.length - a.length);
    const escaped = sorted.map(w => w.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    return `(?<!${WORD_CHAR})(?:${escaped.join("|")})(?!${WORD_CHAR})`;
}

const grammar = {
    $schema: "https://raw.githubusercontent.com/martinring/tmlanguage/master/tmlanguage.json",
    name: "Cazzillo",
    scopeName: "source.cazzillo",
    patterns: [
        { include: "#comment" },
        { include: "#string" },
        { include: "#splice" },
        { include: "#quoted-word" },
        { include: "#definition" },
        { include: "#type-definition" },
        { include: "#lit-word" },
        { include: "#set-word" },
        { include: "#number" },
        { include: "#constant" },
        { include: "#type" },
        { include: "#keyword" },
        { include: "#builtin" },
        { include: "#cast" },
        { include: "#type-name" },
        { include: "#operator" },
        { include: "#bracket" },
        { include: "#variable" },
    ],
    repository: {
        comment: {
            patterns: [
                { name: "comment.line.semicolon.cazzillo", match: ";.*$" },
                { name: "comment.line.double-slash.cazzillo", match: "//.*$" },
            ],
        },
        string: {
            name: "string.quoted.double.cazzillo",
            begin: "\"",
            end: "\"",
            patterns: [
                { name: "constant.character.escape.cazzillo", match: "\\\\." },
                { include: "#splice" },
            ],
        },
        splice: {
            name: "variable.interpolation.cazzillo",
            match: "\\{[A-Za-z_][A-Za-z0-9_?!<>=-]*\\}",
        },
        "quoted-word": {
            patterns: [
                { name: "constant.other.word.cazzillo", match: "'[A-Za-z_][A-Za-z0-9_?!<>=-]*'" },
                // Quoted literals: def 'SCREEN_START' '1024'
                { name: "constant.other.word.cazzillo", match: "'-?(?:0x[0-9a-fA-F]+|0b[01]+|\\d+)'" },
            ],
        },
        definition: {
            // 'name :[ ... ] introduces a function or macro.
            name: "entity.name.function.cazzillo",
            match: "'[A-Za-z_][A-Za-z0-9_?!<>=-]*(?=\\s*:\\[)",
        },
        "type-definition": {
            // 'Name [ ... ] is a union fake assignment; struct names
            // are capitalised too and read as types wherever they stand.
            name: "entity.name.type.cazzillo",
            match: "'[A-Z][A-Za-z0-9_-]*(?=\\s*\\[)",
        },
        "lit-word": {
            name: "variable.language.cazzillo",
            match: "'[A-Za-z_][A-Za-z0-9_?!<>=-]*",
        },
        "set-word": {
            name: "variable.other.assignment.cazzillo",
            match: "(?<![A-Za-z0-9_?!<>=-])[A-Za-z_][A-Za-z0-9_?!<>=-]*:(?!\\[)",
        },
        number: {
            patterns: [
                { name: "constant.numeric.hex.cazzillo", match: "(?<![A-Za-z0-9_])-?0x[0-9a-fA-F]+(?![A-Za-z0-9_])" },
                { name: "constant.numeric.binary.cazzillo", match: "(?<![A-Za-z0-9_])-?0b[01]+(?![A-Za-z0-9_])" },
                { name: "constant.numeric.cazzillo", match: "(?<![A-Za-z0-9_])-?\\d+(?![A-Za-z0-9_])" },
                // $hex appears in inline asm copied from 6502 material.
                { name: "constant.numeric.hex.cazzillo", match: "\\$[0-9a-fA-F]+(?![A-Za-z0-9_])" },
            ],
        },
        constant: {
            name: "constant.language.cazzillo",
            match: alternation(["true", "false"]),
        },
        type: {
            name: "support.type.cazzillo",
            match: alternation(types),
        },
        keyword: {
            name: "keyword.control.cazzillo",
            match: alternation(KEYWORDS),
        },
        builtin: {
            name: "support.function.cazzillo",
            match: alternation(builtins),
        },
        cast: {
            name: "keyword.operator.cast.cazzillo",
            match: alternation(casts),
        },
        operator: {
            name: "keyword.operator.cazzillo",
            match: "<=|>=|<>|!=|->|[+\\-*/%=<>!#.]",
        },
        "type-name": {
            // A capitalised name in use position is a struct or
            // union type: Stack, Decimal, Integer. ALL_CAPS names
            // are constants defined with def, not types.
            name: "entity.name.type.cazzillo",
            match: "(?<![A-Za-z0-9_?!<>=-])[A-Z][a-z][A-Za-z0-9]*(?![A-Za-z0-9_?!<>=-])",
        },
        variable: {
            name: "variable.other.cazzillo",
            match: "[A-Za-z_][A-Za-z0-9_?!<>=-]*",
        },
        bracket: {
            patterns: [
                { name: "punctuation.section.block.begin.cazzillo", match: "'\\[|:\\[|\\[" },
                { name: "punctuation.section.block.end.cazzillo", match: "\\]" },
                { name: "punctuation.parenthesis.cazzillo", match: "[()]" },
            ],
        },
    },
};

await Deno.writeTextFile(
    here + "syntaxes/cazzillo.tmLanguage.json",
    JSON.stringify(grammar, null, 2) + "\n",
);
console.log(
    `grammar written: ${types.size} types, ${KEYWORDS.size} keywords, ` +
    `${builtins.size} builtins, ${casts.size} casts`,
);
