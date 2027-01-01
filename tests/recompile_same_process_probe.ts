// Regression test: repeated compileCazzillo() calls in the same
// process must be independent. Definition-site alias state
// (definitionAliasRegistry, contextIdIndex, macroGroupIndex) was
// not reset between compilations, so compiling Life and then
// Caves in one process crashed in checkForUnusedCode, and alias
// names in the asm drifted from a fresh process.
//
// Usage (from the repository root):
//   deno run --allow-all tests/recompile_same_process_probe.ts
// Named *_probe.ts so tests/run_probes.ts discovers it and it
// runs in every frequent gate.

import { compileCazzillo } from "../cazz.ts";

// Every lib/*.cazz present on disk goes into the virtual
// filesystem: a hardcoded name list silently went stale when
// lib/memset.cazz was extracted and lib/c64.cazz started
// including it, and this test died before its real checks.
const files: Record<string, string> = {};
for await (const entry of Deno.readDir(new URL("../lib", import.meta.url))) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        files[`/lib/${entry.name}`] = await Deno.readTextFile(
            new URL(`../lib/${entry.name}`, import.meta.url),
        );
    }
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

// The original crash: Life, then Caves, one process (zp:
// the C64 classic whole-program mode was removed).
const lifeZp = await compileExample("examples/c64/30_C64_life.cazz", true);
const cavesFirst = await compileExample("examples/c64/52_C64_caves.cazz", true);
check("life then caves zp in one process", lifeZp.length > 0 && cavesFirst.length > 0);

// Classic removal contract: zpRegisters:false throws a
// clear error on c64 (the default target), and stays the
// working escape hatch on vic20.
let classicError = "";
try {
    await compileExample("examples/c64/30_C64_life.cazz", false);
} catch (e) {
    classicError = (e as Error).message;
}
check("c64 zpRegisters:false throws the classic-removed error",
    classicError.includes("zpRegisters: false (classic) was removed for the c64 target"));
const vic20Classic = await compileCazzillo({
    files: { ...files, "/main.cazz": "include \"lib/core.cazz\"\nprint 42\n" },
    entry: "/main.cazz", target: "vic20", zpRegisters: false,
    logLevel: "quiet",
});
check("vic20 zpRegisters:false still compiles classic",
    vic20Classic.asm.length > 0);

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
// This source used to fall back (record construction /
// composite print); the residual zp work brought it to
// zero fallback, which is what licensed removing the C64
// classic mode. The report must say so, not invent sites.
check("zp fallback report is zero for the former fallback source",
    (fallbackReported.zpFallbackReport ?? "").includes(
        "zp fallback report: 0 emitted fallback occurrence(s), 0 site(s)"));

if (failures > 0) {
    console.log(`${failures} failure(s)`);
    Deno.exit(1);
}
console.log("all recompilation checks passed");
