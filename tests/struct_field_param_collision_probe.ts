// Struct field / parameter name collision probe
// (Aldo, 2026-12-31, from Zeno's native phase):
// in a struct construction, a field initializer
// whose whole expression is a word with the
// field's own name,
//   'make :['w Number new Box ['w w 'h 2]]
// does not read the parameter w: the field
// comes out 0, silently. Zeno hit it as
// native-open 'w 'h parameters feeding fields
// 'w 'h, so native-clear filled 0x0; renaming
// the parameters to width/height worked around
// it in the library, but the class itself was
// left undecided: wanted shadowing semantics,
// or a compiler bug? This probe pins the
// current behaviour exactly, without changing
// any semantics, so Perekk's decision starts
// from measured facts (simulator, this probe):
//   - first field, same-name bare word: 0, the
//     outer word is NOT read;
//   - following fields shift by one: 'w w 'h h
//     with parameters 640/400 gives w=0, h=640,
//     and three fields a/b/c from 10/20/30 give
//     0/10/20 -- each field takes the previous
//     field's outer value;
//   - a same-name field that is not first and
//     whose predecessor initializer is a literal
//     reads the outer word correctly (h=400);
//   - same name inside a larger expression in
//     first position ('w w + 1): still 0 + 1;
//   - different field name ('x w): read;
//   - a local or global of the same name: same
//     0, it is the construction form, not the
//     parameter kind;
//   - reading the parameter before the
//     construction still sees its value.
// Measured on x86 too (Aldo, same night, not
// pinned here): the compiled minimal repro
// prints 0/0, not the simulator's 0/640, so
// simulator and backend already disagree --
// whatever the intended semantics, that part
// cannot be it. If the decision is "bug", the
// fix makes every case read the outer value on
// every target and this probe is the regression
// net; if some shadowing is intended, the probe
// documents the current rule where a reader
// will find it, and the shift still wants an
// explanation.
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
const cases: { name: string; source: string; output: string }[] = [
    {
        name: "parameter same name as field, bare word",
        source: `${HEAD}'make :['w Number 'h Number new Box ['w w 'h h]]\n'b make 640 400\nprint b -> w print b -> h\n`,
        output: "0\n640",
    },
    {
        name: "parameter same name inside expression",
        source: `${HEAD}'make :['w Number new Box ['w w + 1 'h 2]]\n'b make 640\nprint b -> w print b -> h\n`,
        output: "1\n2",
    },
    {
        name: "same-name second field after literal",
        source: `${HEAD}'make :['h Number new Box ['w 1 'h h]]\n'b make 400\nprint b -> w print b -> h\n`,
        output: "1\n400",
    },
    {
        name: "three fields shift by one",
        source: `include "lib/std.cazz"\nstruct Tri ['a Number 'b Number 'c Number]\n'make :['a Number 'b Number 'c Number new Tri ['a a 'b b 'c c]]\n't make 10 20 30\nprint t -> a print t -> b print t -> c\n`,
        output: "0\n10\n20",
    },
    {
        name: "parameter under a different field name",
        source: `${HEAD}'make :['width Number new Box ['w width 'h 2]]\n'b make 640\nprint b -> w\n`,
        output: "640",
    },
    {
        name: "local same name as field, bare word",
        source: `${HEAD}'make :['w 7 new Box ['w w 'h 2]]\n'b make\nprint b -> w\n`,
        output: "0",
    },
    {
        name: "global same name as field, bare word",
        source: `${HEAD}'w 9\n'b new Box ['w w 'h 2]\nprint b -> w print w\n`,
        output: "0\n9",
    },
    {
        name: "parameter read before construction intact",
        source: `${HEAD}'make :['w Number print w new Box ['w w 'h 2]]\n'b make 640\nprint b -> w\n`,
        output: "640\n0",
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const pass = result.ok && result.output === testCase.output;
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
