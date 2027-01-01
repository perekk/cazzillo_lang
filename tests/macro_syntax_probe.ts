// Syntax prototype probe: a macro receives grouped,
// typed elements as opaque immutable Syntax nodes
// (parola/tipo/figli), builds new trees with !syntax
// templates and returns Syntax; raw array Word capture
// is unchanged. An undefined word occupying a whole
// element of an array Syntax capture is a contextual
// marker: the lit-word node the user could have written
// quoted, so a DSL keyword reserves no global name.
// Syntax exists only during expansion:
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

    // Source view: element macros defer like macros
    // inside a block, so parola is the call as written
    // and tipo is its statically proved produced type.
    {
        name: "source parola and produced tipo",
        source: `${HEAD}'doppio :['e array Word Number '[ [{e}] + [{e}]]]
'vero :['e array Word Number '[ [{e}] = 1]]
'numero :['e array Word Number '[ [{e}] + 1]]
'sint :['e array Word Number '[ [{e}] = 1] !syntax]
'eco :['e array Word any '[{e}]]
'check :['arms array Syntax any
  'expect :['nodo Syntax any 'parola String 'tipo String
    if [nodo -> parola !str = parola]! [error nodo "parola mismatch"]
    if [nodo -> tipo = tipo]! [error nodo "tipo mismatch"]]
  expect arms at 0 "=" "Bool"
  expect arms at 1 "[" "Bool"
  expect arms at 2 "[" "Number"
  expect arms at 3 "doppio" "Number"
  expect arms at 4 "vero" "Bool"
  expect arms at 5 "numero" "Number"
  expect arms at 6 "[" "Bool"
  expect arms at 7 "[" "Number"
  expect arms at 8 "[" "void"
  expect arms at 9 "true" "Bool"
  expect arms at 10 "[" "Bool"
  expect arms at 11 "and" "Bool"
  expect arms at 12 "either" "Number"
  expect arms at 13 "sint" "Bool"
  expect arms at 14 "[" "Number"
  expect arms at 15 "[" "any"
  'c arms at 0
  if [c -> figli # = 2]! [error c "figli mismatch"]
  expect c -> figli at 0 "x" "Number"
  expect c -> figli at 1 "1" "Number"
  'b arms at 1
  if [b -> figli # = 1]! [error b "figli mismatch"]
  expect b -> figli at 0 "=" "Bool"
  '[print 1]]
check [ x = 1 [x = 1] [x + 1] doppio x vero x numero x [vero x] [numero x] [print 10] true [true] a > 1 and b < 2 either x = 1 [10] [20] sint x [print 1 x + 1] [eco '[x = 1]] ]`,
    },
    // Single Syntax capture, bracketed or not, captures
    // the comparison as written.
    {
        name: "syntax bool unbracketed source head",
        source: `${HEAD}'neg :['e Syntax Bool
  if [e -> parola !str = "="]! [error e "parola mismatch"]
  if [e -> tipo = "Bool"]! [error e "tipo mismatch"]
  '[either {e} [0] [1]] !syntax]
print neg x = 1
print neg [x = 1]`,
    },
    // Contextual markers: an undefined word occupying a
    // whole element arrives as the lit-word node, parola
    // 'else', tipo Word, no figli -- the same node as the
    // explicit quoted form, bracketed or not.
    {
        name: "marker node is the lit-word node",
        source: `${HEAD}'check :['arms array Syntax any
  'expect :['nodo Syntax any 'parola String 'tipo String 'figli Number
    if [nodo -> parola !str = parola]! [error nodo "parola mismatch"]
    if [nodo -> tipo = tipo]! [error nodo "tipo mismatch"]
    if [nodo -> figli # = figli]! [error nodo "figli mismatch"]]
  expect arms at 0 "'else'" "Word" 0
  expect arms at 2 "'else'" "Word" 0
  expect arms at 4 "[" "Word" 1
  expect arms at 6 "[" "Word" 1
  'b arms at 4
  expect b -> figli at 0 "'else'" "Word" 0
  'q arms at 6
  expect q -> figli at 0 "'else'" "Word" 0
  '[print 1]]
check [ else [1] 'else' [2] [else] [3] ['else'] [4] ]`,
    },
    // A user DSL gets its own keywords from the capture,
    // with no global definitions: from/to are markers
    // only inside range's arms.
    {
        name: "user dsl markers",
        source: `${HEAD}'range :['arms array Syntax any
  'a arms at 0
  'b arms at 2
  if [a -> parola !str = "'from'"]! [error a "range: expected from"]
  if [b -> parola !str = "'to'"]! [error b "range: expected to"]
  'lo arms at 1
  'hi arms at 3
  '[print [{lo}] print [{hi}]] !syntax]
range [ from [1] to [10] ]`,
    },
    // A defined else is an ordinary name again: usable
    // outside case, a Number label inside it, and the
    // marker is then written quoted.
    {
        name: "user else is a normal name",
        source: `${HEAD}'else 2
print else
print case x [ else [20] 'else' [30] ]`,
    },
    // The marker guard is whole-element only: inside an
    // expression, with a value after it, or in a single
    // Syntax capture, an undefined word stays unknown.
    {
        name: "marker inside expression",
        source: `${HEAD}case x [ x + els [print 10] else [print 20] ]`,
        error: "unknown word 'els'",
    },
    {
        name: "marker with argument",
        source: `${HEAD}'m :['arms array Syntax any '[print 1]]
m [ foo 1 [print 2] ]`,
        error: "unknown word 'foo'",
    },
    {
        name: "marker in single syntax capture",
        source: `${HEAD}'neg :['e Syntax Bool '[either {e} [0] [1]] !syntax]
print neg [else]`,
        error: "unknown word 'else'",
    },
    // Splicing a marker uninterpreted is a clear error,
    // one node or the whole arms sequence.
    {
        name: "spliced marker",
        source: `${HEAD}'bad :['arms array Syntax any
  'e arms at 0
  '[ {e} print 99 ] !syntax]
bad [ else [print 1] ]`,
        error: "marker 'else' was spliced",
    },
    {
        name: "spliced marker in arms",
        source: `${HEAD}'bad :['arms array Syntax any '[ {arms} ] !syntax]
bad [ else [print 1] ]`,
        error: "marker 'else' was spliced",
    },
    // Discordant overloads: a block chooses Syntax when
    // the other signature cannot take a block, and is a
    // clear ambiguity when another capture can.
    {
        name: "syntax overload against number",
        source: `${HEAD}'m :['arms array Syntax any '[print 1]]
'm :['n Number '[print 2]]
m [ x = 1 [print 10] ]`,
    },
    {
        name: "syntax overload ambiguous block",
        source: `${HEAD}'m :['arms array Syntax any '[print 1]]
'm :['arms array Word any '[print 2]]
m [ x = 1 [print 10] ]`,
        error: "ambiguous for a block",
    },
    {
        name: "bare syntax",
        source: `${HEAD}'m :['e Syntax '[print 1]]
m x`,
        error: "Syntax needs a produced type",
    },
    // Clear errors.
    {
        name: "array word variable to !syntax",
        source: `${HEAD}'m :['t array Word any 'r t !syntax r]\nprint m '[1]`,
        error: "!syntax expects a literal quoted block template",
    },
    {
        // Flat array Word splice in a !syntax template
        // (Perekk, 2026-12-27); output cases live in
        // macro_array_word_syntax_probe.ts.
        name: "array word splice in !syntax",
        source: `${HEAD}'m :['t array Word any '[print {t}] !syntax]\nm '[1]`,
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
    // A definition appended after an earlier expansion
    // lives only in that scope's occurrence tables: a
    // !syntax template grouping under the shared ancestor
    // contexts must still see it, whether it arrives as
    // the captured Word (spr-bytes 'box' raw in the retro
    // probe) or as a helper the template names, defined
    // after the macro. A captured caller parameter
    // resolves where it was written.
    {
        name: "captured word defined after earlier expansion",
        source: `${HEAD}'alloc :['d array Byte 7]
'by :['w Word any 'data Word any '[ '{w} alloc {data} ] !syntax]
'pre array [1 !< 2 !<]
by 'block' pre
'raw array [255 !< 0 !<]
by 'box' raw
print box`,
    },
    {
        name: "template helper defined after macro",
        source: `${HEAD}'id :['w Word any '[ '{w} 1 ] !syntax]
'by :['w Word any 'data Word any '[ '{w} helper {data} ] !syntax]
id 'z'
'helper :['d array Byte 7]
'raw array [255 !< 0 !<]
by 'box' raw
print box`,
    },
    {
        name: "captured word is caller parameter",
        source: `${HEAD}'alloc :['d array Byte 7]
'by :['w Word any 'data Word any '[ '{w} alloc {data} ] !syntax]
'f :['rows array Byte by 'box' rows print box]
'raw array [255 !< 0 !<]
f raw`,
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
