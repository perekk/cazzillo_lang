// Golden corpus: characterization snapshot of the compiler's
// observable output, used to prove that a refactoring changed
// nothing.
//
// Examples are split by class under examples/ and the folder
// is the declaration: core examples compile on every
// executable target (C64 zp, VIC-20 16k, x86-64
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
//       Regenerate tests/golden_corpus.json in ONE loop:
//       each entry is compiled once, the behavioural checks
//       the corpus carries for it run from that same
//       compilation (C64 VICE cases and alloc-report cases
//       from tests/cases.json, simulator entries against
//       their recorded output), and only when every check
//       passes is the asm/result of that compilation
//       registered as the new golden. No second
//       compile-everything gate pass is needed afterwards
//       for the updated scope. A status transition
//       (ok <-> error/timeout), a changed simulator result,
//       a removed entry or a failing execution case blocks
//       the update and leaves the file untouched: a bug is
//       never registered as the new truth. Only after an
//       approved semantic change, never to make a refactoring
//       pass: a refactoring that changes the corpus is wrong
//       until proven otherwise. When the approved change
//       itself alters a recorded result, a status or the
//       entry set, say so explicitly with
//       --allow-result-change; execution cases still have
//       to pass against tests/cases.json expectations.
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

import { buildCorpus, checkCorpus, printSummary } from "./corpus.ts";
import { runUnifiedCorpus } from "./unified_corpus.ts";

function parseArgs(): { update: boolean; allowResultChange: boolean; jobs: number; only?: string } {
    let update = false;
    let allowResultChange = false;
    let only: string | undefined;
    let jobsText = Deno.env.get("CAZZ_TEST_JOBS") || undefined;
    for (const arg of Deno.args) {
        if (arg === "--update") update = true;
        else if (arg === "--allow-result-change") allowResultChange = true;
        else if (arg.startsWith("--jobs=")) jobsText = arg.slice("--jobs=".length);
        else if (arg.startsWith("--only=")) only = arg.slice("--only=".length);
        else {
            console.error(`unknown argument "${arg}": expected --update, --allow-result-change, --only=TEXT or --jobs=N`);
            Deno.exit(2);
        }
    }
    if (jobsText === undefined) {
        return { update, allowResultChange, only, jobs: Math.min(8, navigator.hardwareConcurrency || 4) };
    }
    const jobs = Number(jobsText);
    if (!Number.isInteger(jobs) || jobs < 1) {
        console.error(`invalid job count "${jobsText}": expected a positive integer`);
        Deno.exit(2);
    }
    return { update, allowResultChange, only, jobs };
}

async function main() {
    const { update, allowResultChange, jobs, only } = parseArgs();
    if (update) {
        // One loop: compile, execute/verify, register.
        const started = performance.now();
        const result = await runUnifiedCorpus({ jobs, only, update: true, allowResultChange });
        const elapsed = (performance.now() - started) / 1000;
        console.log(`golden update: ${result.ok ? "registered" : "REFUSED, golden file untouched"} ` +
            `in ${elapsed.toFixed(1)}s (${result.detail})`);
        Deno.exit(result.ok ? 0 : 1);
    }
    if (allowResultChange) {
        console.error("--allow-result-change only makes sense with --update");
        Deno.exit(2);
    }
    const started = performance.now();
    const { entries, slowestCompile } = await buildCorpus(jobs, only);
    const elapsedSeconds = (performance.now() - started) / 1000;
    printSummary(entries, elapsedSeconds, slowestCompile);
    if (only !== undefined && entries.length === 0) {
        console.error(`no golden entry id contains "${only}"`);
        Deno.exit(2);
    }
    let differences: string[];
    try {
        differences = await checkCorpus(entries, only);
    } catch {
        console.error(`golden file not found (generate it with --update)`);
        Deno.exit(2);
    }
    if (differences.length === 0) {
        console.log("golden corpus: identical");
        return;
    }
    console.error(`golden corpus: ${differences.length} difference(s)`);
    for (const line of differences.slice(0, 50)) console.error(`  ${line}`);
    if (differences.length > 50) console.error(`  ... and ${differences.length - 50} more`);
    console.error(
        "If this is an approved semantic change, regenerate with --update " +
            "(it compiles, executes and registers in one loop); " +
            "if it is a refactoring, the refactoring is wrong until proven otherwise.",
    );
    Deno.exit(1);
}


if (import.meta.main) await main();
