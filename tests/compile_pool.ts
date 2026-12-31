// Shared in-process compile pool for the test harnesses
// (tests/run_tests.ts and tests/golden_corpus.ts).
//
// compileCazzillo() (cazz.ts) is not reentrant: it keeps mutable
// global state and captures console output for the duration of a
// call. Parallel compilations therefore run in separate Deno
// workers (tests/compile_worker.ts), one compilation at a time
// each, exactly the isolation the old subprocess-per-case runner
// had, minus the per-case Deno startup. The lib/*.cazz sources
// are read once and handed to each worker at spawn; a source
// travels per request and its asm comes back as text. A hung
// compile (macro expansion loop) is stopped by terminating and
// respawning its worker, and reported as a timeout outcome.

export type Diagnostic = {
    filename: string;
    row: number;
    col: number;
    message: string;
    warning: boolean;
};

export type CompileRequest = {
    entry: string;
    source: string;
    target?: "c64" | "vcs" | "vic20" | "linux" | "freebsd" | "amiga" | "sim";
    vic20Ram?: "unexpanded" | "3k" | "8k" | "16k" | "32k";
    // AmigaDOS command mode (compileCazzillo amigaDos):
    // target "amiga" only, sectioned HUNK asm instead of
    // the bare-metal image.
    amigaDos?: boolean;
    zpRegisters?: boolean;
    noInline?: boolean;
    zpPool?: string[];
    zpPoolParam?: string[];
    allocReport?: boolean;
    zpFallbackReport?: boolean;
    timeoutSeconds: number;
};

export type CompileOutcome = {
    ok: boolean;
    timedOut: boolean;
    // Failure detail text: formatted diagnostics, or an
    // internal-error message. Empty on success and on timeout.
    output: string;
    asm?: string;
    allocReport?: string;
    zpFallbackReport?: string;
    diagnostics?: Diagnostic[];
    // Internal compiler error message, when the failure was not
    // a diagnostic (a crash, not a rejected program).
    error?: string;
};

export function formatDiagnostics(diagnostics: Diagnostic[]): string {
    return diagnostics
        .map((d) => `${d.filename}:${d.row}:${d.col}: ${d.warning ? "WARNING" : "ERROR"}: ${d.message}`)
        .join("\n");
}

export class CompilePool {
    private slots: {
        worker: Worker;
        ready: Promise<void>;
        pending: ((outcome: CompileOutcome) => void) | null;
        timer: ReturnType<typeof setTimeout> | null;
        compiles: number;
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
                compiles: 0,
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
            // The worker heap grows across compilations
            // (retained snapshots and compiler state);
            // after a bounded run it is replaced so a
            // long corpus does not slow to a timeout
            // under memory pressure.
            if (++slot.compiles >= 40) {
                slot.compiles = 0;
                this.replace(slot);
            }
            settle({
                ok: msg.ok,
                timedOut: false,
                output: msg.error ?? formatDiagnostics(msg.diagnostics ?? []),
                asm: msg.asm,
                allocReport: msg.allocReport,
                zpFallbackReport: msg.zpFallbackReport,
                diagnostics: msg.diagnostics,
                error: msg.error,
            });
            this.release(slot);
        });
        worker.addEventListener("error", (event: ErrorEvent) => {
            // The worker itself crashed outside a compile's own
            // error handling: fail the pending compilation with
            // the message and replace the worker.
            event.preventDefault();
            const settle = slot.pending;
            slot.pending = null;
            if (slot.timer !== null) clearTimeout(slot.timer);
            slot.timer = null;
            this.replace(slot);
            settle?.({
                ok: false,
                timedOut: false,
                output: `compile worker error: ${event.message}`,
                error: `compile worker error: ${event.message}`,
            });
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
                // compilations get a clean compiler.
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
                target: request.target,
                vic20Ram: request.vic20Ram,
                amigaDos: request.amigaDos,
                zpRegisters: request.zpRegisters,
                noInline: request.noInline,
                zpPool: request.zpPool,
                zpPoolParam: request.zpPoolParam,
                allocReport: request.allocReport,
                zpFallbackReport: request.zpFallbackReport,
            });
        });
    }

    close() {
        for (const slot of this.slots) slot.worker.terminate();
    }
}

// Read lib/*.cazz once for the compile workers' virtual
// filesystem, keyed the way include "lib/..." resolves.
export async function readLibFiles(repoRoot: string): Promise<Record<string, string>> {
    const files: Record<string, string> = {};
    for await (const entry of Deno.readDir(`${repoRoot}/lib`)) {
        if (entry.isFile && entry.name.endsWith(".cazz")) {
            files[`/lib/${entry.name}`] = await Deno.readTextFile(`${repoRoot}/lib/${entry.name}`);
        }
    }
    return files;
}
