// Compiler worker: one fresh worker per compilation.
//
// The Cazzillo compiler keeps mutable global state and executes macros
// at compile time, so the studio spawns a new worker for every Run and
// terminates it afterwards. That gives isolation between compilations,
// a hard timeout (the main thread terminates a hung worker), and no
// need to trust the compiler's state reset alone -- though
// compileCazzillo() resets state too.
//
// Message in:  { files: {"/main.cazz": "...", "/lib/core.cazz": "..."},
//                entry: "/main.cazz", zpRegisters: boolean,
//                target: "c64" | "vcs" | "vic20",
//                vic20Ram: layout name for vic20 }  (target defaults to "c64";
//                the VCS backend only exists as zp-registers, so
//                zpRegisters is forced on for it here as well as
//                in the page, whatever the caller asked)
// Messages out: { type: "progress", progress } zero or more times,
//               throttled, then exactly one result:
//               { type: "result", ok: true, asm, diagnostics, ms }
//            or { type: "result", ok: false, diagnostics, message, ms }
//
// Compilation runs at logLevel "quiet": the compiler's AST dumps,
// macro-expansion tracing and simulator step tracing are not even
// formatted (they used to be generated and then suppressed --
// 2,468 lines for the plasma demo). What the user sees instead is
// the phase/progress stream below plus diagnostics as data.

import { compileCazzillo, CazzilloCompileError } from "../../cazz.ts";

self.onmessage = async (event) => {
    const { files, entry, zpRegisters } = event.data;
    const target = event.data.target === "vcs" || event.data.target === "vic20" ? event.data.target : "c64";
    const started = performance.now();
    // Progress arrives synchronously from inside the compilation;
    // forwarding every callback would flood the main thread with
    // postMessages. Send phase changes immediately and counter
    // updates at most every 100 ms.
    let lastPhase = null;
    let lastSentAt = 0;
    // Per-phase wall time, reported with the result so ?debug=1 can
    // show where compilation time goes on a given browser/engine
    // (Firefox once compiled the pure plasma demo ~16x slower than
    // Chrome while assembling/loading matched; the phase split is
    // what makes that diagnosable from a pasted console log).
    const phaseMs = {};
    let phaseStartedAt = started;
    let currentPhase = null;
    const onProgress = (progress) => {
        const now = performance.now();
        if (progress.phase !== currentPhase) {
            if (currentPhase) {
                phaseMs[currentPhase] = (phaseMs[currentPhase] || 0) + (now - phaseStartedAt);
            }
            currentPhase = progress.phase;
            phaseStartedAt = now;
        }
        if (progress.phase !== lastPhase || now - lastSentAt >= 100) {
            lastPhase = progress.phase;
            lastSentAt = now;
            self.postMessage({ type: "progress", progress });
        }
    };
    try {
        const result = await compileCazzillo({
            files,
            entry,
            target,
            zpRegisters: target === "vcs" ? true : zpRegisters,
            vic20Ram: event.data.vic20Ram,
            logLevel: "quiet",
            onProgress,
        });
        if (currentPhase) {
            phaseMs[currentPhase] = (phaseMs[currentPhase] || 0) + (performance.now() - phaseStartedAt);
        }
        self.postMessage({
            type: "result",
            ok: true,
            phaseMs,
            asm: result.asm,
            diagnostics: result.diagnostics,
            ms: performance.now() - started,
        });
    } catch (e) {
        self.postMessage({
            type: "result",
            ok: false,
            diagnostics: e instanceof CazzilloCompileError ? e.diagnostics : [],
            message: String(e && e.message ? e.message : e),
            ms: performance.now() - started,
        });
    }
};
