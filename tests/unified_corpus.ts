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
import type { Entry } from "./corpus.ts";
import type { CheckpointStore } from "./gate_checkpoint.ts";

// Per-entry checkpoint payload: the built Entry (exactly
// what register mode writes) plus the execution cases
// verified green from that compilation. A resumed entry
// is neither recompiled nor re-executed; its payload
// joins the fresh entries for the diff/blocker/register
// decisions, so register mode still writes the golden
// file once, only when every entry is present.
type EntryPayload = { entry: Entry; executedCases: string[] };

function validPayload(payload: unknown): EntryPayload | null {
    const p = payload as EntryPayload | null;
    if (!p || typeof p !== "object" || !p.entry ||
        typeof p.entry.id !== "string" ||
        typeof p.entry.kind !== "string" ||
        typeof p.entry.mode !== "string" ||
        !["ok", "error", "timeout"].includes(p.entry.status) ||
        !Array.isArray(p.executedCases)) return null;
    return p;
}

const repoRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

export type UnifiedOptions = {
    jobs: number;
    only?: string;
    update?: boolean;
    allowResultChange?: boolean;
    // Per-entry gate checkpoint: green entries recorded
    // as they finish; under --resume, recorded entries
    // are skipped (declared in the detail line).
    checkpoint?: { store: CheckpointStore; section: string };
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
    // Per-entry execution state for the checkpoint: an
    // entry is recorded only after every case mapped to
    // it finished green. Cases are tracked per golden id;
    // failures keep the case name so the entry verdict is
    // exact, not inferred from the global list.
    const entryCases = new Map<string, string[]>();
    const entryFailures = new Map<string, string[]>();
    const entryExecDone = new Map<string, Promise<void>[]>();
    const noteCase = (id: string, name: string) => {
        entryCases.set(id, [...(entryCases.get(id) ?? []), name]);
    };
    const noteFailure = (id: string, failure: string) => {
        entryFailures.set(id, [...(entryFailures.get(id) ?? []), failure]);
        execFailures.push(failure);
    };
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
            noteCase(task.id, testCase.name);
            if (!outcome.ok || outcome.asm === undefined) {
                noteFailure(task.id, `${testCase.name}: compilation failed in unified pass`);
                continue;
            }
            if (testCase.allocReport) {
                const report = outcome.allocReport ?? "";
                const missing = testCase.allocReport.filter((s) => !report.includes(s));
                if (missing.length > 0) {
                    noteFailure(task.id,
                        `${testCase.name}: alloc report missing expected lines: ` +
                            missing.map((s) => JSON.stringify(s)).join(", "));
                }
                continue;
            }
            const asm = outcome.asm;
            const before = execQueue.length;
            enqueueExec(async () => {
                const result = await runCaseAsm(testCase, asm, tools);
                if (!result.ok) {
                    noteFailure(task.id, `${testCase.name}: ${result.detail.split("\n")[0]}`);
                }
            });
            entryExecDone.set(task.id,
                [...(entryExecDone.get(task.id) ?? []), execQueue[before]]);
        }
    };

    // Resumed entries from the checkpoint (same tree and
    // options key, enforced by the gate). Payloads that
    // do not validate are ignored and re-run, declared.
    const resumedEntries = new Map<string, Entry>();
    let resumedCases = 0;
    if (options.checkpoint) {
        for (const rec of options.checkpoint.store.entriesFor(options.checkpoint.section)) {
            const payload = validPayload(rec.payload);
            if (!payload || payload.entry.id !== rec.id) {
                console.log(`  checkpoint entry ${rec.id}: payload invalid, re-running`);
                continue;
            }
            resumedEntries.set(rec.id, payload.entry);
            resumedCases += payload.executedCases.length;
        }
        if (resumedEntries.size > 0) {
            console.log(`unified resume: ${resumedEntries.size} entr(ies) skipped-resume ` +
                `(green in an earlier run, not recompiled or re-executed), ` +
                `${resumedCases} execution case(s) already verified`);
        }
    }
    executed += resumedCases;

    // Golden loaded once up front: the per-entry green
    // verdict (check: identical to golden; update: no
    // blocker) is decided as each entry finishes, while
    // the final diff/blocker lists are still computed on
    // the merged set below, exactly as a whole run does.
    const goldenEarly = await loadCorpus();
    const goldenById = new Map(goldenEarly.entries.map((e) => [e.id, e]));
    const recordTrackers: Promise<void>[] = [];
    const onEntry = (entry: Entry, seconds: number) => {
        if (!options.checkpoint) return;
        const { store, section } = options.checkpoint;
        // Fire-and-forget: awaiting VICE here would idle a
        // compile-pool slot; the tracker records the entry
        // the moment its execution cases finish.
        recordTrackers.push((async () => {
            await Promise.all(entryExecDone.get(entry.id) ?? []);
            if ((entryFailures.get(entry.id) ?? []).length > 0) return;
            const old = goldenById.get(entry.id);
            if (!update) {
                if (!old || JSON.stringify(old) !== JSON.stringify(entry)) return;
            } else if (!allowResultChange) {
                if (!old && entry.status !== "ok") return;
                if (old && old.status !== entry.status) return;
                if (old && entry.kind === "sim" &&
                    (old.stdoutSha256 !== entry.stdoutSha256 ||
                        old.stderr !== entry.stderr ||
                        old.exitCode !== entry.exitCode)) return;
            }
            const payload: EntryPayload = {
                entry, executedCases: entryCases.get(entry.id) ?? [],
            };
            await store.recordEntry(section, entry.id, seconds, payload);
        })());
    };

    const { entries, slowestCompile, slowestByMode } = await buildCorpus(jobs, only, {
        onCompile: hook,
        allocReportExamples,
        resumedEntries,
        onEntry,
    });
    await Promise.all(execQueue);
    await Promise.all(recordTrackers);
    if (options.checkpoint) await options.checkpoint.store.flush();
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
        detail: `${entries.length} golden entries` +
            (resumedEntries.size > 0
                ? ` (${resumedEntries.size} skipped-resume, ${entries.length - resumedEntries.size} fresh)`
                : "") +
            `, ${executed} VICE/alloc cases executed ` +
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
