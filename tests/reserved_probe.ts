// Reserved-range probe: a library header may declare
//   ; reserved: [$C400-$CFFF]
// and the absolute slot allocator must never place a
// variable or signature slot inside the interval --
// exhaustion is a clear compile error naming the range
// and the declaring file, never a silent walk into
// memory the library owns (the graphics library's
// colour cells were corrupted exactly that way when a
// large probe's slots crossed $C400 undeclared).
// Overlapping declarations from two libraries union.
//
// Run: deno run --allow-all tests/reserved_probe.ts
// Exit code is non-zero when a case stops behaving.

import { compileCazzillo } from "../cazz.ts";

// 800 live Byte globals: 800 slot bytes from $C100,
// crossing $C400 -- the original minimal reproduction.
function manyGlobals(count: number): string {
    const lines: string[] = ['include "lib/std.cazz"'];
    for (let i = 0; i < count; i++) lines.push(`'g${i} peek ${0x2000 + i}`);
    // Sum them all (in blocks) so none is dead code.
    let block = 0;
    for (let i = 0; i < count; i += 50) {
        const terms = Array.from(
            { length: Math.min(50, count - i) },
            (_, j) => `g${i + j}`).join(" + ");
        lines.push(`'sum${block++} ${terms}`);
    }
    lines.push(`'sink ${Array.from({ length: block }, (_, j) => `sum${j}`).join(" + ")}`);
    lines.push("print sink");
    return lines.join("\n") + "\n";
}

type Case = {
    name: string,
    files: Record<string, string>,
    entry: string,
    expectOk: boolean,
    expectText?: string,
};

const cases: Case[] = [
    {
        name: "overflow past a reserved range is a clear error",
        files: {
            "main.cazz": `include "gfx.cazz"\n${manyGlobals(800)}`,
            "gfx.cazz": "; reserved: [$C400-$CFFF]\n'gfxmark 1\n",
        },
        entry: "main.cazz",
        expectOk: false,
        expectText: "$C400-$CFFF",
    },
    {
        name: "same program without the declaration compiles",
        files: { "main.cazz": manyGlobals(800) },
        entry: "main.cazz",
        expectOk: true,
    },
    {
        name: "small program with a reserved range compiles",
        files: {
            "main.cazz": `include "gfx.cazz"\n${manyGlobals(100)}`,
            "gfx.cazz": "; reserved: [$C400-$CFFF]\n'gfxmark 1\n",
        },
        entry: "main.cazz",
        expectOk: true,
    },
    {
        name: "overlapping declarations from two libraries union",
        files: {
            "main.cazz": `include "a.cazz"\ninclude "b.cazz"\n${manyGlobals(800)}`,
            "a.cazz": "; reserved: [$C400-$C7FF]\n'amark 1\n",
            "b.cazz": "; reserved: [$C600-$CFFF]\n'bmark 1\n",
        },
        entry: "main.cazz",
        expectOk: false,
        expectText: "a.cazz",
    },
    {
        name: "malformed reserved header is a clear error",
        files: {
            "main.cazz": `include "gfx.cazz"\nprint 1\n`,
            "gfx.cazz": "; reserved: [banana]\n'gfxmark 1\n",
        },
        entry: "main.cazz",
        expectOk: false,
        expectText: "malformed reserved header",
    },
];

const libFiles: Record<string, string> = {};
for await (const entry of Deno.readDir(new URL("../lib", import.meta.url))) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`lib/${entry.name}`] = await Deno.readTextFile(
            new URL(`../lib/${entry.name}`, import.meta.url));
    }
}

let failures = 0;
for (const testCase of cases) {
    let ok = true;
    let text = "";
    try {
        const result = await compileCazzillo({
            files: { ...libFiles, ...testCase.files },
            entry: testCase.entry,
            target: "c64",
        });
        text = result.diagnostics.map(d => d.message).join("; ");
        ok = result.diagnostics.every(d => d.severity !== "error");
    } catch (e) {
        ok = false;
        text = (e as Error).message;
    }
    const textOk = testCase.expectText === undefined
        || text.includes(testCase.expectText);
    if (ok !== testCase.expectOk || !textOk) {
        failures++;
        console.log(`FAIL ${testCase.name}: ok=${ok} expected ${testCase.expectOk}`
            + (testCase.expectText ? `, text '${text}' should contain '${testCase.expectText}'` : ""));
    } else {
        console.log(`ok   ${testCase.name}`);
    }
}
if (failures > 0) {
    console.log(`${failures} reserved probe case(s) failed`);
    Deno.exit(1);
}
console.log("reserved probe: all cases pass");
