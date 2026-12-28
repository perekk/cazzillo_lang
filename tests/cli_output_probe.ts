// CLI output probe: the default output is the sober
// five-line summary Perekk asked for (version, macro
// expansions and their time, parsing, compiling), --quiet
// prints nothing but errors, --verbose keeps the full
// debug tracing, and the simulator's stdout stays the
// program's own output at every level. Before this, the
// default was verbose: a three-line program dumped tens
// of megabytes of AST and expansion tracing and paid
// ~30% for formatting it.
//
// Run: deno run --allow-all tests/cli_output_probe.ts
// Exit code is non-zero when a level stops behaving.

import { CAZZILLO_VERSION } from "../cazz.ts";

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

Deno.removeSync(dir, { recursive: true });
console.log(failures === 0 ? "cli output probe: all ok" : `cli output probe: ${failures} FAILURES`);
Deno.exit(failures === 0 ? 0 : 1);
