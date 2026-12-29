// Type-union signature probe: a union parameter is a set
// of types in ONE definition's signature, matched by
// membership and specialised lazily per combination
// actually called -- never a cartesian explosion of
// textual clones. Two signatures that can match the same
// call collide and are refused at definition time
// (Perekk, 2026-12-29: no most-specific-wins), diagnostics
// name the signature as written, and the first-style
// refusal and the lowercase union-name warning survive.
//
// Run: deno run --allow-all tests/union_signatures_probe.ts

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { parse, tokenizeProgram } from "../src/parser.ts";

let failures = 0;
function check(name: string, got: unknown, expected: unknown) {
    const ok = JSON.stringify(got) === JSON.stringify(expected);
    if (ok) {
        console.log(`ok   ${name}`);
    } else {
        failures++;
        console.log(`FAIL ${name}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(got)}`);
    }
}

function compile(source: string): { diagnostics: typeof S.hostDiagnostics, prog?: unknown } {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.caxxEnabled = false;
    S.vocabulary = createVocabulary();
    try {
        const program = tokenizeProgram(source, "probe.cazz", S.vocabulary, "sim");
        const prog = parse(S.vocabulary, program, "probe.cazz");
        return { diagnostics: S.hostDiagnostics, prog };
    } catch {
        return { diagnostics: S.hostDiagnostics };
    } finally {
        S.hostDiagnostics = null;
    }
}

const errors = (source: string) =>
    (compile(source).diagnostics ?? []).filter(d => !d.warning).map(d => d.message);
const warnings = (source: string) =>
    (compile(source).diagnostics ?? []).filter(d => d.warning).map(d => d.message);

// Concrete Byte beside a union containing Byte: both can
// match pen with a Byte, so the second definition is a
// signature collision naming both signatures and Byte.
check("concrete beside union collides",
    errors([
        `'Color [Byte Number]`,
        `'pen :['c Byte c]`,
        `'pen :['c Color c]`,
    ].join("\n")).map(m => m.includes("signature collision")
        && m.includes("pen(byte)") && m.includes("pen(Color)")
        && m.includes("both accept byte")),
    [true]);

// Two partially overlapping unions collide on the shared
// member, whichever order they are written in.
check("overlapping unions collide",
    errors([
        `'pen :['c [Byte Number] c]`,
        `'pen :['c [Number Long] c]`,
    ].join("\n")).map(m => m.includes("signature collision")
        && m.includes("pen([Byte Number])")
        && m.includes("pen([Number Long])")
        && m.includes("both accept number")),
    [true]);

// Disjoint overloads beside a union stay legal.
check("disjoint overload beside union is fine",
    errors([
        `include "lib/std.cazz"`,
        `'Color [Byte Number]`,
        `'pen :['c Color c]`,
        `'pen :['c String c]`,
        `print pen 5 !<`,
        `print pen 700`,
        `print pen "x"`,
    ].join("\n")),
    []);

// An identical duplicate signature collides too.
check("identical duplicate collides",
    errors([
        `'pen :['c Byte c]`,
        `'pen :['c Byte c]`,
    ].join("\n")).map(m => m.includes("signature collision")),
    [true]);

// Lazy specialisation: show over Integer, called with
// Byte and Long only, registers the template plus the
// Long combination -- not eight clones.
{
    const { prog } = compile([
        `include "lib/std.cazz"`,
        `'show :['n Integer print n]`,
        `show 5 !<`,
        `show 70000 !l`,
    ].join("\n")) as { prog: { context: { varsDefinition: Record<string, { signatures?: unknown[] }> } } };
    check("lazy: template plus called combination only",
        prog.context.varsDefinition["show"].signatures?.length, 2);
}

// A signature error names the union as written, not the
// member combination grouped first.
check("diagnostic shows written union signature",
    errors([
        `include "lib/std.cazz"`,
        `'Color [Byte Number]`,
        `'pen :['c Color c]`,
        `print pen "x"`,
    ].join("\n")).map(m => m.includes("pen(Color)")),
    [true]);

// first-style refusal: the element type of a union-typed
// array parameter depends on the concrete member.
check("first-style refusal survives",
    errors([
        `'Lista [array Byte array Number]`,
        `'first :['l Lista l at 0]`,
    ].join("\n")).map(m => m.includes("depends on the concrete member")),
    [true]);

// Lowercase union names warn, as before.
check("lowercase union name warns",
    warnings(`include "lib/std.cazz"\n'color [Byte Number]\n'pen :['c color c]\nprint pen 5 !<`)
        .map(m => m.includes("should start uppercase")),
    [true]);

if (failures > 0) {
    console.log(`${failures} union signature probe failures`);
    Deno.exit(1);
}
console.log("union signatures probe: all cases pass");
