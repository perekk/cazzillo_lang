// Syntax prototype probe: a macro receives grouped,
// typed elements as opaque immutable Syntax nodes
// (parola/tipo/figli), builds new trees with !syntax
// templates and returns Syntax; raw array Word capture
// is unchanged. Syntax exists only during expansion:
// reaching runtime code, mutating a node, or feeding
// !syntax anything but a literal quoted template are
// clear errors, never internal ones.
//
// Run: deno run --allow-all tests/macro_syntax_probe.ts
// Exit code is non-zero when a case stops behaving.

import { compileCazzillo } from "../cazz.ts"; // wires callbacks, runtime guard
import { S, resetCompilerState } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { parse, tokenizeProgram } from "../src/parser.ts";

function probe(source: string): { ok: boolean; error: string } {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    const filename = "probe.cazz";
    try {
        const program = tokenizeProgram(source, filename, S.vocabulary, "sim");
        parse(S.vocabulary, program, filename);
        return { ok: true, error: "" };
    } catch (e) {
        const diags = (S.hostDiagnostics ?? []).map(d => d.message).join("; ");
        return { ok: false, error: diags || (e as Error).message };
    } finally {
        S.hostDiagnostics = null;
    }
}

const HEAD = `include "lib/std.cazz"\n'x 1\n'a 2\n'b 1\n`;

type Case = { name: string; source: string; error?: string; compile?: boolean };
const cases: Case[] = [
    // Grouped capture: condition forms are one Bool element.
    { name: "cond unbracketed", source: `${HEAD}cond [ x = 1 [print 10] true [print 30] ]` },
    { name: "cond bracketed subexpression", source: `${HEAD}cond [ [a > 1] and [b < 2] [print 10] true [print 30] ]` },
    { name: "cond value", source: `${HEAD}print cond [ [x = 2] [20] [true] [30] ]` },
    {
        name: "cond template arms",
        source: `${HEAD}'fattm :['n Number cond [ n <= 1 ['[1]] true ['[{n} * [fattm {n} - 1]]] ]]\nprint fattm 5`,
    },
    // Fields: parola/tipo/figli read the grouped element.
    {
        name: "parola tipo figli",
        source: `${HEAD}'mostra :['arms array Syntax any
  'c arms at 0
  'p c -> parola
  't c -> tipo
  'n c -> figli #
  '[print {n}]]
mostra [ x = 1 [print 10] ]`,
    },
    // Same node spliced twice: independent copies.
    {
        name: "same node twice",
        source: `${HEAD}'dup :['e Syntax any '[either {e} [1] [0]] !syntax]
print dup x = 1`,
    },
    // Plain Syntax capture of one typed expression.
    {
        name: "syntax bool capture",
        source: `${HEAD}'neg :['e Syntax Bool '[either {e} [0] [1]] !syntax]
print neg [x = 1]`,
    },
    // Helper function receiving and returning Syntax,
    // called only while a macro expands.
    {
        name: "syntax helper",
        source: `${HEAD}'avvolgi :['nodo Syntax any '[either {nodo} [1] [0]] !syntax]
'usa :['e Syntax any avvolgi e]
print usa x = 1`,
    },
    // Array Syntax splice inside a template.
    {
        name: "array syntax splice",
        source: `${HEAD}'tutti :['arms array Syntax any '[print [{arms}]] !syntax]
tutti [ 10 ]`,
    },
    // Raw token capture is unchanged.
    {
        name: "raw array word",
        source: `${HEAD}'conta :['dati array Word any '[print {dati}]]
conta '[ 42 ]`,
    },
    // Clear errors.
    {
        name: "array word variable to !syntax",
        source: `${HEAD}'m :['t array Word any 'r t !syntax r]\nprint m '[1]`,
        error: "!syntax expects a literal quoted block template",
    },
    {
        name: "array word splice in !syntax",
        source: `${HEAD}'m :['t array Word any '[print {t}] !syntax]\nprint m '[1]`,
        error: "array Word",
    },
    {
        name: "undefined splice in !syntax",
        source: `${HEAD}'m :['n Number '[print {undefined}] !syntax]\nprint m 1`,
        error: "undefined",
    },
    {
        name: "syntax mutation",
        source: `${HEAD}'m :['arms array Syntax any
  'c arms at 0
  c -> figli: arms
  '[print 1]]
m [ x = 1 [print 10] ]`,
        error: "immutable",
    },
    {
        name: "array syntax change",
        source: `${HEAD}'m :['arms array Syntax any
  change arms 0 arms at 0
  '[print 1]]
m [ x = 1 [print 10] ]`,
        error: "immutable",
    },
    {
        name: "unknown syntax field",
        source: `${HEAD}'m :['arms array Syntax any
  'c arms at 0
  'v c -> valore
  '[print 1]]
m [ x = 1 [print 10] ]`,
        error: "parola",
    },
    {
        name: "syntax at runtime",
        source: `${HEAD}'s '[1] !syntax\nprint s`,
        error: "Syntax value exists only", compile: true,
    },
    {
        name: "syntax parameter at runtime",
        source: `${HEAD}'f :['nodo Syntax any 1]\nprint f x`,
        error: "compile time", compile: true,
    },
    {
        name: "print syntax",
        source: `${HEAD}'m :['arms array Syntax any
  'c arms at 0
  print c
  '[print 1]]
m [ x = 1 [print 10] ]`,
        error: "Syntax",
    },
];

async function probeCompile(source: string): Promise<{ ok: boolean; error: string }> {
    const lib = Deno.readTextFileSync("lib/std.cazz");
    const core = Deno.readTextFileSync("lib/core.cazz");
    try {
        await compileCazzillo({
            files: {
                "/main.cazz": source,
                "lib/std.cazz": lib,
                "lib/core.cazz": core,
            },
            entry: "/main.cazz", target: "linux", logLevel: "quiet",
        });
        return { ok: true, error: "" };
    } catch (e) {
        return { ok: false, error: (e as Error).message };
    }
}

let failures = 0;
for (const testCase of cases) {
    const result = testCase.compile
        ? await probeCompile(testCase.source)
        : probe(testCase.source);
    const pass = testCase.error === undefined
        ? result.ok
        : !result.ok && result.error.includes(testCase.error);
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok ? "parsed" : result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `macro syntax probe: ${cases.length}/${cases.length}`
    : `macro syntax probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
