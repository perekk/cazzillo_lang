// Golden corpus: characterization snapshot of the compiler's
// observable output, used to prove that a refactoring changed
// nothing.
//
// Examples are split by class under examples/ and the folder
// is the declaration: core examples compile on every
// executable target (C64 zp and classic, VIC-20 16k, x86-64
// linux and freebsd, Amiga bare-metal and AmigaDOS),
// platform examples only on their own target, Sharp examples
// not here at all (check_sharp covers them with the LCD).
// No full examples-by-modes matrix: a C64 scroll is not
// compiled for AmigaDOS. Compilations go through
// compileCazzillo() in the shared compile pool
// (tests/compile_pool.ts)
// (freebsd, amiga and amiga-dos are compile-only here; running
// them is the native/emulator test). The x86 modes joined in
// stage 4 of docs/x86-plan.md, the approved semantic change that
// deleted the dead FreeBSD push/pop branches; vic20 and amiga
// joined at the integration of the 2026-12-24 overnight
// branches; amiga-dos joined with the Amiga Studio+DOS closure,
// pinning the sectioned HUNK asm of every example the way the
// bare-metal amiga mode pins the raw image. For each
// compilation the corpus records the outcome (ok, error or
// timeout), the asm length and its full SHA-256, and the
// normalized diagnostics. Errors are data: a
// broken example must keep failing in exactly the same way.
// Flag variants (noInline, a restricted zp pool, alloc report,
// zp fallback report) run on a representative subset, small
// inline probes pin exact error diagnostics, and a curated list
// of examples also runs in the standalone simulator, recording
// exit code and normalized output.
//
// Usage (from the repository root):
//   deno run --allow-all tests/golden_corpus.ts [--jobs=N]
//       Check the current compiler against tests/golden_corpus.json.
//       Exit 0 when identical, 1 with a per-entry diff summary
//       when anything changed, 2 on setup errors.
//   deno run --allow-all tests/golden_corpus.ts --update
//       Regenerate tests/golden_corpus.json. Only after an
//       approved semantic change, never to make a refactoring
//       pass: a refactoring that changes the corpus is wrong
//       until proven otherwise.
//   deno run --allow-all tests/golden_corpus.ts --only=TEXT [--update]
//       Incremental form: build only the entries whose id
//       contains TEXT (a new example, say), check them against
//       the corpus, or with --update merge just those entries
//       into it. The full run is 1600+ entries and slow; this
//       is for adding entries, not for proving the rest of the
//       corpus unchanged.
//
// The compiler is deterministic (no randomness, no clock reads),
// so identical input must produce identical hashes across runs
// and processes. Timeouts are recorded as their own outcome; the
// budgets are generous so a timeout means a hung compile, not a
// slow host.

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
// a diagnostic. Excluded on purpose: 33_n_queens.cazz and
// entities_in_progress.cazz, which do not finish within a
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
const CLASS_MODES: Record<string, string[]> = {
    core: ["c64-zp", "c64-classic", "vic20-16k", "linux", "freebsd", "amiga", "amiga-dos"],
    c64: ["c64-zp", "c64-classic"],
    vic20: ["vic20-16k"],
    vcs: ["vcs"],
    amiga: ["amiga", "amiga-dos"],
    sharp: [],
    x86: ["linux", "freebsd"],
};

export type CompileHook = (task: CompileTask, outcome: import("./compile_pool.ts").CompileOutcome) => Promise<void>;

export async function buildCorpus(
    jobs: number,
    only?: string,
    onCompile?: CompileHook,
): Promise<{ entries: Entry[]; slowestCompile: string; slowestByMode: Record<string, number> }> {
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
        { mode: "c64-classic", options: { target: "c64", zpRegisters: false } },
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
            (m) => CLASS_MODES[cls].includes(m.mode))) {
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
            const started = performance.now();
            const entry = await runCompileTask(pool, task, onCompile);
            const elapsed = performance.now() - started;
            if (elapsed > slowestMs) {
                slowestMs = elapsed;
                slowestCompile = `${task.id} ${(elapsed / 1000).toFixed(2)}s`;
            }
            slowestByMode[task.mode] = Math.max(slowestByMode[task.mode] ?? 0, elapsed / 1000);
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
        const simEntries = await mapPool(selectedSim, jobs, (job) => runSim(job.id, job.path, tempDir));
        return { entries: [...compileEntries, ...simEntries], slowestCompile, slowestByMode };
    } finally {
        await Deno.remove(tempDir, { recursive: true }).catch(() => {});
    }
}

type Corpus = {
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

function printSummary(entries: Entry[], elapsedSeconds: number, slowestCompile: string) {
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

function parseArgs(): { update: boolean; jobs: number; only?: string } {
    let update = false;
    let only: string | undefined;
    let jobsText = Deno.env.get("CAZZ_TEST_JOBS") || undefined;
    for (const arg of Deno.args) {
        if (arg === "--update") update = true;
        else if (arg.startsWith("--jobs=")) jobsText = arg.slice("--jobs=".length);
        else if (arg.startsWith("--only=")) only = arg.slice("--only=".length);
        else {
            console.error(`unknown argument "${arg}": expected --update, --only=TEXT or --jobs=N`);
            Deno.exit(2);
        }
    }
    if (jobsText === undefined) {
        return { update, only, jobs: Math.min(8, navigator.hardwareConcurrency || 4) };
    }
    const jobs = Number(jobsText);
    if (!Number.isInteger(jobs) || jobs < 1) {
        console.error(`invalid job count "${jobsText}": expected a positive integer`);
        Deno.exit(2);
    }
    return { update, only, jobs };
}

// Full-build order, for inserting merged entries where a
// full regeneration would put them: examples by filename
// then mode, then variants, probes and simulator entries.
const MODE_ORDER = [
    "c64-zp", "c64-classic", "vcs", "vic20-16k",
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

export async function checkCorpus(entries: Entry[], only?: string): Promise<string[]> {
    const golden = JSON.parse(await Deno.readTextFile(goldenPath)) as Corpus;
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

async function main() {
    const { update, jobs, only } = parseArgs();
    const started = performance.now();
    const { entries, slowestCompile } = await buildCorpus(jobs, only);
    const elapsedSeconds = (performance.now() - started) / 1000;
    printSummary(entries, elapsedSeconds, slowestCompile);
    if (only !== undefined && entries.length === 0) {
        console.error(`no golden entry id contains "${only}"`);
        Deno.exit(2);
    }

    let goldenText: string;
    try {
        goldenText = await Deno.readTextFile(goldenPath);
    } catch {
        console.error(`golden file not found: ${goldenPath} (generate it with --update)`);
        Deno.exit(2);
    }
    const golden = JSON.parse(goldenText) as Corpus;

    if (update) {
        // Incremental merge: replace the built entries in
        // place, insert the new ones in full-build order,
        // leave every other entry untouched.
        const merged = only === undefined ? entries : (() => {
            const result = [...golden.entries];
            let added = 0;
            let replaced = 0;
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
            console.log(`incremental merge: ${added} new, ${replaced} replaced, ` +
                `${result.length} total entries`);
            return result;
        })();
        const corpus: Corpus = {
            version: 1,
            compileTimeoutSeconds: COMPILE_TIMEOUT_SECONDS,
            simTimeoutSeconds: SIM_TIMEOUT_SECONDS,
            summary: summarize(merged),
            entries: merged,
        };
        await Deno.writeTextFile(goldenPath, JSON.stringify(corpus, null, 2) + "\n");
        console.log(`wrote ${goldenPath}`);
        return;
    }

    const corpus: Corpus = {
        version: 1,
        compileTimeoutSeconds: COMPILE_TIMEOUT_SECONDS,
        simTimeoutSeconds: SIM_TIMEOUT_SECONDS,
        summary: summarize(entries),
        entries,
    };
    const serialized = JSON.stringify(corpus, null, 2) + "\n";
    if (JSON.stringify(golden, null, 2) + "\n" === serialized) {
        console.log("golden corpus: identical");
        return;
    }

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
    if (differences.length === 0) {
        console.log("golden corpus: identical");
        return;
    }
    console.error(`golden corpus: ${differences.length} difference(s)`);
    for (const line of differences.slice(0, 50)) console.error(`  ${line}`);
    if (differences.length > 50) console.error(`  ... and ${differences.length - 50} more`);
    console.error(
        "If this is an approved semantic change, regenerate with --update; " +
            "if it is a refactoring, the refactoring is wrong until proven otherwise.",
    );
    Deno.exit(1);
}

if (import.meta.main) await main();
