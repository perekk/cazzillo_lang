// Binder-reuse regression probe (Jacopo loop audit):
// a Syntax Word binder whose body arrives quoted,
// loop 'k' 10 '[sum: sum + k], must not leak the binder
// placeholder into the caller context. The quoted form
// has no block scope of its own, so grouping it in the
// caller context registered the placeholder (and any
// definition the body wrote) there, where it outlived
// the capture: a later foreach reusing the name kept
// the placeholder alive as a caller variable whose
// token was the whole body text, and the C64 backend
// emitted a garbage V_[sum sum + k] BSS label that dasm
// rejected. The quoted capture now gets the same
// capture-owned child context as the unquoted form, a
// word_block no longer replaces its enclosing context's
// element identity, and a foreach binder literal counts
// as a declaration, not as a reference keeping an outer
// variable of the same name alive.
//
// Run: deno run --allow-all tests/binder_reuse_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim } from "../src/sim.ts";

type Result = { ok: boolean; error: string; output: string; mainNames: string[] };
function probe(source: string): Result {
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
        const mainNames = Object.keys(ast.context!.varsDefinition);
        buildLinks(ast, undefined);
        console.log = (...args: unknown[]) => lines.push(args.join(" "));
        try {
            sim(S.vocabulary, ast, false);
        } finally {
            console.log = originalLog;
        }
        return { ok: true, error: "", output: lines.join("\n"), mainNames };
    } catch (e) {
        console.log = originalLog;
        const diag = (S.hostDiagnostics ?? [])[0];
        return {
            ok: false,
            error: diag?.message ?? (e as Error).message,
            output: lines.join("\n"),
            mainNames: [],
        };
    } finally {
        S.hostDiagnostics = null;
    }
}

const HEAD = `include "lib/std.cazz"\n`;
type Case = {
    name: string;
    source: string;
    error?: string;
    output?: string;
    absentFromMain?: string[];
};
const cases: Case[] = [
    // The audit repro, in the simulator: the placeholder
    // must not survive in the main context for the
    // foreach binder literal to keep alive.
    {
        name: "quoted loop binder reused as foreach index",
        source: `${HEAD}'bytes array 256 Byte\n'accB 0 !< 'sum 0\nloop 'k' 10 '[sum: sum + k]\nforeach bytes 'k' 'v' [accB: accB + v + [k !<]]\nprint sum print accB\n`,
        output: "45\n128",
        absentFromMain: ["k"],
    },
    {
        name: "quoted loop binder reused as foreach element",
        source: `${HEAD}'bytes array 4 Byte\n'sum 0\nloop 'k' 3 '[sum: sum + k]\nforeach bytes 'i' 'k' [print k]\nprint sum\n`,
        output: "0\n0\n0\n0\n3",
        absentFromMain: ["k"],
    },
    {
        name: "unquoted loop binder reused as foreach index",
        source: `${HEAD}'bytes array 4 Byte\n'sum 0\nloop 'k' 3 [sum: sum + k]\nforeach bytes 'k' 'v' [print k]\nprint sum\n`,
        output: "0\n1\n2\n3\n3",
        absentFromMain: ["k"],
    },
    {
        name: "generic macro quoted binder then foreach",
        source: `${HEAD}'m :['w Syntax Word 'b array Syntax any '[ [ '{w} 42 {b} ] ] !syntax]\n'bytes array 4 Byte\nm 'k' '[print k]\nforeach bytes 'k' 'v' [print k]\n`,
        output: "42\n0\n1\n2\n3",
        absentFromMain: ["k"],
    },
    {
        name: "quoted loop empty body then foreach",
        source: `${HEAD}'bytes array 4 Byte\nloop 'k' 3 '[]\nforeach bytes 'k' 'v' [print k]\n`,
        output: "0\n1\n2\n3",
        absentFromMain: ["k"],
    },
    {
        name: "quoted loop nested block first then foreach",
        source: `${HEAD}'bytes array 4 Byte\n's 0\nloop 'k' 3 '[ [s: s + k] ]\nforeach bytes 'k' 'v' [s: s + k]\nprint s\n`,
        output: "9",
        absentFromMain: ["k"],
    },
    {
        name: "two quoted loops same binder then foreach",
        source: `${HEAD}'bytes array 4 Byte\n's 0\nloop 'k' 3 '[s: s + k]\nloop 'k' 4 '[s: s + k]\nforeach bytes 'k' 'v' [s: s + k]\nprint s\n`,
        output: "15",
        absentFromMain: ["k"],
    },
    {
        name: "quoted loop in function then foreach",
        source: `${HEAD}'f :['bytes array 4 Byte 's 0 loop 'k' 3 '[s: s + k] foreach bytes 'k' 'v' [s: s + k] s]\nprint f\n`,
        output: "9",
        absentFromMain: ["k"],
    },
    // Scope parity between the quoted and unquoted forms:
    // neither the binder nor a body definition is visible
    // after the macro call.
    {
        name: "quoted loop binder not visible after",
        source: `${HEAD}loop 'k' 3 '[print k]\nprint k\n`,
        error: "unknown word 'k'",
    },
    {
        name: "unquoted loop binder not visible after",
        source: `${HEAD}loop 'k' 3 [print k]\nprint k\n`,
        error: "unknown word 'k'",
    },
    {
        name: "quoted loop body definition not visible after",
        source: `${HEAD}loop 'k' 3 '[ 'x k + 10 print x ]\nprint x\n`,
        error: "unknown word 'x'",
    },
    {
        name: "quoted loop binder shadows outer, outer intact",
        source: `${HEAD}'k 99\nloop 'k' 3 '[print k]\nprint k\n`,
        output: "0\n1\n2\n99",
    },
    // A foreach binder is a declaration: an outer
    // variable of the same name that nothing else reads
    // is dead, initializer included.
    {
        name: "foreach binder does not keep outer alive",
        source: `${HEAD}'bytes array 4 Byte\n'k 77\nforeach bytes 'k' 'v' [print k]\nprint 9\n`,
        output: "0\n1\n2\n3\n9",
        absentFromMain: ["k"],
    },
    {
        name: "foreach element binder does not keep outer alive",
        source: `${HEAD}'bytes array 4 Byte\n'v 77\nforeach bytes 'k' 'v' [print v]\nprint 9\n`,
        output: "0\n0\n0\n0\n9",
        absentFromMain: ["v"],
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    const leaked = (testCase.absentFromMain ?? [])
        .filter(name => result.mainNames.includes(name));
    const pass = testCase.error === undefined
        ? result.ok && result.output === testCase.output && leaked.length === 0
        : !result.ok && result.error.includes(testCase.error);
    if (!pass) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.ok
            ? `output ${JSON.stringify(result.output)} leaked ${JSON.stringify(leaked)}`
            : result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `binder reuse probe: ${cases.length}/${cases.length}`
    : `binder reuse probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
