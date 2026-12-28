/// <reference lib="deno.worker" />
// Compile worker for the test harnesses (tests/run_tests.ts and
// tests/golden_corpus.ts, through tests/compile_pool.ts): one
// Deno worker per job slot, each importing the compiler once and
// compiling in-process through compileCazzillo() instead of
// spawning `deno run cazz.ts` per case. The compiler keeps
// mutable global state, so a worker compiles one case at a time
// and compileCazzillo() resets that state on every call;
// parallel cases never share a worker, so isolation matches the
// old subprocess-per-case runner. A case that hangs the compiler
// (macro expansion loop) is stopped by the pool terminating and
// respawning this worker.
//
// The .caxx library cache is shared on disk between
// workers (caxxDisk): the first worker to compile a
// library prefix stores its parsed snapshot under .caxx/
// and the others load it, validated against the virtual
// library sources by hash. Writes are atomic and a
// read-only working directory only costs the sharing,
// never a failure.
//
// Protocol: the pool sends { type: "init", files } once with
// the lib/*.cazz sources for the virtual filesystem, then one
// { type: "compile", id, entry, source, target?, zpRegisters?,
// vic20Ram?, amigaDos?, noInline?, zpPool?, zpPoolParam?,
// allocReport?, zpFallbackReport? } per compilation. Replies are
// { type: "ready" } and { type: "result", id, ok, asm?,
// allocReport?, zpFallbackReport?, diagnostics?, error? };
// compile errors travel as diagnostics data, never as a stack
// trace.

import { CazzilloCompileError, compileCazzillo } from "../cazz.ts";

let libFiles: Record<string, string> = {};

self.onmessage = async (event: MessageEvent) => {
    const msg = event.data;
    if (msg.type === "init") {
        libFiles = msg.files;
        self.postMessage({ type: "ready" });
        return;
    }
    if (msg.type !== "compile") return;
    try {
        const result = await compileCazzillo({
            files: { ...libFiles, [msg.entry]: msg.source },
            entry: msg.entry,
            target: msg.target,
            vic20Ram: msg.vic20Ram,
            amigaDos: msg.amigaDos,
            zpRegisters: msg.zpRegisters,
            noInline: msg.noInline,
            zpPool: msg.zpPool,
            zpPoolParam: msg.zpPoolParam,
            allocReport: msg.allocReport,
            zpFallbackReport: msg.zpFallbackReport,
            caxxDisk: true,
            logLevel: "quiet",
        });
        self.postMessage({
            type: "result",
            id: msg.id,
            ok: true,
            asm: result.asm,
            allocReport: result.allocReport,
            zpFallbackReport: result.zpFallbackReport,
            diagnostics: result.diagnostics,
        });
    } catch (e) {
        if (e instanceof CazzilloCompileError) {
            self.postMessage({ type: "result", id: msg.id, ok: false, diagnostics: e.diagnostics });
        } else {
            // Internal compiler error: report the message only.
            // The CLI would print a stack trace here; a test
            // failure detail is not the place for one, and the
            // case name plus message identify the problem.
            self.postMessage({
                type: "result",
                id: msg.id,
                ok: false,
                error: e instanceof Error ? `${e.name}: ${e.message}` : String(e),
            });
        }
    }
};
