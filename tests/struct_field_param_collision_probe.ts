// Struct field / parameter name collision probe
// (Aldo, 2026-12-31, from Zeno's native phase; fixed
// by Bruno the same night):
// in a struct construction, a field initializer
// whose expression mentions a word with a field's
// own name,
//   'make :['w Number new Box ['w w 'h 2]]
// must read the outer w. It used to read a phantom
// slot instead: field lit_words register in the
// record context's definition table (struct
// declaration reads its elements from there), the
// record frame has size zero, and name resolution
// re-resolving by name+context in sim/codegen found
// the field definition, so the first field came out
// 0 and later fields shifted by one ('w w 'h h with
// parameters 640/400 gave 0/640 in sim, 0/0 on x86).
// Field names are not variables -- the hygiene pass
// already treats them as non-binders -- so
// getWordDefinition/getWordOffsetAndLevel now skip
// record-context tables and every initializer
// reference resolves where it was written, outside
// the record. This probe pins the fixed behaviour:
//   - same-name bare word and expression: outer word;
//   - three fields from 10/20/30: 10/20/30, no shift;
//   - a later field reading an earlier field's name
//     still reads the outer word, never the field;
//   - local, global and parameter alike;
//   - nested construction with the same field names;
//   - duplicate fields still error, in declaration
//     and in construction;
//   - a field name with no outer word is unknown,
//     not a readable variable.
//
// Run: deno run --allow-all tests/struct_field_param_collision_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim } from "../src/sim.ts";

function probe(source: string): { ok: boolean; error: string; output: string } {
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

const HEAD = `include "lib/std.cazz"\nstruct Box [\n  'w Number\n  'h Number\n]\n`;
const cases: { name: string; source: string; output: string; error?: string }[] = [
    {
        name: "parameter same name as field, bare word",
        source: `${HEAD}'make :['w Number 'h Number new Box ['w w 'h h]]\n'b make 640 400\nprint b -> w print b -> h\n`,
        output: "640\n400",
    },
    {
        name: "parameter same name inside expression",
        source: `${HEAD}'make :['w Number new Box ['w w + 1 'h 2]]\n'b make 640\nprint b -> w print b -> h\n`,
        output: "641\n2",
    },
    {
        name: "same-name second field after literal",
        source: `${HEAD}'make :['h Number new Box ['w 1 'h h]]\n'b make 400\nprint b -> w print b -> h\n`,
        output: "1\n400",
    },
    {
        name: "three fields, no shift",
        source: `include "lib/std.cazz"\nstruct Tri ['a Number 'b Number 'c Number]\n'make :['a Number 'b Number 'c Number new Tri ['a a 'b b 'c c]]\n't make 10 20 30\nprint t -> a print t -> b print t -> c\n`,
        output: "10\n20\n30",
    },
    {
        name: "parameter under a different field name",
        source: `${HEAD}'make :['width Number new Box ['w width 'h 2]]\n'b make 640\nprint b -> w\n`,
        output: "640",
    },
    {
        name: "local same name as field, bare word",
        source: `${HEAD}'make :['w 7 new Box ['w w 'h 2]]\n'b make\nprint b -> w\n`,
        output: "7",
    },
    {
        name: "global same name as field, bare word",
        source: `${HEAD}'w 9\n'b new Box ['w w 'h 2]\nprint b -> w print w\n`,
        output: "9\n9",
    },
    {
        name: "parameter read before construction intact",
        source: `${HEAD}'make :['w Number print w new Box ['w w 'h 2]]\n'b make 640\nprint b -> w\n`,
        output: "640\n640",
    },
    {
        name: "later field reads earlier field name, outer word",
        source: `${HEAD}'make :['w Number new Box ['w 1 'h w]]\n'b make 640\nprint b -> w print b -> h\n`,
        output: "1\n640",
    },
    {
        name: "nested construction same field names",
        source: `${HEAD}struct Wrap ['inner Box 'w Number]\n'make :['w Number 'h Number new Wrap ['inner new Box ['w w 'h h] 'w w]]\n'x make 640 400\nprint x -> inner -> w print x -> inner -> h print x -> w\n`,
        output: "640\n400\n640",
    },
    {
        name: "duplicate field in declaration still errors",
        source: `include "lib/std.cazz"\nstruct Box ['w Number 'w Number]\n`,
        output: "",
        error: "duplicate field 'w' in struct 'Box'",
    },
    {
        name: "duplicate field in construction still errors",
        source: `${HEAD}'b new Box ['w 1 'w 2 'h 3]\n`,
        output: "",
        error: "Can't redefine the word 'w'",
    },
    {
        name: "field name alone is not a variable",
        source: `${HEAD}'b new Box ['w 5 'h w]\nprint b -> h\n`,
        output: "",
        error: "unknown word 'w'",
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const pass = testCase.error !== undefined
        ? !result.ok && result.error.includes(testCase.error)
        : result.ok && result.output === testCase.output;
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok
            ? `output ${JSON.stringify(result.output)} expected ${JSON.stringify(testCase.output)}`
            : result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `struct field/param collision probe: ${cases.length}/${cases.length}`
    : `struct field/param collision probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
