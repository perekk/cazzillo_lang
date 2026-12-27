// Zip as a postfix Syntax macro with marker words
// (Perekk's form):
//   [nome eta] defines Persona as ["davide" 57] zip
// The grammar is five parameters to the left of zip, in
// order: the field block, the defines marker, the type
// name, the as marker, the value block. The signature
// declares all five; defines/as arrive as Syntax marker
// nodes for the macro to validate, Persona as the
// lit-word node of the type name. The definition below
// is the whole macro -- it lives in this probe, not in
// the library.
//
// How the parser knows [nome eta] is zip's first Syntax
// parameter, five positions before zip: segmentation of
// a multi-parameter postfix already looks ahead in the
// current statement by static value counting, never by
// trial parsing. The same bounded lookahead finds the
// postfix macro token, walks backwards over the values
// its arity claims (arity balance, tighter operators
// continuing an operand expression), and assigns each
// operand start its parameter slot before that operand
// groups -- so the field block groups as a Syntax
// capture, nome/eta become lit-word elements, and
// defines/as become marker nodes, exactly as else does
// in case. The lookahead stops at a definition or
// assignment ahead, so it never crosses into a later
// statement; code before the claim (print, a definition
// binder) and after it segments as before, and a cut
// inside a computed claim is refused. A second postfix
// macro with its own marker (pair-sum) proves the
// mechanism is not specific to zip/defines/as.
//
// Run: deno run --allow-all tests/macro_zip_probe.ts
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
struct Persona ['nome String 'eta Number]
'zip :[postfix priority 40 'campi array Syntax any 'defines Syntax any 'tipo Syntax any 'as Syntax any 'valori array Syntax any
  if [defines -> parola !str = "'defines'"] ! [error defines "zip: expected defines between the fields and the type"]
  if [as -> parola !str = "'as'"] ! [error as "zip: expected as between the type and the values"]
  if [campi # = valori #] ! [
    'nodo either valori # > 0 [valori at 0] [campi at 0]
    error nodo "zip: fields and values count differ"]
  'result '[ ] !syntax
  'i 0
  while i < campi # [
    'campo campi at i
    'valore valori at i
    result: '[ {result} '{campo} {valore} ] !syntax
    inc i
  ]
  'campi-costruiti result -> figli
  '[new {tipo} [{campi-costruiti}]] !syntax]
`;

type Case = { name: string; source: string; error?: string; row?: number; col?: number };
const cases: Case[] = [
    // The exact form: fields read back after creation.
    {
        name: "exact form",
        source: `${HEAD}'p [nome eta] defines Persona as ["davide" 57] zip
print p -> nome
print p -> eta`,
    },
    // Field order is the caller's, not the struct's.
    {
        name: "fields out of struct order",
        source: `${HEAD}'p [eta nome] defines Persona as [57 "davide"] zip
print p -> nome
print p -> eta`,
    },
    // Values are expressions in the caller context,
    // spliced once into the constructor.
    {
        name: "expression values",
        source: `${HEAD}'nome-utente "davide"
'anni 50
'p [nome eta] defines Persona as [nome-utente anni + 7] zip
print p -> eta`,
    },
    // Assignment and value positions; code before and
    // after on neighbouring statements.
    {
        name: "assignment",
        source: `${HEAD}'p [nome eta] defines Persona as ["davide" 57] zip
p: [eta nome] defines Persona as [58 "marti"] zip
print p -> nome`,
    },
    {
        name: "value in either",
        source: `${HEAD}'p either true [[nome eta] defines Persona as ["davide" 57] zip] [[nome eta] defines Persona as ["marti" 58] zip]
print p -> nome`,
    },
    {
        name: "code before and after",
        source: `${HEAD}print 1
'p [nome eta] defines Persona as ["davide" 57] zip
print p -> eta
print 2`,
    },
    {
        name: "explicit markers and fields",
        source: `${HEAD}'p ['nome' 'eta'] 'defines' Persona 'as' ["davide" 57] zip
print p -> eta`,
    },
    // A second postfix DSL macro with its own marker:
    // the mechanism is general, not sewn on zip.
    {
        name: "second postfix marker macro",
        source: `${HEAD}'pair-sum :[postfix priority 40 'sinistra array Syntax any 'with Syntax any 'destra array Syntax any
  if [with -> parola !str = "'with'"] ! [error with "pair-sum: expected with between the blocks"]
  'a sinistra at 0
  'b destra at 0
  'c sinistra at 1
  'd destra at 1
  '[{a} + {b} + {c} + {d}] !syntax]
print [1 2] with [10 20] pair-sum`,
    },
    // A grammar macro inside another macro's !syntax
    // template: the field names are elements of zip's
    // Syntax capture, not free template references, and
    // the markers belong to zip's grammar. The template
    // grouping converts them and the splice guard leaves
    // them to the deferred zip call.
    {
        name: "zip inside a !syntax template",
        source: `${HEAD}'crea :[ '[ [nome eta] defines Persona as ["davide" 57] zip ] !syntax]
'p crea
print p -> nome
print p -> eta`,
    },
    {
        name: "second grammar macro inside a !syntax template",
        source: `${HEAD}'somma :[postfix priority 40 'nomi array Syntax any 'con Syntax any 'valori array Syntax any
  if [con -> parola !str = "'con'"] ! [error con "somma: expected con"]
  'a valori at 0
  'b valori at 1
  '[{a} + {b}] !syntax]
'crea :[ '[ [nome eta] con [1 2] somma ] !syntax]
print crea`,
    },
    // Clear errors on the caller's node.
    {
        name: "wrong defines marker",
        source: `${HEAD}'p [nome eta] definisce Persona as ["davide" 57] zip`,
        error: "zip: expected defines between the fields and the type", row: 19, col: 15,
    },
    {
        name: "wrong as marker",
        source: `${HEAD}'p [nome eta] defines Persona con ["davide" 57] zip`,
        error: "zip: expected as between the type and the values", row: 19, col: 31,
    },
    {
        name: "missing marker",
        source: `${HEAD}'p [nome eta] Persona as ["davide" 57] zip`,
        error: "the word zip expects 5 parameters, but got only 4", row: 19, col: 40,
    },
    {
        name: "fewer values than fields",
        source: `${HEAD}'p [nome eta] defines Persona as ["davide"] zip`,
        error: "zip: fields and values count differ", row: 19, col: 35,
    },
    {
        name: "more values than fields",
        source: `${HEAD}'p [nome] defines Persona as ["davide" 57] zip`,
        error: "zip: fields and values count differ", row: 19, col: 31,
    },
    {
        name: "no values",
        source: `${HEAD}'p [nome eta] defines Persona as [ ] zip`,
        error: "zip: fields and values count differ",
    },
    {
        name: "field not in struct",
        source: `${HEAD}'p [nome peso] defines Persona as ["davide" 57] zip`,
        error: "'peso' is not part of 'Persona' struct",
    },
    {
        name: "value type incoherent",
        source: `${HEAD}'p [nome eta] defines Persona as ["davide" "57"] zip`,
        error: "the component 'eta' is supposed to be 'number' but here it is 'string'",
    },
    {
        name: "unknown type name",
        source: `${HEAD}'p [nome eta] defines Sconosciuto as ["davide" 57] zip`,
        error: "marker 'Sconosciuto' was spliced",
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
    ? `macro zip probe: ${cases.length}/${cases.length}`
    : `macro zip probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
