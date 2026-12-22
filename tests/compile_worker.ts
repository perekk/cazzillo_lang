/// <reference lib="deno.worker" />
// Compile worker for tests/run_tests.ts: one Deno worker per job
// slot, each importing the compiler once and compiling cases
// in-process through compileCazzillo() instead of spawning
// `deno run cazz.ts` per case. The compiler keeps mutable global
// state, so a worker compiles one case at a time and
// compileCazzillo() resets that state on every call; parallel
// cases never share a worker, so isolation matches the old
// subprocess-per-case runner. A case that hangs the compiler
// (macro expansion loop) is stopped by the runner terminating
// and respawning this worker.
//
// Protocol: the runner sends { type: "init", files } once with
// the lib/*.cazz sources for the virtual filesystem, then one
// { type: "compile", id, entry, source, zpRegisters,
// allocReport } per case. Replies are { type: "ready" } and
// { type: "result", id, ok, asm?, allocReport?, diagnostics?,
// error? }; compile errors travel as diagnostics data, never as
// a stack trace.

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
            zpRegisters: msg.zpRegisters,
            allocReport: msg.allocReport,
            logLevel: "quiet",
        });
        self.postMessage({
            type: "result",
            id: msg.id,
            ok: true,
            asm: result.asm,
            allocReport: result.allocReport,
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
