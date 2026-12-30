// CLI output probe: the default output is the sober
// five-line summary Perekk asked for (version, macro
// expansions and their time, parsing, compiling), --quiet
// prints nothing but errors, --verbose keeps the full
// debug tracing, and the simulator's stdout stays the
// program's own output at every level. Before this, the
// default was verbose: a three-line program dumped tens
// of megabytes of AST and expansion tracing and paid
// ~30% for formatting it. Progress streaming: --progress
// prints one "file NAME N macro expanded in T sec" line
// per file on stderr as each file finishes expanding
// (the terminal live line with the growing counter is
// the same events; a pipe never sees it), stdout stays
// byte-for-byte the summary, and the compileCazzillo
// onProgress stream carries the per-file live counters
// and fileDone totals the studio console shows.
//
// Run: deno run --allow-all tests/cli_output_probe.ts
// Exit code is non-zero when a level stops behaving.

import { CAZZILLO_VERSION, compileCazzillo } from "../cazz.ts";
import type { CompileProgress } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-cli-output-" });
const sourcePath = `${dir}/prog.cazz`;
Deno.writeTextFileSync(sourcePath, `include "lib/core.cazz"\nprint 40 + 2\n`);

async function runCli(args: string[]): Promise<{ success: boolean; stdout: string; stderr: string }> {
    const out = await new Deno.Command(Deno.execPath(), {
        args: ["run", "--allow-all", root + "cazz.ts", ...args],
        cwd: root,
        stdout: "piped",
        stderr: "piped",
    }).output();
    const decoder = new TextDecoder();
    return {
        success: out.success,
        stdout: decoder.decode(out.stdout),
        stderr: decoder.decode(out.stderr),
    };
}

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
    if (!condition) failures++;
    console.log(`${condition ? "ok  " : "FAIL"} ${name}${condition ? "" : " -- " + detail}`);
}

const summaryPatterns = [
    new RegExp(`^cazzillo v\\. ${CAZZILLO_VERSION.replaceAll(".", "\\.")}$`),
    /^\d+ macro expanded in \d+(\.\d+)? sec$/,
    /^parsing \d+(\.\d+)? sec$/,
    /^compiling \d+(\.\d+)? sec$/,
    /^output .*prog\.prg [\d.]+ bytes$/,
];

const def = await runCli(["c64", "compile", sourcePath]);
const defLines = def.stdout.trimEnd().split("\n");
check("default compile succeeds", def.success, def.stderr);
check("default compile is exactly the five summary lines",
    defLines.length === 5
        && summaryPatterns.every((pattern, i) => pattern.test(defLines[i])),
    JSON.stringify(defLines));
check("default compile stderr is empty", def.stderr === "", def.stderr);

const quiet = await runCli(["c64", "compile", sourcePath, "--quiet"]);
check("quiet compile succeeds silently",
    quiet.success && quiet.stdout === "" && quiet.stderr === "",
    JSON.stringify(quiet));

const verbose = await runCli(["c64", "compile", sourcePath, "--verbose"]);
check("verbose compile keeps the debug tracing",
    verbose.success
        && verbose.stdout.includes("Cazzillo Lang:")
        && verbose.stdout.includes("[PROG]")
        && verbose.stdout.includes(`cazzillo v. ${CAZZILLO_VERSION}`)
        && verbose.stdout.trimEnd().endsWith("Done"),
    verbose.stdout.slice(0, 200));

const simDefault = await runCli(["sim", sourcePath]);
check("sim default prints only the program output",
    simDefault.success && simDefault.stdout === "42\n",
    JSON.stringify(simDefault.stdout));
const simQuiet = await runCli(["sim", sourcePath, "--quiet"]);
check("sim quiet prints only the program output",
    simQuiet.success && simQuiet.stdout === "42\n",
    JSON.stringify(simQuiet.stdout));

// --progress on a pipe: sober per-file done lines on
// stderr, no live-line rewrites, stdout still exactly
// the five summary lines. --no-caxx so every file really
// expands and the per-file counts sum to the summary
// total (a cache hit expands nothing and reports no
// file lines).
const fileDonePattern = /^file (\S+\.cazz) (\d+) macro expanded in \d+(\.\d+)? sec$/;
const progress = await runCli(
    ["c64", "compile", sourcePath, "--progress", "--no-caxx"]);
const progressLines = progress.stdout.trimEnd().split("\n");
const doneLines = progress.stderr.trimEnd().split("\n");
const doneCounts = doneLines.map(line => {
    const match = line.match(fileDonePattern);
    return match ? Number(match[2]) : -1;
});
const summaryTotal = Number(progressLines[1]?.match(/^(\d+) macro/)?.[1]);
check("--progress compile succeeds with the five summary lines on stdout",
    progress.success && progressLines.length === 5
        && summaryPatterns.every((pattern, i) => pattern.test(progressLines[i])),
    JSON.stringify(progressLines));
check("--progress stderr is one done line per expanded file, in order",
    doneLines.length === 2
        && doneLines[0].startsWith("file core.cazz ")
        && doneLines[1].startsWith("file prog.cazz ")
        && doneCounts.every(count => count > 0)
        && !progress.stderr.includes("\r"),
    JSON.stringify(progress.stderr));
check("--progress per-file counts sum to the summary total",
    doneCounts.reduce((a, b) => a + b, 0) === summaryTotal,
    `${doneCounts} vs ${summaryTotal}`);

const quietProgress = await runCli(
    ["c64", "compile", sourcePath, "--quiet", "--progress", "--no-caxx"]);
check("--quiet --progress: progress is a requested report, stdout stays empty",
    quietProgress.success && quietProgress.stdout === ""
        && quietProgress.stderr.trimEnd().split("\n")
            .every(line => fileDonePattern.test(line)),
    JSON.stringify(quietProgress));

const simProgress = await runCli(
    ["sim", sourcePath, "--progress", "--no-caxx"]);
check("sim --progress: program output alone on stdout, file lines on stderr",
    simProgress.success && simProgress.stdout === "42\n"
        && simProgress.stderr.includes("file core.cazz ")
        && simProgress.stderr.includes("file prog.cazz "),
    JSON.stringify(simProgress));

// The embedding API stream the studio consumes: live
// per-file counters while parsing, one fileDone per file
// with final count and time, phases in pipeline order.
const events: CompileProgress[] = [];
await compileCazzillo({
    files: {
        "/main.cazz": `include "lib/core.cazz"\nprint 40 + 2\n`,
        "/lib/core.cazz": Deno.readTextFileSync(root + "lib/core.cazz"),
        "/lib/runtime.cazz": Deno.readTextFileSync(root + "lib/runtime.cazz"),
    },
    entry: "/main.cazz",
    target: "c64",
    caxx: false,
    logLevel: "quiet",
    onProgress: (progress) => events.push(progress),
});
const apiDone = events.filter(event => event.fileDone);
const apiLive = events.filter(event =>
    event.phase === "parsing" && event.file !== undefined && !event.fileDone);
const liveByFile = new Map<string, number[]>();
for (const event of apiLive) {
    const counts = liveByFile.get(event.file!) ?? [];
    counts.push(event.fileMacrosExpanded!);
    liveByFile.set(event.file!, counts);
}
const checkingTotal = events.find(event => event.phase === "checking")
    ?.macrosExpanded;
check("onProgress: phases stream in pipeline order",
    ["tokenizing", "parsing", "checking", "generating"]
        .every(phase => events.some(event => event.phase === phase)),
    JSON.stringify(events.map(event => event.phase)));
check("onProgress: live per-file counters grow to the fileDone total",
    apiDone.length === 2
        && apiDone.every(event =>
            typeof event.fileMs === "number" && event.fileMs >= 0
            && liveByFile.get(event.file!)?.at(-1)
                === event.fileMacrosExpanded)
        && [...liveByFile.values()].every(counts =>
            counts.every((count, i) => i === 0 || count > counts[i - 1])),
    JSON.stringify(apiDone));
check("onProgress: per-file counts sum to the expansion total",
    apiDone.reduce((sum, event) => sum + (event.fileMacrosExpanded ?? 0), 0)
        === checkingTotal,
    `${JSON.stringify(apiDone)} vs ${checkingTotal}`);

Deno.removeSync(dir, { recursive: true });
console.log(failures === 0 ? "cli output probe: all ok" : `cli output probe: ${failures} FAILURES`);
Deno.exit(failures === 0 ? 0 : 1);
