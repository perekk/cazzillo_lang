// Regression test: repeated compileCazzillo() calls in the same
// process must be independent. Definition-site alias state
// (definitionAliasRegistry, contextIdIndex, macroGroupIndex) was
// not reset between compilations, so compiling Life and then
// Caves in one process crashed in checkForUnusedCode, and alias
// names in the asm drifted from a fresh process.
//
// Usage (from the repository root):
//   deno run --allow-all tests/recompile_same_process.ts

import { compileCazzillo } from "../cazz.ts";

const files: Record<string, string> = {};
for (const name of ["core", "std", "c64", "ansi", "freebsd", "runtime"]) {
    files[`/lib/${name}.cazz`] = await Deno.readTextFile(
        new URL(`../lib/${name}.cazz`, import.meta.url),
    );
}

async function compileExample(path: string, zpRegisters: boolean) {
    const source = await Deno.readTextFile(new URL(`../${path}`, import.meta.url));
    const result = await compileCazzillo({
        files: { ...files, "/main.cazz": source },
        entry: "/main.cazz",
        zpRegisters,
        logLevel: "quiet",
    });
    return result.asm;
}

let failures = 0;
function check(label: string, condition: boolean) {
    console.log(`${condition ? "ok" : "FAIL"} - ${label}`);
    if (!condition) failures++;
}

// The original crash: Life classic, then Caves classic, one process.
const lifeClassic = await compileExample("examples/c64/30_C64_life.cazz", false);
const cavesClassic = await compileExample("examples/c64/52_C64_caves.cazz", false);
check("life then caves classic in one process", lifeClassic.length > 0 && cavesClassic.length > 0);

// Recompiling the same program must produce identical asm every
// time (alias/group counters reset, no state leaks).
const cavesZp1 = await compileExample("examples/c64/52_C64_caves.cazz", true);
const plasmaZp = await compileExample("examples/c64/68_C64_plasma_bench.cazz", true);
const cavesZp2 = await compileExample("examples/c64/52_C64_caves.cazz", true);
const plasmaZp2 = await compileExample("examples/c64/68_C64_plasma_bench.cazz", true);
check("caves zp asm identical across recompiles", cavesZp1 === cavesZp2);
check("plasma zp asm identical across recompiles", plasmaZp === plasmaZp2);

// Zp fallback report: opt-in only, categories with file/line,
// and collecting it must not change the generated asm.
const fallbackSource = `include "lib/c64.cazz"
struct Point [ 'x Number 'y Number ]
'points array 2 Point
change points 0 new Point [ 'x 1 'y 2 ]
print points
emit 65 !<
`;
const fallbackPlain = await compileCazzillo({
    files: { ...files, "/main.cazz": fallbackSource },
    entry: "/main.cazz", zpRegisters: true, logLevel: "quiet",
});
const fallbackReported = await compileCazzillo({
    files: { ...files, "/main.cazz": fallbackSource },
    entry: "/main.cazz", zpRegisters: true, logLevel: "quiet",
    zpFallbackReport: true,
});
check("zp fallback report absent by default",
    fallbackPlain.zpFallbackReport === undefined);
check("zp fallback report does not change asm",
    fallbackPlain.asm === fallbackReported.asm);
check("zp fallback report names categories and lines",
    (fallbackReported.zpFallbackReport ?? "").includes("zp fallback report:")
    && (fallbackReported.zpFallbackReport ?? "").includes("/main.cazz:6:")
    && (fallbackReported.zpFallbackReport ?? "").includes("unsupported-or-register-pressure"));

if (failures > 0) {
    console.log(`${failures} failure(s)`);
    Deno.exit(1);
}
console.log("all recompilation checks passed");
