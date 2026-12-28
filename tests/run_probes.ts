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

const root = new URL("..", import.meta.url).pathname;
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
for await (const entry of Deno.readDir(root + "tests")) {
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

type Result = { name: string; success: boolean; seconds: number; output: string };
const results = new Map<string, Result>();
let next = 0;
const started = performance.now();

async function worker() {
    while (next < probes.length) {
        const name = probes[next++];
        const start = performance.now();
        const out = await new Deno.Command(Deno.execPath(), {
            args: ["run", "--allow-all", root + "tests/" + name],
            cwd: root,
            stdout: "piped",
            stderr: "piped",
        }).output();
        const decoder = new TextDecoder();
        results.set(name, {
            name,
            success: out.success,
            seconds: (performance.now() - start) / 1000,
            output: decoder.decode(out.stdout) + decoder.decode(out.stderr),
        });
    }
}

await Promise.all(
    Array.from({ length: Math.min(jobs, probes.length) }, () => worker()),
);

let failures = 0;
for (const name of probes) {
    const result = results.get(name)!;
    if (!result.success) failures++;
    console.log(
        `${result.success ? "ok  " : "FAIL"} ${name} (${result.seconds.toFixed(1)}s)`);
    if (!result.success) {
        console.log(result.output.split("\n").slice(-30).join("\n"));
    }
}
console.log(
    `${probes.length - failures}/${probes.length} probes ok, `
    + `${((performance.now() - started) / 1000).toFixed(1)}s wall, jobs=${jobs}`);
Deno.exit(failures === 0 ? 0 : 1);
