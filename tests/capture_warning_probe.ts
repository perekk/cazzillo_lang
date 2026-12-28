// Silent argument capture warning probe (Perekk,
// 2026-12-28): a default-priority prefix call returning a
// value cuts its last parameter by arity balance, so
// `1024 + 40 * rnd 25 + rnd 40` reads as
// `1024 + 40 * rnd [25 + rnd 40]` and entities spawn off
// screen. The compiler warns once per written call site,
// showing both readings; brackets silence it in either
// direction. This probe parses each case and checks the
// warnings collected through hostDiagnostics, the same
// channel the studio gutter reads.
//
// Run: deno run --allow-all tests/capture_warning_probe.ts

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, logError, resetCompilerState } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { parse, tokenizeProgram } from "../src/parser.ts";

type Case = {
    name: string;
    source: string;
    // Substrings of the expected capture warnings, in
    // order. Empty means the case must stay silent.
    expect: string[];
};

const core = `include "lib/core.cazz"\n`;
const c64 = `include "lib/c64.cazz"\n`;
const h = `'h :['limit Number limit * 2]\n`;

const cases: Case[] = [
    {
        name: "entities form warns",
        source: c64 + `'pos 1024 + 40 * rnd 25 + rnd 40`,
        expect: [`'rnd' captures '25 + rnd 40' as its argument, so this reads as rnd [25 + rnd 40]; write [rnd 25] if '+' should apply to its result`],
    },
    {
        // Class 2, excluded by corpus measurement: a call
        // opening the right-hand side capturing its
        // argument expression is the conscious idiom
        // (fact n - 1, peek addr + i).
        name: "call opening the right-hand side stays silent",
        source: core + h + `'x h 10 + 3`,
        expect: [],
    },
    {
        name: "nested in print stays silent",
        source: core + h + `print h 10 + 3`,
        expect: [],
    },
    {
        name: "peek address arithmetic stays silent",
        source: c64 + `'addr 2000\n'x peek addr + 1`,
        expect: [],
    },
    {
        name: "recursive call warns once",
        source: core + `'fact :['n Number either n < 2 [1] [n * fact n - 1]]\nprint fact 5\nprint fact 6`,
        expect: [`'fact' captures 'n - 1'`],
    },
    {
        name: "bracketed calls stay silent",
        source: c64 + `'pos 1024 + 40 * [rnd 25] + [rnd 40]`,
        expect: [],
    },
    {
        name: "explicit capture stays silent",
        source: core + h + `'x h [10 + 3]`,
        expect: [],
    },
    {
        name: "atomic argument stays silent",
        source: c64 + `'x 3 + rnd 10`,
        expect: [],
    },
    {
        name: "scrolls poke pattern stays silent",
        source: c64 + `poke 1024 + 24 * 40 + rnd 40 1 !<`,
        expect: [],
    },
    {
        name: "Bool capture stays silent",
        source: core + `'check :['b Bool print b]\ncheck 1 < 2 or 3 < 4`,
        expect: [],
    },
    {
        name: "arithmetic inside Bool capture stays silent",
        source: core + `'check :['b Bool print b]\n'x 5\ncheck x + 1 < 10`,
        expect: [],
    },
    {
        name: "zero-arity call stays silent",
        source: core + `'z :[7]\nprint z + 3`,
        expect: [],
    },
    {
        name: "void statement word stays silent",
        source: core + `'draw :['n Number print n]\ndraw 10 + 3`,
        expect: [],
    },
    {
        name: "declared priority stays silent",
        source: core + `'h :[prefix priority 80 'limit Number limit * 2]\n'x 2 * h 10 + 3`,
        expect: [],
    },
    {
        name: "macro DSL capture stays silent",
        source: `include "lib/std.cazz"\n'n 5\nloop 'i' n + 2 [print i]`,
        expect: [],
    },
];

let failures = 0;
for (const testCase of cases) {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.caxxEnabled = false;
    S.vocabulary = createVocabulary();
    let warnings: string[] = [];
    try {
        const program = tokenizeProgram(
            testCase.source, "probe.cazz", S.vocabulary, "c64");
        parse(S.vocabulary, program, "probe.cazz");
        warnings = (S.hostDiagnostics ?? [])
            .filter(d => d.warning && d.message.includes("captures '"))
            .map(d => d.message);
    } catch {
        const errors = (S.hostDiagnostics ?? [])
            .filter(d => !d.warning).map(d => d.message).join("; ");
        console.log(`FAIL ${testCase.name}: parse error: ${errors}`);
        failures++;
        continue;
    } finally {
        S.hostDiagnostics = null;
    }
    const ok = warnings.length === testCase.expect.length
        && testCase.expect.every((expected, i) =>
            warnings[i].includes(expected));
    if (ok) {
        console.log(`ok   ${testCase.name}`);
    } else {
        failures++;
        console.log(`FAIL ${testCase.name}`);
        console.log(`  expected: ${JSON.stringify(testCase.expect)}`);
        console.log(`  got:      ${JSON.stringify(warnings)}`);
    }
}

// --quiet suppresses warnings on the console channel,
// normal shows them; hostDiagnostics above already proved
// the studio channel carries them at quiet.
for (const [level, expected] of [["quiet", 0], ["normal", 1]] as const) {
    resetCompilerState();
    S.hostDiagnostics = null;
    S.compilerLogLevel = level;
    S.sourceCode["probe.cazz"] = `'x h 10 + 3`;
    const lines: string[] = [];
    const original = { log: console.log, warn: console.warn };
    console.log = (...args: unknown[]) => lines.push(args.join(" "));
    console.warn = (...args: unknown[]) => lines.push(args.join(" "));
    try {
        logError({ filename: "probe.cazz", row: 1, col: 4 },
            `'h' captures '10 + 3' as its argument`, true);
    } finally {
        console.log = original.log;
        console.warn = original.warn;
    }
    const shown = lines.filter(line => line.includes("WARNING")).length;
    if (shown === expected) {
        console.log(`ok   --${level} warning visibility`);
    } else {
        failures++;
        console.log(`FAIL --${level} warning visibility: ${shown} shown`);
    }
}

if (failures > 0) {
    console.log(`${failures} capture warning probe failures`);
    Deno.exit(1);
}
console.log("capture warning probe: all cases pass");
