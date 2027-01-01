// Golden corpus primitives: build the entries (compile
// each example/mode once, run the simulator entries),
// compare them with tests/golden_corpus.json, decide what
// an update may register, and write the file. The CLI is
// tests/golden_corpus.ts; the compile+execute+register
// loop that drives these primitives is
// tests/unified_corpus.ts. Split so neither imports the
// other in a cycle.

import { CompilePool, readLibFiles, type CompileRequest, type Diagnostic } from "./compile_pool.ts";

const repoRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const goldenPath = `${repoRoot}/tests/golden_corpus.json`;

const COMPILE_TIMEOUT_SECONDS = 60;
const SIM_TIMEOUT_SECONDS = 20;

type Status = "ok" | "error" | "timeout";

export type Entry = {
    id: string;
    kind: "example" | "variant" | "probe" | "sim";
    mode: string;
    status: Status;
    asmLength?: number;
    asmSha256?: string;
    reportLength?: number;
    reportSha256?: string;
    exitCode?: number;
    stdout?: string;
    stdoutSha256?: string;
    stderr?: string;
    diagnostics?: Diagnostic[];
    error?: string;
};

export type CompileTask = {
    id: string;
    kind: Entry["kind"];
    mode: string;
    request: CompileRequest;
    report: "alloc" | "fallback" | null;
};

// Flag variants run on this subset: loop, calls/inlining, array
// access, struct, print, foreach, Long, macro, bitwise, numeric
// semantics, hot-variable allocation and a sieve benchmark shape.
const VARIANT_EXAMPLES = [
    "c64/72_C64_zp_loop.cazz",
    "c64/80_C64_zp_call.cazz",
    "c64/85_C64_zp_foreach.cazz",
    "core/103_C64_macro_clamp.cazz",
    "core/128_C64_numeric_semantics.cazz",
    "c64/158_C64_zp_call_params.cazz",
    "c64/160_C64_zp_inline.cazz",
    "c64/163_C64_bitwise.cazz",
    "c64/164_C64_zp_array_access.cazz",
    "c64/170_C64_cbench_sieve.cazz",
    "c64/176_C64_long.cazz",
    "c64/177_C64_struct_dense.cazz",
];

// Simulator runs: the generic (non-C64/VCS/FreeBSD) examples that
// terminate deterministically, including the ones that fail with
// a diagnostic. Excluded on purpose: 33_n_queens.cazz,
// which does not finish within a
// generous timeout in the simulator; a golden entry that times
// out intermittently would be worse than no entry.
const SIM_EXAMPLES = [
    "core/01_sum.cazz",
    "core/02_vars.cazz",
    "core/03_compare.cazz",
    "core/04_if.cazz",
    "core/05_string.cazz",
    "core/06_while.cazz",
    "core/07_context.cazz",
    "core/10_heap.cazz",
    "core/12_muldiv.cazz",
    "core/14_string_join.cazz",
    "core/17_loop.cazz",
    "core/18_func.cazz",
    "core/19_func2.cazz",
    "core/20_func3.cazz",
    "core/21_func4.cazz",
    "core/25_struct.cazz",
    "core/26_struct_accessor.cazz",
    "core/27_struct_in_struct.cazz",
    "core/28_array.cazz",
    "core/29_array_literal.cazz",
    "core/31_stack.cazz",
    "core/32_triangle.cazz",
    "core/34_unused_code.cazz",
    "core/36_macro_with_params.cazz",
    "core/37_better_loop_maybe.cazz",
    "core/38_logical_operators.cazz",
    "core/39_at_for_string.cazz",
    "core/40_addr.cazz",
    "c64/46_hex.cazz",
    "core/47_big_array.cazz",
    "core/50_macro_mul_as_sum.cazz",
    "core/51_static_context.cazz",
    "core/54_macro_and_fun_polymorph.cazz",
    "core/60_postfix_function.cazz",
    "core/98_the_problem.cazz",
    "core/99_test_group_by_arity.cazz",
    "x86/editor.cazz",
    "core/native_replacement.cazz",
];

// Inline probes with exact expected diagnostics. The sources are
// part of the corpus definition: changing one is a corpus change.
const COMPILE_PROBES: { name: string; source: string; target: "c64" | "vcs" }[] = [
    {
        name: "unknown-word",
        source: 'include "lib/std.cazz"\nprint parola_inesistente_xyz\n',
        target: "c64",
    },
    {
        name: "type-error",
        source: 'include "lib/std.cazz"\nprint "a" + 1\n',
        target: "c64",
    },
    {
        name: "byte-literal-out-of-range",
        source: 'include "lib/std.cazz"\n\'b Byte\nb: 300\nprint b\n',
        target: "c64",
    },
    {
        name: "vcs-subset-print",
        source: 'include "lib/core.cazz"\nprint 42\n',
        target: "vcs",
    },
    {
        // Division by zero is defined semantics and must fold at
        // compile time, not error: 1/0 is 65535, 7%0 is 7.
        name: "division-by-zero-folds",
        source: 'include "lib/std.cazz"\nprint 1 / 0\nprint 7 % 0\n',
        target: "c64",
    },
];

const SIM_PROBES: { name: string; source: string }[] = [
    {
        // A naked function without a sim body cannot be called
        // in the simulator; the exact error is pinned here.
        name: "naked-without-sim",
        source: [
            'include "lib/c64.cazz"',
            "",
            "'double_it :[ naked 'n Number asm Number [",
            '    "JSR POP16"',
            '    "ASL STACKACCESS"',
            '    "ROL STACKACCESS+1"',
            '    "JSR PUSH16"',
            '    "RTS"',
            "]]",
            "print double_it 21",
            "",
        ].join("\n"),
    },
    {
        name: "division-by-zero",
        source: 'include "lib/std.cazz"\nprint 1 / 0\nprint 7 % 0\n',
    },
];

async function sha256(text: string): Promise<string> {
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// Diagnostics and error text must not depend on where the
// repository happens to live on disk.
function normalizeText(text: string, extraPaths: string[] = []): string {
    let normalized = text.replace(/\x1b\[[0-9;]*m/g, "");
    for (const path of extraPaths) {
        normalized = normalized.split(`file://${path}`).join("<tmp>");
        normalized = normalized.split(path).join("<tmp>");
    }
    normalized = normalized.split(`file://${repoRoot}`).join("<repo>");
    normalized = normalized.split(repoRoot).join("<repo>");
    return normalized;
}

function normalizeDiagnostics(diagnostics: Diagnostic[] | undefined): Diagnostic[] | undefined {
    if (diagnostics === undefined || diagnostics.length === 0) return undefined;
    return diagnostics.map((d) => ({
        filename: normalizeText(d.filename),
        row: d.row,
        col: d.col,
        message: normalizeText(d.message),
        warning: d.warning,
    }));
}

async function runCompileTask(
    pool: CompilePool,
    task: CompileTask,
    onCompile?: CompileHook,
): Promise<Entry> {
    const outcome = await pool.compile(task.request);
    if (onCompile) await onCompile(task, outcome);
    const entry: Entry = {
        id: task.id,
        kind: task.kind,
        mode: task.mode,
        status: outcome.timedOut ? "timeout" : outcome.ok ? "ok" : "error",
    };
    if (outcome.asm !== undefined) {
        entry.asmLength = outcome.asm.length;
        entry.asmSha256 = await sha256(outcome.asm);
    }
    const report = task.report === "alloc"
        ? outcome.allocReport
        : task.report === "fallback"
        ? outcome.zpFallbackReport
        : undefined;
    if (report !== undefined) {
        entry.reportLength = report.length;
        entry.reportSha256 = await sha256(report);
    }
    entry.diagnostics = normalizeDiagnostics(outcome.diagnostics);
    if (outcome.error !== undefined) entry.error = normalizeText(outcome.error);
    return entry;
}

// Run one simulator program through the CLI, with a hard timeout.
// The simulator is not reachable through compileCazzillo(), so
// this is a subprocess per program, like the old test runner.
async function runSim(
    id: string,
    sourcePath: string,
    tempDir: string,
): Promise<Entry> {
    const child = new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-all", `${repoRoot}/cazz.ts`, "sim", sourcePath, "--quiet"],
        cwd: repoRoot,
        stdin: "null",
        stdout: "piped",
        stderr: "piped",
    }).spawn();

    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        try {
            child.kill("SIGKILL");
        } catch {
            // already gone
        }
    }, SIM_TIMEOUT_SECONDS * 1000);

    const [status, stdout, stderr] = await Promise.all([
        child.status,
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).arrayBuffer(),
    ]);
    clearTimeout(timer);

    const stdoutText = normalizeText(new TextDecoder().decode(stdout), [tempDir]);
    const stderrText = normalizeText(new TextDecoder().decode(stderr), [tempDir]);
    const entry: Entry = {
        id,
        kind: "sim",
        mode: "sim",
        status: timedOut ? "timeout" : status.code === 0 ? "ok" : "error",
    };
    if (!timedOut) entry.exitCode = status.code;
    entry.stdout = stdoutText;
    entry.stdoutSha256 = await sha256(stdoutText);
    if (stderrText.length > 0) entry.stderr = stderrText;
    return entry;
}

// Bounded-concurrency map that preserves input order.
async function mapPool<T, R>(items: T[], jobs: number, fn: (item: T) => Promise<R>): Promise<R[]> {
    const results: R[] = new Array(items.length);
    let next = 0;
    const worker = async () => {
        while (next < items.length) {
            const index = next++;
            results[index] = await fn(items[index]);
        }
    };
    await Promise.all(Array.from({ length: Math.min(jobs, items.length) }, () => worker()));
    return results;
}

const EXAMPLE_CLASSES = ["core", "c64", "vic20", "vcs", "amiga", "sharp", "x86"];
// GUI demos write include "lib/{target}.cazz" once,
// like every portable x86 program, so 219 and 223
// are golden-compiled for freebsd too. The retro
// demos 220-222 stay linux-only in the corpus for
// one declared reason: a cold retro-prefix compile
// exceeds the 60s per-entry budget (measured
// 2027-01-01, load ~0), so a freebsd entry would
// register timeout, not truth. Their freebsd form
// is proven by the CLI compiles in check_x86 and
// run natively from bench/os-lib/AZUCENA.md; when
// retro compile time fits the budget, delete this
// set and register the three entries.
const LINUX_ONLY_EXAMPLES = new Set([
    "x86/220_retro_balls.cazz",
    "x86/221_retro_sprites.cazz",
    "x86/222_retro_patterns.cazz",
]);
const CLASS_MODES: Record<string, string[]> = {
    core: ["c64-zp", "vic20-16k", "linux", "freebsd", "amiga", "amiga-dos"],
    c64: ["c64-zp"],
    vic20: ["vic20-16k"],
    vcs: ["vcs"],
    amiga: ["amiga", "amiga-dos"],
    sharp: [],
    x86: ["linux", "freebsd"],
};

export type CompileHook = (task: CompileTask, outcome: import("./compile_pool.ts").CompileOutcome) => Promise<void>;

export type BuildCorpusOptions = {
    onCompile?: CompileHook;
    // Example names (e.g. "c64/77_C64_alloc_report.cazz")
    // whose c64-zp compilation must also carry the alloc
    // report, so an alloc-report case can be checked from
    // the same compilation instead of recompiling. The
    // report is not recorded in the example entry (only
    // variant alloc-report entries record it) and asking
    // for it does not change the generated asm.
    allocReportExamples?: Set<string>;
    // Entries verified green in an earlier gate run with
    // the same tree+options (per-entry checkpoint resume):
    // their tasks are not recompiled, the recorded Entry
    // takes their place in build order.
    resumedEntries?: Map<string, Entry>;
    // Called for every freshly built entry (compile or
    // sim) with its wall seconds, so the caller can
    // checkpoint it once its own checks pass. Resumed
    // entries are not reported.
    onEntry?: (entry: Entry, seconds: number) => void;
};

export async function buildCorpus(
    jobs: number,
    only?: string,
    buildOptions: BuildCorpusOptions = {},
): Promise<{ entries: Entry[]; slowestCompile: string; slowestByMode: Record<string, number> }> {
    const onCompile = buildOptions.onCompile;
    const exampleNames: string[] = [];
    for (const cls of EXAMPLE_CLASSES) {
        for await (const entry of Deno.readDir(`${repoRoot}/examples/${cls}`)) {
            if (entry.isFile && entry.name.endsWith(".cazz")) {
                exampleNames.push(`${cls}/${entry.name}`);
            }
        }
    }
    exampleNames.sort();

    const sources = new Map<string, string>();
    for (const name of exampleNames) {
        sources.set(name, await Deno.readTextFile(`${repoRoot}/examples/${name}`));
    }

    const tasks: CompileTask[] = [];
    const modes: { mode: string; options: Partial<CompileRequest> }[] = [
        { mode: "c64-zp", options: { target: "c64", zpRegisters: true } },
        { mode: "vcs", options: { target: "vcs" } },
        { mode: "vic20-16k", options: { target: "vic20", vic20Ram: "16k" } },
        { mode: "linux", options: { target: "linux" } },
        { mode: "freebsd", options: { target: "freebsd" } },
        { mode: "amiga", options: { target: "amiga" } },
        { mode: "amiga-dos", options: { target: "amiga", amigaDos: true } },
    ];
    for (const name of exampleNames) {
        const cls = name.split("/")[0];
        for (const { mode, options } of modes.filter(
            (m) => CLASS_MODES[cls].includes(m.mode)
                && !(m.mode === "freebsd"
                    && LINUX_ONLY_EXAMPLES.has(name)))) {
            tasks.push({
                id: `example:${name}:${mode}`,
                kind: "example",
                mode,
                report: null,
                request: {
                    entry: "/main.cazz",
                    source: sources.get(name)!,
                    timeoutSeconds: COMPILE_TIMEOUT_SECONDS,
                    ...options,
                    ...(mode === "c64-zp" && buildOptions.allocReportExamples?.has(name)
                        ? { allocReport: true }
                        : {}),
                },
            });
        }
    }

    const variants: { mode: string; options: Partial<CompileRequest>; report: CompileTask["report"] }[] = [
        { mode: "c64-zp-no-inline", options: { noInline: true }, report: null },
        {
            mode: "c64-zp-restricted-pool",
            options: { zpPool: ["$94-$9F"], zpPoolParam: ["$AB-$B1"] },
            report: null,
        },
        { mode: "c64-zp-alloc-report", options: { allocReport: true }, report: "alloc" },
        { mode: "c64-zp-fallback-report", options: { zpFallbackReport: true }, report: "fallback" },
    ];
    for (const name of VARIANT_EXAMPLES) {
        const source = sources.get(name);
        if (source === undefined) {
            throw new Error(`variant example ${name} not found under examples/`);
        }
        for (const variant of variants) {
            tasks.push({
                id: `variant:${name}:${variant.mode}`,
                kind: "variant",
                mode: variant.mode,
                report: variant.report,
                request: {
                    entry: "/main.cazz",
                    source,
                    target: "c64",
                    zpRegisters: true,
                    timeoutSeconds: COMPILE_TIMEOUT_SECONDS,
                    ...variant.options,
                },
            });
        }
    }

    for (const probe of COMPILE_PROBES) {
        tasks.push({
            id: `probe:${probe.name}`,
            kind: "probe",
            mode: probe.target === "vcs" ? "vcs" : "c64-zp",
            report: null,
            request: {
                entry: "/main.cazz",
                source: probe.source,
                target: probe.target,
                zpRegisters: probe.target === "c64" ? true : undefined,
                timeoutSeconds: COMPILE_TIMEOUT_SECONDS,
            },
        });
    }

    const selected = only === undefined
        ? tasks
        : tasks.filter((task) => task.id.includes(only));
    const pool = new CompilePool(jobs, await readLibFiles(repoRoot));
    let slowestCompile = "";
    let slowestMs = 0;
    const slowestByMode: Record<string, number> = {};
    let compileEntries: Entry[];
    try {
        compileEntries = await mapPool(selected, jobs, async (task) => {
            const resumed = buildOptions.resumedEntries?.get(task.id);
            if (resumed) return resumed;
            const started = performance.now();
            const entry = await runCompileTask(pool, task, onCompile);
            const elapsed = performance.now() - started;
            if (elapsed > slowestMs) {
                slowestMs = elapsed;
                slowestCompile = `${task.id} ${(elapsed / 1000).toFixed(2)}s`;
            }
            slowestByMode[task.mode] = Math.max(slowestByMode[task.mode] ?? 0, elapsed / 1000);
            buildOptions.onEntry?.(entry, elapsed / 1000);
            return entry;
        });
    } finally {
        pool.close();
    }

    // Simulator entries, also bounded by the job count.
    const tempDir = await Deno.makeTempDir({ prefix: "cazz-golden-sim-" });
    try {
        const simJobs: { id: string; path: string }[] = SIM_EXAMPLES.map((name) => ({
            id: `sim:${name}`,
            path: `${repoRoot}/examples/${name}`,
        }));
        for (const probe of SIM_PROBES) {
            const path = `${tempDir}/${probe.name}.cazz`;
            await Deno.writeTextFile(path, probe.source);
            simJobs.push({ id: `sim-probe:${probe.name}`, path });
        }
        const selectedSim = only === undefined
            ? simJobs
            : simJobs.filter((job) => job.id.includes(only));
        const simEntries = await mapPool(selectedSim, jobs, async (job) => {
            const resumed = buildOptions.resumedEntries?.get(job.id);
            if (resumed) return resumed;
            const started = performance.now();
            const entry = await runSim(job.id, job.path, tempDir);
            buildOptions.onEntry?.(entry, (performance.now() - started) / 1000);
            return entry;
        });
        return { entries: [...compileEntries, ...simEntries], slowestCompile, slowestByMode };
    } finally {
        await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    }
}

export type Corpus = {
    version: number;
    compileTimeoutSeconds: number;
    simTimeoutSeconds: number;
    summary: Record<string, number>;
    entries: Entry[];
};

function summarize(entries: Entry[]): Record<string, number> {
    const summary: Record<string, number> = { total: entries.length };
    for (const entry of entries) {
        const key = `${entry.kind}:${entry.mode}:${entry.status}`;
        summary[key] = (summary[key] ?? 0) + 1;
    }
    // Stable key order for a diffable file.
    const sorted: Record<string, number> = {};
    for (const key of Object.keys(summary).sort()) sorted[key] = summary[key];
    return sorted;
}

export function printSummary(entries: Entry[], elapsedSeconds: number, slowestCompile: string) {
    const byKind = new Map<string, { ok: number; error: number; timeout: number }>();
    for (const entry of entries) {
        const counts = byKind.get(entry.kind) ?? { ok: 0, error: 0, timeout: 0 };
        counts[entry.status]++;
        byKind.set(entry.kind, counts);
    }
    for (const [kind, counts] of byKind) {
        console.log(
            `${kind}: ${counts.ok + counts.error + counts.timeout} entries ` +
                `(${counts.ok} ok, ${counts.error} error, ${counts.timeout} timeout)`,
        );
    }
    console.log(`total: ${entries.length} entries in ${elapsedSeconds.toFixed(1)}s`);
    if (slowestCompile) console.log(`slowest compile: ${slowestCompile}`);
}

// Human-readable difference between two entries with the same id.
function describeDifference(before: Entry, after: Entry): string {
    const parts: string[] = [];
    if (before.status !== after.status) parts.push(`status ${before.status} -> ${after.status}`);
    if (before.asmSha256 !== after.asmSha256) {
        parts.push(
            `asm ${before.asmLength ?? "-"}B/${(before.asmSha256 ?? "-").slice(0, 12)} -> ` +
                `${after.asmLength ?? "-"}B/${(after.asmSha256 ?? "-").slice(0, 12)}`,
        );
    }
    if (before.reportSha256 !== after.reportSha256) parts.push("report changed");
    if (before.stdoutSha256 !== after.stdoutSha256) parts.push("sim stdout changed");
    if (before.exitCode !== after.exitCode) {
        parts.push(`exit code ${before.exitCode ?? "-"} -> ${after.exitCode ?? "-"}`);
    }
    if (JSON.stringify(before.diagnostics) !== JSON.stringify(after.diagnostics)) {
        parts.push("diagnostics changed");
    }
    if (before.error !== after.error) parts.push("internal error changed");
    if (before.stderr !== after.stderr) parts.push("sim stderr changed");
    return parts.length > 0 ? parts.join(", ") : "entry changed";
}

// Full-build order, for inserting merged entries where a
// full regeneration would put them: examples by filename
// then mode, then variants, probes and simulator entries.
const MODE_ORDER = [
    "c64-zp", "vcs", "vic20-16k",
    "linux", "freebsd", "amiga", "amiga-dos",
];
function entryOrder(entry: Entry): [number, string, number] {
    const kindRank = { example: 0, variant: 1, probe: 2, sim: 3 }[entry.kind];
    const name = entry.id.split(":")[1] ?? entry.id;
    const modeRank = MODE_ORDER.indexOf(entry.mode);
    return [kindRank, name, modeRank < 0 ? MODE_ORDER.length : modeRank];
}
function compareEntries(a: Entry, b: Entry): number {
    const [ka, na, ma] = entryOrder(a);
    const [kb, nb, mb] = entryOrder(b);
    if (ka !== kb) return ka - kb;
    if (na !== nb) return na < nb ? -1 : 1;
    return ma - mb;
}

export async function loadCorpus(): Promise<Corpus> {
    return JSON.parse(await Deno.readTextFile(goldenPath)) as Corpus;
}

export async function checkCorpus(entries: Entry[], only?: string): Promise<string[]> {
    const golden = await loadCorpus();
    const before = new Map(golden.entries.map((e) => [e.id, e]));
    const after = new Map(entries.map((e) => [e.id, e]));
    const differences: string[] = [];
    for (const [id, entry] of after) {
        const old = before.get(id);
        if (old === undefined) differences.push(`${id}: new entry (${entry.status})`);
        else if (JSON.stringify(old) !== JSON.stringify(entry)) {
            differences.push(`${id}: ${describeDifference(old, entry)}`);
        }
    }
    if (only === undefined) {
        for (const id of before.keys()) {
            if (!after.has(id)) differences.push(`${id}: entry removed`);
        }
    }
    return differences;
}

// What must never be registered silently by --update.
// Asm/report/diagnostic changes are the point of an update
// and are only reported; these are not:
// - a status transition (an example that compiled stops
//   compiling, or the reverse): the classic shape of a
//   regression being blessed as the new golden;
// - a changed simulator result (stdout, stderr, exit
//   code): the recorded output is the expected result,
//   the same role expectScreen plays for VICE cases;
// - a removed entry on a full run, or a brand-new entry
//   that already errors/times out.
// An approved semantic change that really does one of
// these is declared with --allow-result-change, which
// turns blockers into loudly reported changes. Execution
// failures are never overridable here: fix the code, or
// fix the expectation in tests/cases.json first.
export function updateBlockers(
    golden: Corpus,
    entries: Entry[],
    only?: string,
    allowResultChange = false,
): string[] {
    const before = new Map(golden.entries.map((e) => [e.id, e]));
    const after = new Map(entries.map((e) => [e.id, e]));
    const blockers: string[] = [];
    for (const [id, entry] of after) {
        const old = before.get(id);
        if (old === undefined) {
            if (entry.status !== "ok") {
                blockers.push(`${id}: new entry already ${entry.status}`);
            }
            continue;
        }
        if (old.status !== entry.status) {
            blockers.push(`${id}: status transition ${old.status} -> ${entry.status}`);
        }
        if (entry.kind === "sim" &&
            (old.stdoutSha256 !== entry.stdoutSha256 ||
                old.stderr !== entry.stderr ||
                old.exitCode !== entry.exitCode)) {
            blockers.push(`${id}: simulator result changed ` +
                `(exit ${old.exitCode ?? "-"} -> ${entry.exitCode ?? "-"}, ` +
                `stdout ${old.stdoutSha256 === entry.stdoutSha256 ? "same" : "changed"})`);
        }
    }
    if (only === undefined) {
        for (const id of before.keys()) {
            if (!after.has(id)) blockers.push(`${id}: entry removed`);
        }
    }
    return allowResultChange ? [] : blockers;
}

// The changes updateBlockers would block, for reporting
// when --allow-result-change declares them approved.
export function approvedResultChanges(
    golden: Corpus,
    entries: Entry[],
    only?: string,
): string[] {
    return updateBlockers(golden, entries, only, false);
}

// Register built entries as the new golden. Incremental
// merge under --only: replace the built entries in place,
// insert the new ones in full-build order, leave every
// other entry untouched.
export async function writeCorpus(
    golden: Corpus,
    entries: Entry[],
    only?: string,
): Promise<{ added: number; replaced: number; total: number }> {
    let added = 0;
    let replaced = 0;
    const merged = only === undefined ? entries : (() => {
        const result = [...golden.entries];
        for (const entry of entries) {
            const at = result.findIndex((e) => e.id === entry.id);
            if (at >= 0) {
                result[at] = entry;
                replaced++;
            } else {
                const insertAt = result.findIndex(
                    (e) => compareEntries(e, entry) > 0,
                );
                result.splice(insertAt < 0 ? result.length : insertAt, 0, entry);
                added++;
            }
        }
        return result;
    })();
    if (only === undefined) replaced = entries.length;
    const corpus: Corpus = {
        version: 1,
        compileTimeoutSeconds: COMPILE_TIMEOUT_SECONDS,
        simTimeoutSeconds: SIM_TIMEOUT_SECONDS,
        summary: summarize(merged),
        entries: merged,
    };
    await Deno.writeTextFile(goldenPath, JSON.stringify(corpus, null, 2) + "\n");
    return { added, replaced, total: merged.length };
}

