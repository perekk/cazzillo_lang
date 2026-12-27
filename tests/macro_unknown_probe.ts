// Unknown guard regression probe (macro perfection,
// point 1): a scalar macro argument, or a value a macro
// body reads, must be compile-time known. Fabricated
// expansion values (parameter defaults, asm-dependent
// definitions, mutated variables carrying only their
// initializer, peek of target memory) are errors at the
// macro call site, never silent expansions.
//
// Run: deno run --allow-all tests/macro_unknown_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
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

const FATT = `
'fatt-macro :['n Number
  'result '[1]
  if n > 0 [result: '[ {n} * [fatt-macro {n} - 1]]]
  result
]
`;

type Case = { name: string; source: string; error?: string };
const cases: Case[] = [
    // Known values expand.
    { name: "literal", source: `include "lib/std.cazz"\n${FATT}\nprint fatt-macro 5` },
    { name: "immutable global", source: `include "lib/std.cazz"\n${FATT}\n'n 5\nprint fatt-macro n` },
    { name: "immutable local", source: `include "lib/std.cazz"\n${FATT}\n'f :['y 5 fatt-macro y]\nprint f` },
    {
        name: "pure function",
        source: `include "lib/std.cazz"\n${FATT}\n'doppio :['x Number x * 2]\nprint fatt-macro doppio 3`,
    },
    {
        name: "capture exempt (either on runtime condition)",
        source: `include "lib/std.cazz"\n'f :['x Number either x > 5 [111] [222]]\nprint f 9`,
    },
    {
        name: "asc reads a compile-time string",
        source: `include "lib/std.cazz"\nprint asc "A"`,
    },
    {
        name: "write then read in macro body",
        source: `include "lib/std.cazz"\n'counter 5\n'setc :['n Number counter: 6 '[{counter}]]\ninc counter\nprint setc 1`,
    },
    // Unknown values are clear errors.
    {
        name: "function parameter",
        source: `include "lib/std.cazz"\n${FATT}\n'f :['x Number fatt-macro x]\nprint f 5`,
        error: "'fatt-macro' parameter 'n' needs a compile-time known value, but 'x' is a function parameter",
    },
    {
        name: "parameter shadowing a global",
        source: `include "lib/std.cazz"\n${FATT}\n'x 5\n'f :['x Number fatt-macro x]\nprint f 3`,
        error: "but 'x' is a function parameter",
    },
    {
        name: "loop binder",
        source: `include "lib/std.cazz"\n${FATT}\nloop i 4 [print fatt-macro i]`,
        error: "but 'i' is assigned at runtime",
    },
    {
        name: "foreach binder",
        source: `include "lib/std.cazz"\n${FATT}\n'arr array [3 4]\nforeach arr 'i' 'v' [print fatt-macro v]`,
        error: "but 'v' is a foreach binder",
    },
    {
        name: "mutated global before the call",
        source: `include "lib/std.cazz"\n${FATT}\n'counter 5\ninc counter\nprint fatt-macro counter`,
        error: "but 'counter' is assigned at runtime",
    },
    {
        name: "mutated global after the expansion",
        source: `include "lib/std.cazz"\n${FATT}\n'counter 5\n'get :[fatt-macro counter]\ninc counter\nprint get`,
        error: "but 'counter' is assigned at runtime",
    },
    {
        name: "assigned local",
        source: `include "lib/std.cazz"\n${FATT}\n'f :['y 5 y: 6 fatt-macro y]\nprint f`,
        error: "but 'y' is assigned at runtime",
    },
    {
        name: "local initialized from a parameter",
        source: `include "lib/std.cazz"\n${FATT}\n'f :['x Number 'y x + 4 fatt-macro y]\nprint f 1`,
        error: "but 'y' is initialized from a runtime value",
    },
    {
        name: "dependency on a mutated global",
        source: `include "lib/std.cazz"\n${FATT}\n'counter 4\n'y counter + 1\n'get :[fatt-macro y]\ninc counter\nprint get`,
        error: "but 'counter' is assigned at runtime",
    },
    {
        name: "macro body reads a mutated global",
        source: `include "lib/std.cazz"\n'counter 5\n'readc :['n Number '[{counter}]]\ninc counter\nprint readc 1`,
        error: "'readc' needs a compile-time known value, but 'counter' is assigned at runtime",
    },
    {
        name: "peek of target memory",
        source: `include "lib/c64.cazz"\n'show :['n Byte '[{n}]]\nprint show peek 1024`,
        error: "but 'peek' of target memory has no compile-time value",
    },
    {
        name: "variable initialized from peek",
        source: `include "lib/c64.cazz"\n'show :['n Byte '[{n}]]\n'v peek 1024\nprint show v`,
        error: "but 'v' is initialized from a runtime value",
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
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
    ? `macro unknown probe: ${cases.length}/${cases.length}`
    : `macro unknown probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
