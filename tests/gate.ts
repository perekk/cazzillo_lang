// Unified test gate, two levels (decided 2026-12-28).
//
// Frequent gate (target <= 10 minutes): probes, the
// golden corpus and the C64 VICE suite in ONE pass --
// each example/mode is compiled once, the asm is
// compared with the golden corpus and, when a suite
// case covers that example/mode, assembled and executed
// in VICE from the same asm -- plus check_x86.
// Compilation of every example class stays here via the
// golden matrix, exotic classes included. The C64 classic
// whole-program mode was removed once zp reached zero
// fallback on the examples; its golden entries and suite
// twins went with it, which is most of the frequent-gate
// saving this removal buys.
//
// Exotic level (on request / before an important push):
// execution on the rare platforms -- Amiga FS-UAE,
// Sharp harness, VCS/Stella. No persistent-emulator
// injection there, by decision: they run rarely.
//
// Usage:
//   deno run --allow-all tests/gate.ts [frequent|exotic|all]
//       [--jobs=N] [--only=TEXT]
// --only restricts the unified pass to golden ids / case
// names containing TEXT and probes to matching names;
// x86/exotic sections are skipped under --only.
// Section times are printed every run.

import { buildCorpus, checkCorpus, type CompileTask } from "./golden_corpus.ts";
import { findViceTools, runAllocReport, runCaseAsm, type TestCase } from "./run_tests.ts";
import { CompilePool, readLibFiles, type CompileOutcome } from "./compile_pool.ts";

const repoRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

type Section = { name: string; seconds: number; ok: boolean; detail: string };

async function runSection(
    name: string,
    fn: () => Promise<{ ok: boolean; detail: string }>,
): Promise<Section> {
    const started = performance.now();
    console.log(`\n== ${name} ==`);
    const { ok, detail } = await fn();
    const seconds = (performance.now() - started) / 1000;
    console.log(`-- ${name}: ${ok ? "ok" : "FAIL"} in ${seconds.toFixed(1)}s (${detail})`);
    return { name, seconds, ok, detail };
}

async function subprocess(args: string[]): Promise<{ ok: boolean; detail: string }> {
    const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-all", ...args],
        cwd: repoRoot,
        stdout: "inherit",
        stderr: "inherit",
    }).output();
    return { ok: out.success, detail: `exit ${out.code}` };
}

// Map a suite case to its golden entry id, when the
// golden matrix compiles that example in that mode.
function goldenIdFor(testCase: TestCase): string | null {
    if (!testCase.source.startsWith("examples/")) return null;
    const mode = "c64-zp";
    return `example:${testCase.source.slice("examples/".length)}:${mode}`;
}

async function unifiedPass(jobs: number, only?: string): Promise<{ ok: boolean; detail: string }> {
    const cases = (JSON.parse(await Deno.readTextFile(`${repoRoot}/tests/cases.json`)) as TestCase[])
        .filter((c) => !c.benchmark)
        .filter((c) => only === undefined || c.name.includes(only) || c.source.includes(only));
    const allocCases = cases.filter((c) => c.allocReport);
    const execCases = cases.filter((c) => !c.allocReport);
    const byGoldenId = new Map<string, TestCase[]>();
    const unmapped: TestCase[] = [];
    for (const testCase of execCases) {
        const id = goldenIdFor(testCase);
        if (id === null) unmapped.push(testCase);
        else byGoldenId.set(id, [...(byGoldenId.get(id) ?? []), testCase]);
    }

    const tools = await findViceTools(null);
    if (tools === null) return { ok: false, detail: "dasm/x64sc not found" };

    let executed = 0;
    let execFailures = 0;
    const failureLines: string[] = [];
    const hook = async (task: CompileTask, outcome: CompileOutcome) => {
        const mapped = byGoldenId.get(task.id);
        if (!mapped) return;
        for (const testCase of mapped) {
            executed++;
            if (!outcome.ok || outcome.asm === undefined) {
                execFailures++;
                failureLines.push(`${testCase.name}: compilation failed in unified pass`);
                continue;
            }
            const result = await runCaseAsm(testCase, outcome.asm, tools);
            if (!result.ok) {
                execFailures++;
                failureLines.push(`${testCase.name}: ${result.detail.split("\n")[0]}`);
            }
        }
    };

    const { entries, slowestCompile, slowestByMode } = await buildCorpus(jobs, only, hook);
    const differences = await checkCorpus(entries, only);
    for (const line of differences.slice(0, 20)) console.log(`  golden diff: ${line}`);
    if (differences.length > 20) console.log(`  ... and ${differences.length - 20} more golden diffs`);
    console.log(`golden: ${entries.length} entries, ${differences.length} difference(s), slowest ${slowestCompile}`);
    const slowModes = Object.entries(slowestByMode)
        .sort((a, b) => b[1] - a[1])
        .map(([mode, s]) => `${mode} ${s.toFixed(1)}s`)
        .join(", ");
    console.log(`slowest compile by mode: ${slowModes}`);

    // Cases the golden matrix does not compile (none at
    // the time of writing) and alloc-report cases compile
    // separately; both are counted and declared.
    let extraFailures = 0;
    if (unmapped.length > 0 || allocCases.length > 0) {
        const pool = new CompilePool(1, await readLibFiles(repoRoot));
        try {
            for (const testCase of allocCases) {
                const result = await runAllocReport(testCase, pool);
                executed++;
                if (!result.ok) {
                    extraFailures++;
                    failureLines.push(`${testCase.name}: ${result.detail.split("\n")[0]}`);
                }
            }
        } finally {
            pool.close();
        }
    }
    for (const line of failureLines.slice(0, 20)) console.log(`  FAIL ${line}`);
    const ok = differences.length === 0 && execFailures === 0 && extraFailures === 0
        && unmapped.length === 0;
    return {
        ok,
        detail: `${entries.length} golden entries, ${executed} VICE/alloc cases executed ` +
            `from the same compilations, ${execFailures + extraFailures} exec failures, ` +
            `${unmapped.length} unmapped cases`,
    };
}

async function main() {
    let level = "frequent";
    let jobs = 2; // RAM: jobs=3 OOM-killed the unified pass
    let only: string | undefined;
    let skipProbes = false;
    for (const arg of Deno.args) {
        if (arg === "frequent" || arg === "exotic" || arg === "all") level = arg;
        else if (arg.startsWith("--jobs=")) jobs = Math.max(1, Number(arg.slice(7)) || 1);
        else if (arg.startsWith("--only=")) only = arg.slice(7);
        else if (arg === "--no-probes") skipProbes = true;
        else {
            console.error(`unknown argument "${arg}": expected frequent|exotic|all, --jobs=N, --only=TEXT`);
            Deno.exit(2);
        }
    }
    const sections: Section[] = [];
    const started = performance.now();

    if (level === "frequent" || level === "all") {
        if (only === undefined && !skipProbes) {
            sections.push(await runSection("probes", () =>
                subprocess([`${repoRoot}/tests/run_probes.ts`, `--jobs=${jobs}`])));
        }
        sections.push(await runSection("unified golden+VICE", () => unifiedPass(jobs, only)));
        if (only === undefined) {
            sections.push(await runSection("x86", () =>
                subprocess([`${repoRoot}/tests/check_x86.ts`])));
        }
    }
    if (level === "exotic" || level === "all") {
        sections.push(await runSection("exotic sharp", () =>
            subprocess([`${repoRoot}/tests/check_sharp.ts`])));
        sections.push(await runSection("exotic vcs", () =>
            subprocess([`${repoRoot}/tests/check_vcs.ts`])));
        sections.push(await runSection("exotic amiga", () =>
            subprocess([`${repoRoot}/tests/check_amiga.ts`])));
    }

    const total = (performance.now() - started) / 1000;
    console.log(`\n== gate ${level} summary ==`);
    for (const s of sections) {
        console.log(`  ${s.ok ? "ok  " : "FAIL"} ${s.name}: ${s.seconds.toFixed(1)}s`);
    }
    console.log(`  total: ${total.toFixed(1)}s (${(total / 60).toFixed(1)} min), jobs=${jobs}` +
        (level === "frequent" ? `, target 600s: ${total <= 600 ? "reached" : "not reached"}` : ""));
    Deno.exit(sections.every((s) => s.ok) ? 0 : 1);
}

await main();
