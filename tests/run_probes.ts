// Parallel probe runner: every tests/*_probe.ts in a pool
// of subprocesses, results reported in name order.
//
// Each probe case re-parses the library it includes from
// scratch (resetCompilerState per case, by design: cases
// must not leak definitions, aliases or expansion scopes
// into each other), so a probe file is minutes of CPU and
// the sequential gate pays for all of them one after
// another. The probes are independent processes already;
// running a few at once is the cheap win until a .caxx
// library cache can hand a case the expanded scope
// instead of re-deriving it (see tests/README.md).
//
// Usage: deno run --allow-all tests/run_probes.ts [--jobs=N] [substring...]
// Default jobs: 3 (each probe peaks at a few hundred MB
// RSS; raise it only with RAM to spare). With substrings,
// only probes whose name contains one of them run.
// Exit code is 0 when every selected probe passes.

import { CheckpointStore, loadCheckpoint } from "./gate_checkpoint.ts";

const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
let jobs = 3;
const filters: string[] = [];
for (const arg of Deno.args) {
    if (arg.startsWith("--jobs=")) {
        jobs = Math.max(1, Number(arg.slice("--jobs=".length)) || 1);
    } else {
        filters.push(arg);
    }
}

const probes: string[] = [];
for await (const entry of Deno.readDir(root + "/tests")) {
    if (entry.isFile && entry.name.endsWith("_probe.ts")) {
        if (filters.length === 0
            || filters.some(filter => entry.name.includes(filter))) {
            probes.push(entry.name);
        }
    }
}
probes.sort();
if (probes.length === 0) {
    console.log("no probes selected");
    Deno.exit(2);
}

type Result = {
    name: string; success: boolean; seconds: number; output: string; resumed?: boolean;
};
const results = new Map<string, Result>();
let next = 0;
const started = performance.now();

// Per-probe gate checkpoint, when the gate drives us:
// GATE_CHECKPOINT_KEY identifies the checkpoint the gate
// validated (tree+options); GATE_RESUME=1 skips probe
// files already recorded green under that key. Green
// probes are recorded as they finish either way, so a
// killed probes section resumes per file, not per section.
let store: CheckpointStore | null = null;
{
    const key = Deno.env.get("GATE_CHECKPOINT_KEY");
    if (key) {
        const existing = await loadCheckpoint(root);
        if (existing && existing.key === key) {
            store = new CheckpointStore(root, existing,
                Deno.env.get("GATE_RESUME") === "1");
        }
    }
}

async function worker() {
    while (next < probes.length) {
        const name = probes[next++];
        const recorded = store?.entry("probes", name);
        if (recorded) {
            results.set(name, {
                name, success: true, seconds: recorded.seconds,
                output: "", resumed: true,
            });
            continue;
        }
        const start = performance.now();
        const out = await new Deno.Command(Deno.execPath(), {
            args: ["run", "--allow-all", root + "/tests/" + name],
            cwd: root,
            stdout: "piped",
            stderr: "piped",
        }).output();
        const decoder = new TextDecoder();
        const seconds = (performance.now() - start) / 1000;
        results.set(name, {
            name,
            success: out.success,
            seconds,
            output: decoder.decode(out.stdout) + decoder.decode(out.stderr),
        });
        if (out.success && store) await store.recordEntry("probes", name, seconds);
    }
}

await Promise.all(
    Array.from({ length: Math.min(jobs, probes.length) }, () => worker()),
);

if (store) await store.flush();
let failures = 0;
let resumed = 0;
for (const name of probes) {
    const result = results.get(name)!;
    if (!result.success) failures++;
    if (result.resumed) resumed++;
    console.log(
        `${result.success ? "ok  " : "FAIL"} ${name} (${result.seconds.toFixed(1)}s)` +
        (result.resumed ? " skipped-resume" : ""));
    if (!result.success) {
        console.log(result.output.split("\n").slice(-30).join("\n"));
    }
}
console.log(
    `${probes.length - failures}/${probes.length} probes ok` +
    (resumed > 0 ? ` (${resumed} skipped-resume, not re-run)` : "") + ", "
    + `${((performance.now() - started) / 1000).toFixed(1)}s wall, jobs=${jobs}`);
Deno.exit(failures === 0 ? 0 : 1);
