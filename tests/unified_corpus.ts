// Unified golden loop: compile once, verify, register.
//
// One pass over the golden corpus where every entry is
// compiled exactly once and everything that can be checked
// about that compilation is checked from it, in the same
// loop:
//
// - the entry (status, asm hash, diagnostics, simulator
//   output) is compared with the recorded golden;
// - C64 behavioural cases from tests/cases.json whose
//   example/mode the corpus compiles are assembled and
//   executed in VICE from that same asm, against their
//   expectScreen/expectMemory;
// - alloc-report cases are checked against the report of
//   that same compilation (requested on the example task,
//   no recompile);
// - simulator entries already ran inside buildCorpus and
//   are verified against their recorded output.
//
// Modes without a behavioural case in the corpus (VIC-20,
// VCS, linux, freebsd, Amiga, AmigaDOS and the C64
// examples no case covers) are verified by compile status:
// an ok <-> error/timeout transition blocks registration.
// Their execution checks stay where they already live
// (gate exotic sections, check_x86): those compile their
// own curated programs, not corpus entries, so there is
// no second corpus compilation to fold in.
//
// Check mode (gate frequent) fails on any golden
// difference or execution failure. Update mode registers
// the entries built in this same pass as the new golden,
// but only when every execution check passed and no
// blocker fired (see updateBlockers in corpus.ts):
// a wrong result or a status transition stops the update
// and leaves tests/golden_corpus.json untouched, instead
// of blessing a bug and recompiling everything in a
// second gate pass to find out.

import {
    approvedResultChanges,
    buildCorpus,
    checkCorpus,
    loadCorpus,
    updateBlockers,
    writeCorpus,
    type CompileTask,
} from "./corpus.ts";
import { findViceTools, runCaseAsm, type TestCase } from "./run_tests.ts";
import type { CompileOutcome } from "./compile_pool.ts";

const repoRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

export type UnifiedOptions = {
    jobs: number;
    only?: string;
    update?: boolean;
    allowResultChange?: boolean;
};

export type UnifiedResult = {
    ok: boolean;
    detail: string;
    entries: number;
    executed: number;
    differences: string[];
    blockers: string[];
    execFailures: string[];
};

// Map a suite case to its golden entry id, when the
// golden matrix compiles that example in that mode.
function goldenIdFor(testCase: TestCase): string | null {
    if (!testCase.source.startsWith("examples/")) return null;
    return `example:${testCase.source.slice("examples/".length)}:c64-zp`;
}

export async function runUnifiedCorpus(options: UnifiedOptions): Promise<UnifiedResult> {
    const { jobs, only, update = false, allowResultChange = false } = options;
    // A case belongs to the pass when its golden entry is
    // in scope, not only when its name/source happens to
    // contain the --only text: --only=c64 compiles the
    // core examples as c64-zp, so their VICE cases run too.
    const cases = (JSON.parse(await Deno.readTextFile(`${repoRoot}/tests/cases.json`)) as TestCase[])
        .filter((c) => !c.benchmark)
        .filter((c) => only === undefined || c.name.includes(only) || c.source.includes(only) ||
            (goldenIdFor(c)?.includes(only) ?? false));
    const byGoldenId = new Map<string, TestCase[]>();
    const unmapped: TestCase[] = [];
    for (const testCase of cases) {
        const id = goldenIdFor(testCase);
        if (id === null) unmapped.push(testCase);
        else byGoldenId.set(id, [...(byGoldenId.get(id) ?? []), testCase]);
    }
    const allocReportExamples = new Set(
        cases.filter((c) => c.allocReport && c.source.startsWith("examples/"))
            .map((c) => c.source.slice("examples/".length)),
    );

    const tools = await findViceTools(null);
    if (tools === null) {
        return {
            ok: false,
            detail: "dasm/x64sc not found; cannot verify execution, nothing registered",
            entries: 0,
            executed: 0,
            differences: [],
            blockers: [],
            execFailures: ["dasm/x64sc not found"],
        };
    }

    let executed = 0;
    const execFailures: string[] = [];
    // Execution runs on its own bounded queue, not inside
    // the compile hook: awaiting VICE in the hook would
    // idle a compile-pool slot (jobs is the RAM-bound
    // compile parallelism) for the whole emulator run.
    // The asm of queued cases is retained until they run;
    // that is a few MB for the whole suite. Exec
    // concurrency matches jobs: compile workers plus
    // emulator runs stay within the host's cores.
    const execQueue: Promise<void>[] = [];
    let execRunning = 0;
    const execWaiters: (() => void)[] = [];
    const enqueueExec = (run: () => Promise<void>) => {
        execQueue.push((async () => {
            if (execRunning >= jobs) {
                await new Promise<void>((resolve) => execWaiters.push(resolve));
            }
            execRunning++;
            try {
                await run();
            } finally {
                execRunning--;
                execWaiters.shift()?.();
            }
        })());
    };
    const hook = async (task: CompileTask, outcome: CompileOutcome) => {
        const mapped = byGoldenId.get(task.id);
        if (!mapped) return;
        for (const testCase of mapped) {
            executed++;
            if (!outcome.ok || outcome.asm === undefined) {
                execFailures.push(`${testCase.name}: compilation failed in unified pass`);
                continue;
            }
            if (testCase.allocReport) {
                const report = outcome.allocReport ?? "";
                const missing = testCase.allocReport.filter((s) => !report.includes(s));
                if (missing.length > 0) {
                    execFailures.push(
                        `${testCase.name}: alloc report missing expected lines: ` +
                            missing.map((s) => JSON.stringify(s)).join(", "),
                    );
                }
                continue;
            }
            const asm = outcome.asm;
            enqueueExec(async () => {
                const result = await runCaseAsm(testCase, asm, tools);
                if (!result.ok) {
                    execFailures.push(`${testCase.name}: ${result.detail.split("\n")[0]}`);
                }
            });
        }
    };

    const { entries, slowestCompile, slowestByMode } = await buildCorpus(jobs, only, {
        onCompile: hook,
        allocReportExamples,
    });
    await Promise.all(execQueue);
    const differences = await checkCorpus(entries, only);
    const golden = await loadCorpus();
    const blockers = update ? updateBlockers(golden, entries, only, allowResultChange) : [];
    const approved = update && allowResultChange
        ? approvedResultChanges(golden, entries, only)
        : [];

    console.log(`golden: ${entries.length} entries, ${differences.length} difference(s), slowest ${slowestCompile}`);
    const slowModes = Object.entries(slowestByMode)
        .sort((a, b) => b[1] - a[1])
        .map(([mode, s]) => `${mode} ${s.toFixed(1)}s`)
        .join(", ");
    console.log(`slowest compile by mode: ${slowModes}`);
    for (const line of differences.slice(0, 20)) console.log(`  golden diff: ${line}`);
    if (differences.length > 20) console.log(`  ... and ${differences.length - 20} more golden diffs`);
    for (const line of approved) console.log(`  approved result change: ${line}`);
    for (const line of blockers.slice(0, 20)) console.log(`  BLOCKER ${line}`);
    if (blockers.length > 20) console.log(`  ... and ${blockers.length - 20} more blockers`);
    for (const line of execFailures.slice(0, 20)) console.log(`  FAIL ${line}`);
    if (unmapped.length > 0) {
        console.log(`  FAIL ${unmapped.length} case(s) not mapped to a golden entry: ` +
            unmapped.map((c) => c.name).join(", "));
    }

    const verified = execFailures.length === 0 && unmapped.length === 0 && entries.length > 0;
    let registered = "";
    if (update && verified && blockers.length === 0) {
        const written = await writeCorpus(golden, entries, only);
        registered = `, registered ${written.replaced} replaced + ${written.added} new ` +
            `(${written.total} total) from the same compilations`;
        console.log(`golden registered${registered}`);
    } else if (update) {
        console.log("golden NOT registered: verification failed or blockers above; " +
            "tests/golden_corpus.json untouched");
    }

    const ok = verified && blockers.length === 0 && (update || differences.length === 0);
    return {
        ok,
        detail: `${entries.length} golden entries, ${executed} VICE/alloc cases executed ` +
            `from the same compilations, ${execFailures.length} exec failures, ` +
            `${unmapped.length} unmapped cases, ${differences.length} golden difference(s)` +
            (update ? `, ${blockers.length} blocker(s)${registered}` : ""),
        entries: entries.length,
        executed,
        differences,
        blockers,
        execFailures,
    };
}
