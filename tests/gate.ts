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
//       [--jobs=N] [--only=TEXT] [--update] [--no-probes]
//       [--allow-result-change] [--resume|--resume=reset]
// --resume skips sections already recorded green in the
// local checkpoint (.gate-checkpoint.json, uncommitted)
// when HEAD, the working tree and the semantic options
// are unchanged; skipped sections are declared as
// skipped-resume in the summary, never as re-run. Inside
// the heavy sections the checkpoint is per entry: every
// unified golden/VICE entry and every probe file that
// finishes green is recorded immediately (unified with
// its full Entry payload, so register mode can write the
// golden file from resumed + fresh entries without
// recompiling), and a resumed run skips those entries,
// declared by count. Green sections/entries are recorded
// on every run, so a plain run that dies (OOM,
// contention) can be relaunched with --resume, typically
// with fewer --jobs (jobs is not in the checkpoint key:
// it changes memory, not semantics).
// Any tree/option change invalidates the whole
// checkpoint. --resume=reset clears it and runs fresh.
// See tests/gate_checkpoint.ts.
// --only restricts the unified pass to golden ids / case
// names containing TEXT and probes to matching names;
// x86/exotic sections are skipped under --only.
// --update registers the golden entries built by the
// unified pass itself (compile once, execute/verify,
// register; see tests/unified_corpus.ts) instead of
// failing on golden differences, and runs that pass last
// so nothing is registered when another section is red.
// A status transition, a changed simulator result or a
// failing execution case still blocks registration;
// --allow-result-change declares an approved result/
// status/entry-set change. Section times are printed
// every run.

import { runUnifiedCorpus } from "./unified_corpus.ts";
import {
    checkpointKey, CheckpointStore, clearCheckpoint, loadCheckpoint,
} from "./gate_checkpoint.ts";

const repoRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");

type Section = {
    name: string; seconds: number; ok: boolean; detail: string; resumed?: boolean;
};

// Checkpoint state for this run, set in main() before
// any section runs. Green sections and, inside the heavy
// sections, green entries are persisted immediately, so
// a kill loses only the work in flight.
let store: CheckpointStore | null = null;

async function runSection(
    name: string,
    fn: () => Promise<{ ok: boolean; detail: string }>,
): Promise<Section> {
    const recorded = store?.sectionRecorded(name);
    if (recorded) {
        console.log(`\n== ${name} ==`);
        console.log(`-- ${name}: skipped-resume (green at ${recorded.finishedAt}, ` +
            `${recorded.seconds.toFixed(1)}s in the earlier run, not re-run)`);
        return {
            name, seconds: recorded.seconds, ok: true,
            detail: "skipped-resume", resumed: true,
        };
    }
    const started = performance.now();
    console.log(`\n== ${name} ==`);
    const { ok, detail } = await fn();
    const seconds = (performance.now() - started) / 1000;
    console.log(`-- ${name}: ${ok ? "ok" : "FAIL"} in ${seconds.toFixed(1)}s (${detail})`);
    if (ok && store) await store.recordSection(name, seconds);
    return { name, seconds, ok, detail };
}

async function subprocess(
    args: string[], env?: Record<string, string>,
): Promise<{ ok: boolean; detail: string }> {
    const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-all", ...args],
        cwd: repoRoot,
        stdout: "inherit",
        stderr: "inherit",
        env,
    }).output();
    return { ok: out.success, detail: `exit ${out.code}` };
}

async function main() {
    let level = "frequent";
    let jobs = 2; // RAM: jobs=3 OOM-killed the unified pass
    let only: string | undefined;
    let skipProbes = false;
    let update = false;
    let allowResultChange = false;
    let resume = false;
    let resumeReset = false;
    for (const arg of Deno.args) {
        if (arg === "frequent" || arg === "exotic" || arg === "all") level = arg;
        else if (arg.startsWith("--jobs=")) jobs = Math.max(1, Number(arg.slice(7)) || 1);
        else if (arg.startsWith("--only=")) only = arg.slice(7);
        else if (arg === "--no-probes") skipProbes = true;
        else if (arg === "--update") update = true;
        else if (arg === "--allow-result-change") allowResultChange = true;
        else if (arg === "--resume") resume = true;
        else if (arg === "--resume=reset") resumeReset = true;
        else {
            console.error(`unknown argument "${arg}": expected frequent|exotic|all, ` +
                `--jobs=N, --only=TEXT, --update, --no-probes, --allow-result-change, ` +
                `--resume, --resume=reset`);
            Deno.exit(2);
        }
    }
    if (allowResultChange && !update) {
        console.error("--allow-result-change only makes sense with --update");
        Deno.exit(2);
    }
    if (update && level === "exotic") {
        console.error("--update registers golden entries, which the exotic level does not build; " +
            "use frequent or all");
        Deno.exit(2);
    }
    // Checkpoint: record green sections on every run;
    // skip recorded ones only under --resume with an
    // unchanged tree+options key.
    const options = {
        level, only: only ?? null, skipProbes, update, allowResultChange,
    };
    if (resumeReset) {
        await clearCheckpoint(repoRoot);
        console.log("gate checkpoint cleared (--resume=reset), running fresh");
    }
    const { key, head } = await checkpointKey(repoRoot, options);
    const existing = resumeReset ? null : await loadCheckpoint(repoRoot);
    if (existing && existing.key === key) {
        store = new CheckpointStore(repoRoot, existing, resume);
        if (resume && (existing.sections.length > 0 || existing.entries.length > 0)) {
            console.log(`gate resume: checkpoint matches HEAD ${head.slice(0, 7)} and ` +
                `working tree; ${existing.sections.length} green section(s) and ` +
                `${existing.entries.length} green entr(ies) will be skipped-resume`);
        }
    } else {
        if (existing && resume) {
            console.log("gate resume: checkpoint invalidated (HEAD, working tree or " +
                "options changed since it was recorded); running every section");
        } else if (resume) {
            console.log("gate resume: no checkpoint found; running every section");
        }
        store = new CheckpointStore(repoRoot,
            { version: 2, key, head, options, sections: [], entries: [] }, false);
    }

    const sections: Section[] = [];
    const started = performance.now();
    const unified = () => {
        const name = update ? "unified golden+VICE (register)" : "unified golden+VICE";
        return runSection(name, async () => {
            const result = await runUnifiedCorpus({
                jobs, only, update, allowResultChange,
                checkpoint: store ? { store, section: name } : undefined,
            });
            return { ok: result.ok, detail: result.detail };
        });
    };
    const exotic = async () => {
        sections.push(await runSection("exotic sharp", () =>
            subprocess([`${repoRoot}/tests/check_sharp.ts`])));
        sections.push(await runSection("exotic vcs", () =>
            subprocess([`${repoRoot}/tests/check_vcs.ts`])));
        sections.push(await runSection("exotic amiga", () =>
            subprocess([`${repoRoot}/tests/check_amiga.ts`])));
    };

    if (level === "frequent" || level === "all") {
        if (only === undefined && !skipProbes) {
            sections.push(await runSection("probes", async () => {
                // Per-probe checkpoint: the subprocess
                // records each green probe file under the
                // same key; merge its records afterwards so
                // this process cannot clobber them.
                const result = await subprocess(
                    [`${repoRoot}/tests/run_probes.ts`, `--jobs=${jobs}`],
                    store ? {
                        GATE_CHECKPOINT_KEY: store.checkpoint.key,
                        GATE_RESUME: store.resumeSkip ? "1" : "0",
                    } : undefined);
                if (store) await store.reloadFromDisk();
                return result;
            }));
        }
        // Check mode keeps the historical order. Update
        // mode registers last: probes, x86 and exotic
        // verify first, and a red section means the
        // unified pass runs in check mode and registers
        // nothing.
        if (!update) sections.push(await unified());
        if (only === undefined) {
            sections.push(await runSection("x86", () =>
                subprocess([`${repoRoot}/tests/check_x86.ts`])));
        }
        if (update && level === "all") await exotic();
        if (update) {
            if (sections.every((s) => s.ok)) {
                sections.push(await unified());
            } else {
                console.log("\n== unified golden+VICE (register) ==");
                console.log("-- skipped: an earlier section failed, golden NOT registered");
                sections.push({
                    name: "unified golden+VICE (register)",
                    seconds: 0,
                    ok: false,
                    detail: "skipped, earlier section failed",
                });
            }
        }
    }
    if (level === "exotic" || (level === "all" && !update)) await exotic();

    const total = (performance.now() - started) / 1000;
    console.log(`\n== gate ${level} summary ==`);
    for (const s of sections) {
        console.log(`  ${s.ok ? "ok  " : "FAIL"} ${s.name}: ${s.seconds.toFixed(1)}s` +
            (s.resumed ? " (skipped-resume, green in an earlier run)" : ""));
    }
    console.log(`  total: ${total.toFixed(1)}s (${(total / 60).toFixed(1)} min), jobs=${jobs}` +
        (level === "frequent" ? `, target 600s: ${total <= 600 ? "reached" : "not reached"}` : ""));
    Deno.exit(sections.every((s) => s.ok) ? 0 : 1);
}

await main();
