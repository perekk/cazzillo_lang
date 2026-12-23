// End-to-end tests for the C64 target.
//
// For every case in cases.json this harness:
//   1. compiles the .cazz source with the compiler imported
//      in-process (target c64, optional --zp-registers) in a
//      per-job Deno worker (tests/compile_worker.ts), then
//      assembles the asm with dasm; set CAZZ_TEST_COMPILE=cli to
//      compile through the old `deno run cazz.ts` subprocess per
//      case instead (same pipeline, slower: a Deno startup and a
//      34k-line module load per case);
//   2. runs the resulting .prg in VICE (x64sc) headless, in warp mode,
//      with a breakpoint on END_PRG (the idle loop the runtime jumps
//      to when the program is done) and a cycle limit as a safety net;
//   3. dumps the full 64K of RAM through the VICE monitor (bsave) and
//      checks the text on the screen (screen RAM at $0400, decoded
//      from C64 screen codes) against the expected lines, plus any
//      raw memory expectations the case declares.
//
// Usage (from the repository root):
//   deno run --allow-all tests/run_tests.ts [case-name-substring|all] [--jobs=N]
//
// With no argument the default suite runs: every case except the
// benchmark cases, which compile and run twice (classic and
// --zp-registers) and assert on emulated time. Pass "bench" (or
// any substring matching benchmark case names) to run benchmarks,
// or "all" to run every case including benchmarks.
//
// Cases run in parallel, each in its own temp directory with its
// own timeout, so isolation is unchanged: in-process compiles
// run one case at a time per compile worker (the compiler's
// global state is reset per compileCazzillo() call, and a hung
// compile is stopped by terminating and respawning its worker),
// dasm and VICE stay external subprocesses. Results are reported
// in the original case order. The worker count defaults to
// min(8, available cores) and can be set with --jobs=N or the
// CAZZ_TEST_JOBS environment variable; --jobs=1 reproduces the
// old sequential run. Benchmark cases run in the same pool: the
// times they assert on are emulated jiffy time, deterministic
// under host CPU contention, and their wall-clock timeouts are
// unchanged. The final lines report total wall time and the five
// slowest cases.
//
// Prerequisites: deno, dasm and x64sc in PATH (override with the DASM
// and X64SC environment variables). On a headless Linux box the Gtk3
// build of VICE still wants a display: if DISPLAY is unset and
// xvfb-run is available, the harness wraps x64sc with it. Set
// CAZZ_VICE_DIRECTORY to pass an extra system-file search path to
// VICE (for example where the C64 ROM images live). See README.md.

type MemoryExpectation = {
    address: number; // decimal, or use addressHex
    addressHex?: string;
    bytes: number[];
};

type TestCase = {
    name: string;
    source: string; // path relative to the repository root
    zpRegisters?: boolean;
    expectScreen: string[];
    // A benchmark case runs the same source twice, classic stack
    // path and --zp-registers, checks both print the expected
    // result line (expectScreen[0]) and reports the elapsed
    // emulated time each version prints on the next line. A
    // benchmark may print a third line with a second elapsed
    // time for an alternative algorithm in the same program
    // (bench_foreach: while+at time, then foreach time); it is
    // reported for both code paths and must not be slower than
    // the first time under --zp-registers.
    benchmark?: boolean;
    // An alloc-report case only compiles the source with
    // --alloc-report (plus --zp-registers when zpRegisters is set,
    // to check the actual hot-variable assignment) and checks that
    // the printed analysis contains the expected substrings; it
    // does not run the emulator.
    allocReport?: string[];
    expectMemory?: MemoryExpectation[];
    limitCycles?: number;
    timeoutSeconds?: number;
};

const repoRoot = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const casesPath = `${repoRoot}/tests/cases.json`;
const defaultLimitCycles = 100_000_000;
const defaultTimeoutSeconds = 60;

function env(name: string): string | undefined {
    return Deno.env.get(name) || undefined;
}

async function which(cmd: string): Promise<string | null> {
    try {
        const out = await new Deno.Command("which", { args: [cmd], stdout: "piped", stderr: "null" }).output();
        if (!out.success) return null;
        const path = new TextDecoder().decode(out.stdout).trim();
        return path || null;
    } catch {
        return null;
    }
}

// Run a command with a hard timeout. Returns exit code and combined
// output; on timeout the process is killed and timedOut is true.
async function runWithTimeout(
    cmd: string,
    args: string[],
    options: { cwd?: string; stdin?: string; timeoutSeconds: number },
): Promise<{ code: number; output: string; timedOut: boolean }> {
    const child = new Deno.Command(cmd, {
        args,
        cwd: options.cwd,
        stdin: options.stdin !== undefined ? "piped" : "null",
        stdout: "piped",
        stderr: "piped",
    }).spawn();

    if (options.stdin !== undefined) {
        const writer = child.stdin.getWriter();
        await writer.write(new TextEncoder().encode(options.stdin));
        await writer.close();
    }

    let timedOut = false;
    const timer = setTimeout(() => {
        timedOut = true;
        try {
            child.kill("SIGKILL");
        } catch {
            // already gone
        }
    }, options.timeoutSeconds * 1000);

    const [status, stdout, stderr] = await Promise.all([
        child.status,
        new Response(child.stdout).arrayBuffer(),
        new Response(child.stderr).arrayBuffer(),
    ]);
    clearTimeout(timer);

    const output = new TextDecoder().decode(stdout) + new TextDecoder().decode(stderr);
    return { code: status.code, output, timedOut };
}

// ---------------------------------------------------------------------------
// Compilation: in-process workers by default, CLI subprocess on request.
//
// compileCazzillo() (cazz.ts) is not reentrant: it keeps mutable
// global state and captures console output for the duration of a
// call. Parallel cases therefore compile in separate Deno
// workers, one case at a time each, exactly the isolation the
// old subprocess-per-case runner had, minus the per-case Deno
// startup. The lib/*.cazz sources are read once and handed to
// each worker at spawn; a case source travels per request and
// its asm comes back as text, which the runner writes into the
// case temp directory for dasm, as the CLI used to.
// ---------------------------------------------------------------------------

type Diagnostic = { filename: string; row: number; col: number; message: string; warning: boolean };

type CompileOutcome = {
    ok: boolean;
    timedOut: boolean;
    // Failure detail text: CLI combined output, formatted
    // diagnostics, or an internal-error message.
    output: string;
    asm?: string;
    allocReport?: string;
};

function formatDiagnostics(diagnostics: Diagnostic[]): string {
    return diagnostics
        .map((d) => `${d.filename}:${d.row}:${d.col}: ${d.warning ? "WARNING" : "ERROR"}: ${d.message}`)
        .join("\n");
}

type CompileRequest = {
    entry: string;
    source: string;
    zpRegisters: boolean;
    allocReport: boolean;
    timeoutSeconds: number;
};

class CompilePool {
    private slots: {
        worker: Worker;
        ready: Promise<void>;
        pending: ((outcome: CompileOutcome) => void) | null;
        timer: ReturnType<typeof setTimeout> | null;
    }[] = [];
    private waiters: ((slot: CompilePool["slots"][number]) => void)[] = [];
    private nextId = 1;

    constructor(private size: number, private libFiles: Record<string, string>) {
        for (let i = 0; i < size; i++) {
            const slot: CompilePool["slots"][number] = {
                worker: undefined as unknown as Worker,
                ready: Promise.resolve(),
                pending: null,
                timer: null,
            };
            this.wire(slot);
            this.slots.push(slot);
        }
    }

    // (Re)spawn the worker behind a slot and wire its replies to
    // the slot, so replacing a hung/crashed worker keeps the
    // slot identity the queue holds.
    private wire(slot: CompilePool["slots"][number]) {
        const worker = new Worker(new URL("./compile_worker.ts", import.meta.url), { type: "module" });
        slot.worker = worker;
        slot.ready = new Promise<void>((resolve) => {
            const onReady = (event: MessageEvent) => {
                if (event.data?.type === "ready") {
                    worker.removeEventListener("message", onReady);
                    resolve();
                }
            };
            worker.addEventListener("message", onReady);
        });
        worker.addEventListener("message", (event: MessageEvent) => {
            const msg = event.data;
            if (msg?.type !== "result" || slot.pending === null) return;
            const settle = slot.pending;
            slot.pending = null;
            if (slot.timer !== null) clearTimeout(slot.timer);
            slot.timer = null;
            settle({
                ok: msg.ok,
                timedOut: false,
                output: msg.error ?? formatDiagnostics(msg.diagnostics ?? []),
                asm: msg.asm,
                allocReport: msg.allocReport,
            });
            this.release(slot);
        });
        worker.addEventListener("error", (event: ErrorEvent) => {
            // The worker itself crashed outside a compile's own
            // error handling: fail the pending case with the
            // message and replace the worker.
            event.preventDefault();
            const settle = slot.pending;
            slot.pending = null;
            if (slot.timer !== null) clearTimeout(slot.timer);
            slot.timer = null;
            this.replace(slot);
            settle?.({ ok: false, timedOut: false, output: `compile worker error: ${event.message}` });
            this.release(slot);
        });
        worker.postMessage({ type: "init", files: this.libFiles });
    }

    private replace(slot: CompilePool["slots"][number]) {
        slot.worker.terminate();
        this.wire(slot);
    }

    private acquire(): Promise<CompilePool["slots"][number]> {
        const idle = this.slots.find((s) => s.pending === null);
        if (idle) {
            // Mark busy synchronously so a second acquire in the
            // same tick cannot take the same slot.
            idle.pending = () => {};
            return Promise.resolve(idle);
        }
        return new Promise((resolve) => this.waiters.push(resolve));
    }

    private release(slot: CompilePool["slots"][number]) {
        const waiter = this.waiters.shift();
        if (waiter) {
            slot.pending = () => {};
            waiter(slot);
        }
    }

    async compile(request: CompileRequest): Promise<CompileOutcome> {
        const slot = await this.acquire();
        await slot.ready;
        const id = this.nextId++;
        return new Promise<CompileOutcome>((resolve) => {
            slot.pending = resolve;
            slot.timer = setTimeout(() => {
                // Hung compile (macro expansion loop): the old
                // runner killed the CLI subprocess; here the
                // worker is terminated and respawned so later
                // cases get a clean compiler.
                slot.pending = null;
                slot.timer = null;
                this.replace(slot);
                resolve({ ok: false, timedOut: true, output: "" });
                this.release(slot);
            }, request.timeoutSeconds * 1000);
            slot.worker.postMessage({
                type: "compile",
                id,
                entry: request.entry,
                source: request.source,
                zpRegisters: request.zpRegisters,
                allocReport: request.allocReport,
            });
        });
    }

    close() {
        for (const slot of this.slots) slot.worker.terminate();
    }
}

// Read lib/*.cazz once for the compile workers' virtual
// filesystem, keyed the way include "lib/..." resolves.
async function readLibFiles(): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for await (const entry of Deno.readDir(`${repoRoot}/lib`)) {
        if (entry.isFile && entry.name.endsWith(".cazz")) {
            files[`/lib/${entry.name}`] = await Deno.readTextFile(`${repoRoot}/lib/${entry.name}`);
        }
    }
    return files;
}

// Compile one case source, in-process through the pool when one
// is given, else through the CLI subprocess (CAZZ_TEST_COMPILE=cli).
// The CLI also runs dasm; the in-process path returns asm text
// and the caller assembles it, sharing the case timeout budget.
async function compileSource(
    pool: CompilePool | null,
    testCase: TestCase,
    options: { allocReport: boolean; timeoutSeconds: number; workDir: string; sourceName: string },
): Promise<CompileOutcome> {
    if (pool === null) {
        const compileArgs = [
            "run", "--allow-all", `${repoRoot}/cazz.ts`,
            "c64", "compile", `${options.workDir}/${options.sourceName}`,
        ];
        if (options.allocReport) compileArgs.push("--alloc-report");
        compileArgs.push(testCase.zpRegisters ? "--zp-registers" : "--classic");
        const compile = await runWithTimeout(Deno.execPath(), compileArgs, {
            cwd: repoRoot,
            timeoutSeconds: options.timeoutSeconds,
        });
        return { ok: compile.code === 0, timedOut: compile.timedOut, output: compile.output };
    }
    const source = await Deno.readTextFile(`${repoRoot}/${testCase.source}`);
    return pool.compile({
        entry: `/${testCase.source}`,
        source,
        zpRegisters: testCase.zpRegisters ?? false,
        allocReport: options.allocReport,
        timeoutSeconds: options.timeoutSeconds,
    });
}

// C64 screen codes to text. Covers the printable range the runtime
// emits; anything else is shown as a hex escape so failures stay
// readable instead of silently matching.
function screenCodeToChar(code: number): string {
    if (code === 0x00) return "@";
    if (code >= 0x01 && code <= 0x1a) return String.fromCharCode(0x40 + code); // A-Z
    if (code === 0x20) return " ";
    if (code >= 0x21 && code <= 0x3f) return String.fromCharCode(code); // ! " # ... digits ... ?
    if (code === 0x1b) return "[";
    if (code === 0x1d) return "]";
    if (code >= 0x41 && code <= 0x5a) return String.fromCharCode(code + 0x20); // a-z (lowercase charset)
    return `\\x${code.toString(16).padStart(2, "0")}`;
}

function decodeScreen(memory: Uint8Array): string[] {
    const lines: string[] = [];
    for (let row = 0; row < 25; row++) {
        let line = "";
        for (let col = 0; col < 40; col++) {
            line += screenCodeToChar(memory[0x0400 + row * 40 + col]);
        }
        lines.push(line.replace(/\s+$/, ""));
    }
    while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    return lines;
}

function parseEndPrgAddress(symText: string): number | null {
    for (const line of symText.split("\n")) {
        const match = line.match(/^END_PRG\s+([0-9a-fA-F]{4})\b/);
        if (match) return parseInt(match[1], 16);
    }
    return null;
}

function hex(bytes: ArrayLike<number>): string {
    return Array.from(bytes).map((b) => b.toString(16).padStart(2, "0")).join(" ");
}

type CaseResult = { name: string; ok: boolean; detail: string; screen?: string[] };

async function runCase(
    testCase: TestCase,
    tools: { x64sc: string; xvfbRun: string | null; dasm: string; pool: CompilePool | null },
): Promise<CaseResult> {
    const fail = (detail: string): CaseResult => ({ name: testCase.name, ok: false, detail });
    const timeoutSeconds = testCase.timeoutSeconds ?? defaultTimeoutSeconds;
    const workDir = await Deno.makeTempDir({ prefix: "cazz-test-" });

    try {
        // Compile a copy of the source in the temp dir so the .asm/.prg
        // artifacts never land in the repository. The CLI runs
        // with the repository as cwd so include "lib/..." resolves;
        // in-process, includes resolve in the worker's virtual
        // filesystem and the asm lands in the temp dir for dasm.
        const sourceName = testCase.source.split("/").pop()!;
        const baseName = sourceName.replace(/\.cazz$/, "");
        await Deno.copyFile(`${repoRoot}/${testCase.source}`, `${workDir}/${sourceName}`);

        const compileStarted = performance.now();
        const compile = await compileSource(tools.pool, testCase, {
            allocReport: false,
            timeoutSeconds,
            workDir,
            sourceName,
        });
        if (compile.timedOut) return fail(`compilation timed out after ${timeoutSeconds}s`);
        if (!compile.ok) {
            return fail(`compilation failed:\n${compile.output.split("\n").slice(-15).join("\n")}`);
        }
        if (tools.pool !== null) {
            // The CLI assembles as part of compiling; in-process
            // the runner runs dasm itself, on the remaining
            // share of the case timeout budget.
            const asmPath = `${workDir}/${baseName}.asm`;
            await Deno.writeTextFile(asmPath, compile.asm!);
            const remaining = Math.max(1, timeoutSeconds - (performance.now() - compileStarted) / 1000);
            const dasm = await runWithTimeout(
                tools.dasm,
                [asmPath, `-o${workDir}/${baseName}.prg`, `-s${workDir}/${baseName}.sym`],
                { cwd: workDir, timeoutSeconds: remaining },
            );
            if (dasm.timedOut) return fail(`dasm timed out after ${remaining.toFixed(1)}s`);
            if (dasm.code !== 0) {
                return fail(`dasm failed (exit ${dasm.code}):\n${dasm.output.split("\n").slice(-15).join("\n")}`);
            }
        }

        const prgPath = `${workDir}/${baseName}.prg`;
        const symPath = `${workDir}/${baseName}.sym`;
        try {
            await Deno.stat(prgPath);
        } catch {
            return fail(`compiler reported success but ${baseName}.prg was not produced:\n${compile.output.split("\n").slice(-15).join("\n")}`);
        }

        const endPrg = parseEndPrgAddress(await Deno.readTextFile(symPath));
        if (endPrg === null) return fail("END_PRG not found in the dasm symbol file; cannot tell when the program is done");

        const memPath = `${workDir}/memory.bin`;
        const viceArgs = [
            "-console",
            "-nativemonitor",
            "-warp",
            "-sounddev", "dummy",
            "-autostartprgmode", "1", // inject the .prg into RAM, no drive ROM needed
            "-autostart", prgPath,
            "-initbreak", `0x${endPrg.toString(16)}`,
            "-limitcycles", String(testCase.limitCycles ?? defaultLimitCycles),
        ];
        const viceDirectory = env("CAZZ_VICE_DIRECTORY");
        if (viceDirectory) viceArgs.push("-directory", viceDirectory);

        // When the END_PRG breakpoint hits, the native monitor reads
        // these commands from stdin: dump all of RAM, then quit. If
        // the program never finishes, -limitcycles stops the emulator
        // without a dump and the case fails below.
        const monitorCommands = `bsave "${memPath}" 0 $0000 $ffff\nquit\n`;

        const useXvfb = !env("DISPLAY") && tools.xvfbRun !== null;
        const emu = await runWithTimeout(
            useXvfb ? tools.xvfbRun! : tools.x64sc,
            useXvfb ? ["-a", tools.x64sc, ...viceArgs] : viceArgs,
            { cwd: workDir, stdin: monitorCommands, timeoutSeconds },
        );
        if (emu.timedOut) return fail(`emulator timed out after ${timeoutSeconds}s (program never reached END_PRG?)`);

        let memory: Uint8Array;
        try {
            memory = await Deno.readFile(memPath);
        } catch {
            const tail = emu.output.split("\n").filter((l) => /error|autostart/i.test(l)).slice(-8).join("\n");
            return fail(`no memory dump produced; the program probably never reached END_PRG ` +
                `(cycle limit ${testCase.limitCycles ?? defaultLimitCycles}). Emulator said:\n${tail}`);
        }
        if (memory.length !== 65536) return fail(`memory dump has ${memory.length} bytes, expected 65536`);

        const screen = decodeScreen(memory);
        if (testCase.benchmark) {
            // Result line must match exactly; the time line is
            // parsed and compared by the benchmark runner, never
            // asserted to an exact millisecond value.
            if (screen[0] !== testCase.expectScreen[0] || !/^\d+$/.test(screen[1] ?? "")) {
                return fail(
                    `benchmark output mismatch\n  expected result: ${JSON.stringify(testCase.expectScreen[0])} then a time in ms\n  got:             ${JSON.stringify(screen)}`,
                );
            }
            return { name: testCase.name, ok: true, detail: `screen ${JSON.stringify(screen)}`, screen };
        }
        const expected = testCase.expectScreen;
        if (screen.length !== expected.length || screen.some((line, i) => line !== expected[i])) {
            return fail(
                `screen mismatch\n  expected: ${JSON.stringify(expected)}\n  got:      ${JSON.stringify(screen)}`,
            );
        }

        for (const expectation of testCase.expectMemory ?? []) {
            const address = expectation.addressHex !== undefined
                ? parseInt(expectation.addressHex, 16)
                : expectation.address;
            const got = memory.slice(address, address + expectation.bytes.length);
            if (got.some((b, i) => b !== expectation.bytes[i])) {
                return fail(
                    `memory mismatch at $${address.toString(16).padStart(4, "0")}\n` +
                    `  expected: ${hex(expectation.bytes)}\n  got:      ${hex(got)}`,
                );
            }
        }

        return { name: testCase.name, ok: true, detail: `screen ${JSON.stringify(screen)}`, screen };
    } finally {
        if (!env("CAZZ_TEST_KEEP_TMP")) {
            await Deno.remove(workDir, { recursive: true }).catch(() => {});
        } else {
            console.log(`  (kept ${workDir})`);
        }
    }
}

// Comparative benchmark: same source, classic stack path versus
// --zp-registers. The program prints its result, then the elapsed
// time from profile (KERNAL jiffy clock, 1/60 s granularity, in
// ms). Warp mode changes host wall-clock speed, not emulated
// cycles, so jiffy time is deterministic emulated time and the
// two versions are directly comparable. No exact time is asserted:
// only that both results are correct and the register version is
// not slower than the stack version.
async function runBenchmark(
    testCase: TestCase,
    tools: { x64sc: string; xvfbRun: string | null; dasm: string; pool: CompilePool | null },
): Promise<CaseResult> {
    const stack = await runCase({ ...testCase, zpRegisters: false }, tools);
    if (!stack.ok) return { name: testCase.name, ok: false, detail: `stack version failed:\n${stack.detail}` };
    const zp = await runCase({ ...testCase, zpRegisters: true }, tools);
    if (!zp.ok) return { name: testCase.name, ok: false, detail: `zp-registers version failed:\n${zp.detail}` };
    const stackMs = parseInt(stack.screen![1], 10);
    const zpMs = parseInt(zp.screen![1], 10);
    const ratio = zpMs > 0 ? (stackMs / zpMs).toFixed(2) : "inf";
    let detail = `result ${stack.screen![0]}, stack ${stackMs} ms, zp-registers ${zpMs} ms, ratio ${ratio}x (emulated jiffy time)`;
    if (zpMs > stackMs) {
        return { name: testCase.name, ok: false, detail: `zp-registers slower than stack: ${detail}` };
    }
    // Optional second algorithm time on the third line, printed
    // by both versions of the same program.
    if (/^\d+$/.test(stack.screen![2] ?? "") && /^\d+$/.test(zp.screen![2] ?? "")) {
        const stackAltMs = parseInt(stack.screen![2], 10);
        const zpAltMs = parseInt(zp.screen![2], 10);
        const altRatio = zpAltMs > 0 ? (zpMs / zpAltMs).toFixed(2) : "inf";
        detail += `; alternative: stack ${stackAltMs} ms, zp-registers ${zpAltMs} ms, zp alternative vs zp first ${altRatio}x`;
        if (zpAltMs > zpMs || zpAltMs > stackAltMs) {
            return { name: testCase.name, ok: false, detail: `alternative algorithm not faster under zp-registers: ${detail}` };
        }
    }
    return { name: testCase.name, ok: true, detail };
}

// Allocation report case: compile with --alloc-report and check the
// analysis output contains the expected key lines. Substrings, not
// the whole formatting, so the case survives cosmetic report edits.
async function runAllocReport(testCase: TestCase, pool: CompilePool | null): Promise<CaseResult> {
    const timeoutSeconds = testCase.timeoutSeconds ?? defaultTimeoutSeconds;
    const workDir = await Deno.makeTempDir({ prefix: "cazz-test-" });
    try {
        const sourceName = testCase.source.split("/").pop()!;
        await Deno.copyFile(`${repoRoot}/${testCase.source}`, `${workDir}/${sourceName}`);
        const compile = await compileSource(pool, testCase, {
            allocReport: true,
            timeoutSeconds,
            workDir,
            sourceName,
        });
        if (compile.timedOut) return { name: testCase.name, ok: false, detail: `compilation timed out after ${timeoutSeconds}s` };
        if (!compile.ok) {
            return { name: testCase.name, ok: false, detail: `compilation failed:\n${compile.output.split("\n").slice(-15).join("\n")}` };
        }
        // CLI prints the report among its output; in-process it
        // comes back as data. Either way the expected lines must
        // be in the report text.
        const report = pool === null ? compile.output : (compile.allocReport ?? "");
        const missing = (testCase.allocReport ?? []).filter(s => !report.includes(s));
        if (missing.length > 0) {
            return { name: testCase.name, ok: false, detail: `alloc report missing expected lines:\n${missing.map(s => `  ${JSON.stringify(s)}`).join("\n")}` };
        }
        return { name: testCase.name, ok: true, detail: `alloc report contains ${testCase.allocReport!.length} expected lines` };
    } finally {
        if (!env("CAZZ_TEST_KEEP_TMP")) {
            await Deno.remove(workDir, { recursive: true }).catch(() => {});
        }
    }
}

function parseArgs(): { filter: string | undefined; jobs: number } {
    let filter: string | undefined;
    let jobsArg: string | undefined;
    const args = [...Deno.args];
    for (let i = 0; i < args.length; i++) {
        const arg = args[i];
        if (arg.startsWith("--jobs=")) {
            jobsArg = arg.slice("--jobs=".length);
        } else if (arg === "--jobs") {
            jobsArg = args[++i];
            if (jobsArg === undefined) {
                console.error("--jobs needs a value, e.g. --jobs=4");
                Deno.exit(2);
            }
        } else if (filter === undefined) {
            filter = arg;
        } else {
            console.error(`unexpected argument "${arg}"`);
            Deno.exit(2);
        }
    }
    const jobsText = jobsArg ?? env("CAZZ_TEST_JOBS");
    if (jobsText === undefined) {
        return { filter, jobs: Math.min(8, navigator.hardwareConcurrency || 4) };
    }
    const jobs = Number(jobsText);
    if (!Number.isInteger(jobs) || jobs < 1) {
        console.error(`invalid job count "${jobsText}": expected a positive integer`);
        Deno.exit(2);
    }
    return { filter, jobs };
}

async function main() {
    const { filter, jobs } = parseArgs();
    const cases = JSON.parse(await Deno.readTextFile(casesPath)) as TestCase[];
    const benchmarkCount = cases.filter((c) => c.benchmark).length;
    const selected = !filter
        ? cases.filter((c) => !c.benchmark)
        : filter === "all"
        ? cases
        : cases.filter((c) => c.name.includes(filter));
    if (selected.length === 0) {
        console.error(`no test case matches "${filter}"`);
        Deno.exit(2);
    }

    const dasm = env("DASM") ?? await which("dasm");
    const x64sc = env("X64SC") ?? await which("x64sc");
    const xvfbRun = await which("xvfb-run");
    if (!dasm) {
        console.error("dasm not found in PATH (set DASM to its path); the compiler needs it to assemble");
        Deno.exit(2);
    }
    if (!x64sc) {
        console.error("x64sc not found in PATH (set X64SC to its path); install VICE to run the tests");
        Deno.exit(2);
    }

    const compileMode = env("CAZZ_TEST_COMPILE") ?? "inprocess";
    if (compileMode !== "inprocess" && compileMode !== "cli") {
        console.error(`invalid CAZZ_TEST_COMPILE "${compileMode}": expected "inprocess" or "cli"`);
        Deno.exit(2);
    }
    const pool = compileMode === "inprocess"
        ? new CompilePool(Math.min(jobs, selected.length), await readLibFiles())
        : null;
    const tools = { x64sc, xvfbRun, dasm, pool };

    // Worker pool over the selected cases. Each case keeps its own
    // temp directory and timeout; the compiler writes its .asm,
    // .prg and .sym next to the copied source in that directory,
    // so parallel compilations share nothing in the repository
    // working directory. Results are stored by index and printed
    // as soon as the contiguous prefix is complete, so output
    // order is the original case order, not completion order.
    const results: (CaseResult & { durationMs: number })[] = new Array(selected.length);
    let nextIndex = 0;
    let nextToPrint = 0;
    const printReady = () => {
        while (nextToPrint < selected.length && results[nextToPrint] !== undefined) {
            const result = results[nextToPrint++];
            if (result.ok) {
                console.log(`ok   ${result.name}  ${result.detail}`);
            } else {
                console.log(`FAIL ${result.name}\n  ${result.detail.replace(/\n/g, "\n  ")}`);
            }
        }
    };
    const worker = async () => {
        while (nextIndex < selected.length) {
            const index = nextIndex++;
            const testCase = selected[index];
            const started = performance.now();
            const result = testCase.allocReport
                ? await runAllocReport(testCase, pool)
                : testCase.benchmark
                ? await runBenchmark(testCase, tools)
                : await runCase(testCase, tools);
            results[index] = { ...result, durationMs: performance.now() - started };
            printReady();
        }
    };
    const wallStarted = performance.now();
    await Promise.all(
        Array.from({ length: Math.min(jobs, selected.length) }, () => worker()),
    );
    const wallSeconds = (performance.now() - wallStarted) / 1000;

    const failures = results.filter((r) => !r.ok).length;
    console.log(`\n${selected.length - failures}/${selected.length} passed`);
    if (!filter) {
        console.log(
            `${benchmarkCount} benchmark cases skipped; run with filter 'bench' or 'all'`,
        );
    }
    console.log(
        `wall time ${wallSeconds.toFixed(1)}s with ${Math.min(jobs, selected.length)} job(s), compile ${compileMode}`,
    );
    const slowest = [...results].sort((a, b) => b.durationMs - a.durationMs).slice(0, 5);
    console.log("slowest cases:");
    for (const result of slowest) {
        console.log(`  ${(result.durationMs / 1000).toFixed(2)}s  ${result.name}`);
    }
    pool?.close();
    Deno.exit(failures === 0 ? 0 : 1);
}

await main();
