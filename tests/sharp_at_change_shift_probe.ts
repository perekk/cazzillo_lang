// Sharp at/change offset: element size is a power of
// two known at compile time (word 2, pair 4, wide 8),
// so the runtime helpers must shift the index, never
// call the 16-iteration generic MUL16. Regression:
// Non-compact Byte arrays once ran sieve 2.7x slower
// than compact for this alone; Byte elements are now
// packed in both modes, word/pair/wide still shift. Each
// helper is reached from two sites: compact inlines a
// single-site routine, label and all, which would hide
// the body this probe inspects.
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const files: Record<string, string> = {};
for (const name of ["core", "std", "runtime", "sharp", "decimal",
    "sharp-real"]) {
    files[`/lib/${name}.cazz`] =
        Deno.readTextFileSync(root + `lib/${name}.cazz`);
}

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok" : "FAIL"} ${name} ${detail}`);
    if (!ok) failures++;
};

const cases: [string, string, string[]][] = [
    ["word", `include "lib/sharp.cazz"
'a array 300 Number
change a 257 1234
change a 258 1235
prin [a at 257]
prin [a at 258]`,
        ["RT_AT_WORD:", "RT_CHANGE_WORD:"]],
    ["byte-packed", `include "lib/sharp.cazz"
'a array 300 Byte
change a 257 7 !<
change a 258 8 !<
prin [a at 257]
prin [a at 258]`,
        ["RT_AT_WORD:", "RT_CHANGE_WORD:"]],
    ["wide8", `include "lib/sharp.cazz"
'a array 4 2Long
change a 3 123456789 !2l
change a 2 123456788 !2l
prin [a at 3]
prin [a at 2]`,
        ["RT_AT_WIDE8:", "RT_CHANGE_WIDE8:"]],
];

for (const compact of [false, true]) {
    for (const [name, source, labels] of cases) {
        const built = await compileCazzillo({
            files: { ...files, "/main.cazz": source },
            entry: "/main.cazz", target: "sharp",
            sharpRam: 8192, sharpRom: "A03", compact,
            logLevel: "quiet",
        });
        const asm = built.asm ?? "";
        const tag = `${name} compact=${compact}`;
        check(tag + " compiles", built.binary !== undefined);
        for (const label of labels) {
            const start = asm.indexOf(label);
            if (name === "byte-packed") {
                // Packed byte elements in both modes use
                // AT_BYTE/CHANGE_BYTE instead of word helpers.
                check(tag + " packed byte path",
                    compact
                        ? asm.includes(label === "RT_AT_WORD:"
                            ? "RT_AT_BYTE:" : "RT_CHANGE_BYTE:")
                        : !asm.includes(label), label);
                continue;
            }
            check(tag + " has " + label, start >= 0);
            if (start < 0) continue;
            const body = asm.slice(start, asm.indexOf("\nRTN", start));
            check(tag + " " + label + " no MUL16",
                !body.includes("RT_MUL16"), body.slice(0, 120));
        }
    }
}
console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
