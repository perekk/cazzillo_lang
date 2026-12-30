// Contextual Byte literal probe: a literal adapts to the
// type another operand, element, branch or parameter
// already declares -- comparisons, multiplication/division/
// modulo, change values, emit, array-literal elements and
// either branches included. Out-of-range and negative
// literals in a Byte context are compile errors, never
// truncation or promotion; a literal fitting two overloads
// with no exact Number signature is ambiguous and refused,
// while the exact Number overload still wins and a literal
// fitting only one overload selects it by range. Indexes
// and shift counts declare no single type and stay Number.
// Removing a now-redundant !< must not change the asm.
//
// Run: deno run --allow-all tests/byte_literal_probe.ts

import { compileCazzillo } from "../cazz.ts"; // wires callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { buildLinks, createVocabulary } from "../src/vocabulary.ts";
import { absoluteFileName, analyzeDeadInits, checkForUnusedCode, optimizeSecondPass, parse, tokenizeProgram } from "../src/parser.ts";
import { sim as runSim } from "../src/sim.ts";

const libFiles: Record<string, string> = {};
for await (const entry of Deno.readDir(new URL("../lib", import.meta.url))) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`lib/${entry.name}`] = await Deno.readTextFile(
            new URL(`../lib/${entry.name}`, import.meta.url));
    }
}

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
    if (condition) {
        console.log(`ok   ${name}`);
    } else {
        failures++;
        console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
    }
}

function sim(source: string) {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.compileTarget = "sim";
    S.hostCwd = "";
    S.hostVirtualFiles = new Map(Object.entries(libFiles)
        .map(([path, text]) => [absoluteFileName(path), text]));
    S.vocabulary = createVocabulary();
    const lines: string[] = [];
    const savedLog = console.log;
    console.log = (...args: unknown[]) =>
        lines.push(args.map(a => String(a)).join(" "));
    try {
        const program = tokenizeProgram(
            `include "lib/core.cazz"\n${source}\n`,
            "probe.cazz", S.vocabulary, "sim");
        const prog = parse(S.vocabulary, program, "probe.cazz");
        optimizeSecondPass(prog);
        checkForUnusedCode(prog);
        buildLinks(prog, undefined);
        analyzeDeadInits(prog);
        runSim(S.vocabulary, prog, false);
    } catch {
        // Diagnostics below carry the error.
    } finally {
        console.log = savedLog;
    }
    const errors = (S.hostDiagnostics ?? []).filter(d => !d.warning)
        .map(d => d.message).join("\n");
    S.hostDiagnostics = null;
    S.hostVirtualFiles = null;
    return { out: lines.join("\n"), errors };
}

async function expectOut(name: string, source: string, expected: string) {
    const { out, errors } = await sim(source);
    check(name, errors === "" && out === expected,
        `out=${JSON.stringify(out)} errors=${errors}`);
}

async function expectError(name: string, source: string, needle: string) {
    const { errors } = await sim(source);
    check(name, errors.includes(needle), `errors=${errors}`);
}

// Comparisons and multiplication adapt, results unchanged.
await expectOut("comparison adapts",
    `'b 200 !<\nprint b < 201\nprint b = 200\nprint 199 < b`, "Y\nY\nY");
await expectOut("multiplication adapts, result Number",
    `'b 200 !<\nprint b * 2\nprint 3 * b`, "400\n600");
await expectOut("division/modulo adapt",
    `'b 200 !<\nprint b / 3\nprint b % 3`, "66\n2");
await expectError("comparison 300 is a range error",
    `'b 200 !<\nprint b < 300`, "does not fit in Byte (0..255) where '<'");
await expectError("multiplication 300 is a range error",
    `'b 200 !<\nprint b * 300`, "does not fit in Byte");
await expectError("negative against Byte is a range error",
    `'b 200 !<\nprint b > -1`, "the literal -1 does not fit in Byte");
await expectError("literal dividend adapts to Byte result",
    `'b 2 !<\n'x 200 / b\nprint x + 300`, "does not fit in Byte");

// change value and emit declare Byte; the index does not.
await expectOut("change value adapts",
    `'a array [0 !< 0 !<]\nchange a 1 99\nprint a at 1`, "99");
await expectError("change value 300 is a range error",
    `'a array [0 !<]\nchange a 0 300`, "does not fit in Byte");
await expectOut("emit adapts", `emit 65\nprint 1`, "A1");
await expectError("emit 300 is a range error",
    `emit 300`, "does not fit in Byte");
await expectOut("at index and shift count stay Number",
    `'a array [10 20]\nprint a at 300\n'b 1 !<\nprint b shl 300`, "0\n0");

// Array-literal initializers: declared by a non-literal
// element, by the parameter, by the assignment target, by
// a struct field; all-literal stays Number.
await expectOut("array literal mixed elements adapt",
    `'a array [0 !< 1 2]\nchange a 1 99\nprint a at 1\nprint a at 2`, "99\n2");
await expectError("array literal element 300 is a range error",
    `'a array [0 !< 300]\nprint a at 1`, "does not fit in Byte");
await expectOut("array literal argument adapts to array Byte parameter",
    `'f :['a array Byte a at 1]\nprint f array [7 8]`, "8");
await expectOut("array literal assignment adapts",
    `'a array [0 !<]\na: array [7 8]\nprint a at 1`, "8");
await expectOut("array literal struct field adapts",
    `struct S ['a array Byte]\n's new S ['a array [7 8]]\nprint s -> a at 1`, "8");
await expectOut("all-literal array stays Number",
    `'a array [1 2]\nchange a 0 300\nprint a at 0`, "300");

// Either branches declare each other's type.
await expectOut("either literal branch adapts",
    `'b 5 !<\n'x either b < 10 [40] [b]\nprint x`, "40");
await expectError("either branch 300 is a range error",
    `'b 5 !<\n'x either b < 10 [300] [b]\nprint x`, "does not fit in Byte");

// Overloads: exact Number wins, range selects, ambiguity
// is refused with a clear message, casts choose.
await expectOut("exact Number overload wins over Byte",
    `'f :['b Byte 1]\n'f :['n Number 2]\nprint f 40`, "2");
await expectOut("range selects the fitting overload",
    `'f :['b Byte 1]\n'f :['l Long 2]\nprint f 300`, "2");
await expectOut("negative selects SByte over Byte",
    `'f :['b Byte 1]\n'f :['s SByte 2]\nprint f -1\nprint f 200`, "2\n1");
await expectError("Byte against Long literal is ambiguous",
    `'f :['b Byte 1]\n'f :['l Long 2]\nprint f 40`,
    "ambiguous call: the literal at position 1 fits both byte and long");
await expectOut("explicit casts choose the overload",
    `'f :['b Byte 1]\n'f :['l Long 2]\nprint f 40 !<\nprint f 40 !l`, "1\n2");
await expectError("union without Number literal is ambiguous",
    `'Integer [Byte Long]\n'f :['i Integer i]\nprint f 40`,
    "ambiguous call");
await expectOut("union with Number literal is Number",
    `'Integer [Byte Number Long]\n'f :['i Integer i]\n'x f 40\nprint x + 300`, "340");

// Signed and Long contexts keep their own ranges.
await expectOut("SByte negative comparison and multiplication",
    `'s -5 !sb\nprint s < 0\nprint s > -10\nprint s * 2`, "Y\nY\n-10");
await expectOut("Long comparison literal adapts",
    `'l 70000 !l\nprint l > 65535 !l`, "Y");

// Removing redundant !< casts changes no asm: the adapted
// literal is the same Byte the cast produced.
async function c64Asm(source: string): Promise<string> {
    const result = await compileCazzillo({
        files: { ...libFiles, "probe.cazz": `include "lib/c64.cazz"\n${source}\n` },
        entry: "probe.cazz", target: "c64", logLevel: "quiet",
    });
    const errors = result.diagnostics.filter(d => !d.warning);
    if (errors.length > 0) {
        throw new Error(errors.map(d => d.message).join("\n"));
    }
    return result.asm;
}
const withCasts = `
'arr array [0 !< 0 !<]
'f :['b Byte 'i Byte
  change arr i 99 !<
  either b < 201 !< [b * 2 !<] [b * 3 !<]
]
print f 200 !< 1 !<
print arr at 1
emit 65 !<
`;
const withoutCasts = `
'arr array [0 !< 0]
'f :['b Byte 'i Byte
  change arr i 99
  either b < 201 [b * 2] [b * 3]
]
print f 200 1
print arr at 1
emit 65
`;
check("asm identical with casts removed",
    await c64Asm(withCasts) === await c64Asm(withoutCasts));

if (failures > 0) {
    console.log(`byte_literal_probe: ${failures} failure(s)`);
    Deno.exit(1);
}
console.log("byte_literal_probe: all ok");
