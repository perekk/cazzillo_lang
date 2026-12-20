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
//                entry: "/main.cazz", zpRegisters: boolean }
// Message out: { ok: true, asm, diagnostics, logLines, ms }
//           or { ok: false, diagnostics, message, logLines, ms }

import { compileCazzillo, CazzilloCompileError } from "../../cazz.ts";

self.onmessage = async (event) => {
    const { files, entry, zpRegisters } = event.data;
    let logLines = 0;
    const started = performance.now();
    try {
        const result = await compileCazzillo({
            files,
            entry,
            target: "c64",
            zpRegisters,
            // The engine's debug tracing is counted, not forwarded:
            // thousands of lines per compile would swamp the console.
            onLog: () => { logLines++; },
        });
        self.postMessage({
            ok: true,
            asm: result.asm,
            diagnostics: result.diagnostics,
            logLines,
            ms: performance.now() - started,
        });
    } catch (e) {
        self.postMessage({
            ok: false,
            diagnostics: e instanceof CazzilloCompileError ? e.diagnostics : [],
            message: String(e && e.message ? e.message : e),
            logLines,
            ms: performance.now() - started,
        });
    }
};
