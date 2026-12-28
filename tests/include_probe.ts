// Include idempotence probe: including the same file
// again within one program -- directly, through
// another file, or down both sides of a diamond -- is
// a no-op, so libraries can include what they need
// (lib/sharp.cazz and lib/sharp-real.cazz both include
// lib/std.cazz) without the program tracking who
// already brought it in. The included file here holds
// a derive, a struct and a variable: a second copy of
// any of them is a redefinition error, so a clean
// parse proves the tokens arrived exactly once. Each
// case is a fresh compilation in the same process, so
// the cases together also prove nothing leaks from
// one compilation to the next.
//
// Run: deno run --allow-all tests/include_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { absoluteFileName, parse, tokenizeProgram } from "../src/parser.ts";

const FILES: Record<string, string> = {
    "a.cazz": `derive Peso Long
struct Punto ['px Number]
'x 41
`,
    "b.cazz": `include "a.cazz"
'w 2
`,
    "c.cazz": `include "a.cazz"
'v 3
`,
    "d.cazz": `include "e.cazz"
'dval 1
`,
    "e.cazz": `include "d.cazz"
'eval 2
`,
    "f.cazz": `'q 3
`,
};

function probe(source: string): { ok: boolean; error: string } {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    S.hostCwd = "";
    S.hostVirtualFiles = new Map(
        Object.entries(FILES).map(([path, text]) => [absoluteFileName(path), text]),
    );
    const filename = absoluteFileName("main.cazz");
    try {
        const program = tokenizeProgram(source, filename, S.vocabulary, "sim");
        parse(S.vocabulary, program, filename);
        return { ok: true, error: "" };
    } catch (e) {
        const diags = (S.hostDiagnostics ?? []).map(d => d.message).join("; ");
        return { ok: false, error: diags || (e as Error).message };
    } finally {
        S.hostDiagnostics = null;
        S.hostVirtualFiles = null;
        S.hostCwd = null;
    }
}

type Case = { name: string; source: string };
const cases: Case[] = [
    {
        name: "direct double include",
        source: `include "a.cazz"\ninclude "a.cazz"\n'y x + 1`,
    },
    {
        name: "transitive double include",
        source: `include "a.cazz"\ninclude "b.cazz"\n'y x + w`,
    },
    {
        name: "diamond include",
        source: `include "b.cazz"\ninclude "c.cazz"\n'y x + w + v`,
    },
    {
        name: "same file, different spellings",
        source: `include "a.cazz"\ninclude "./a.cazz"\ninclude "sub/../a.cazz"\n'y x + 1`,
    },
    {
        name: "include cycle",
        source: `include "d.cazz"\n'y dval + eval`,
    },
    {
        name: "distinct files both arrive",
        source: `include "a.cazz"\ninclude "f.cazz"\n'y x + q`,
    },
];

let failures = 0;
for (const testCase of cases) {
    const result = probe(testCase.source);
    if (!result.ok) {
        failures++;
        console.log(`FAIL ${testCase.name}: ${result.error}`);
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
console.log(failures === 0
    ? `include probe: ${cases.length}/${cases.length}`
    : `include probe: ${failures} failure(s)`);
if (failures > 0) Deno.exit(1);
