// Compiler worker: reused across compilations.
//
// The page keeps one worker alive between Runs so its
// in-process .caxx library cache survives: a program
// whose include chain no prebuilt seed covers (an
// edited source including lib/sharp-real.cazz) builds
// its chain links once and hits them on the next Run
// instead of re-expanding the library every time.
// compileCazzillo() resets compiler state per
// compilation; a timeout or worker error terminates
// the worker and the next Run spawns a fresh one, so
// a hung or crashed worker is never reused.
//
// Message in:  { files: {"/main.cazz": "...", "/lib/core.cazz": "..."},
//                entry: "/main.cazz", allowSelfmod: boolean,
//                target: "c64" | "vcs" | "vic20" | "amiga" | "sharp",
//                vic20Ram: layout name for vic20,
//                amigaDos: boolean (amiga target only: emit an
//                AmigaDOS HUNK command instead of the bare-metal
//                ADF), dosCommand/dosArgs: the command name and
//                argument line the DOS ADF startup-sequence runs,
//                caxxSeed: prebuilt .caxx snapshot texts the
//                page fetched from the build's caxx/ files
//                (see build.mjs), seeding the compiler's
//                library cache so a fresh worker's first
//                compilation hits instead of re-parsing the
//                libraries; exportCaxx: build-time only,
//                return the snapshot texts this compilation
//                built or used so the build can ship them }
//                (target defaults to "c64"; zp registers are
//                not a caller choice any more: C64, VIC-20
//                and VCS always compile with zp here,
//                whatever the caller asked, and the Amiga
//                and Sharp backends have no zp mode.
//                allowSelfmod is the visible Studio
//                checkbox: off unless the user, or the
//                catalog entry they loaded, turned it on)
// Messages out: { type: "progress", progress } zero or more times,
//               throttled, then exactly one result:
//               { type: "result", ok: true, asm, diagnostics, ms }
//               (the amiga target also carries adf: the bootable
//               880K image, assembled here because the browser
//               has no vasmm68k_mot -- see m68k-assembler.js;
//               amigaDos mode carries hunk, the relocatable
//               command executable, plus adf, a DOS disk whose
//               startup-sequence runs it in the Shell)
//            or { type: "result", ok: false, diagnostics, message, ms }
//
// Compilation runs at logLevel "quiet": the compiler's AST dumps,
// macro-expansion tracing and simulator step tracing are not even
// formatted (they used to be generated and then suppressed --
// 2,468 lines for the plasma demo). What the user sees instead is
// the phase/progress stream below plus diagnostics as data.

import { compileCazzillo, CazzilloCompileError } from "../../cazz.ts";

// Hash of the compiler sources this bundle was built
// from, stamped in by build.mjs (esbuild define). The
// prebuilt .caxx snapshots shipped next to the page
// carry the same hash in their headers; the compiler
// validates it on every load, so a stale snapshot file
// served beside a newer bundle misses and the library
// is parsed instead of a stale snapshot being served.
// Unbundled (no define) it is undefined and the cache
// is in-process only, as before.
/* global __CAZZ_COMPILER_HASH__ */
const compilerHash = typeof __CAZZ_COMPILER_HASH__ !== "undefined"
    ? __CAZZ_COMPILER_HASH__ : undefined;
import { parseAmigaHunk, wrapAmigaAdf, wrapAmigaDosAdf } from "../../src/m68k.ts";
import { assembleM68k, assembleM68kHunk } from "./m68k-assembler.js";

self.onmessage = async (event) => {
    const { files, entry } = event.data;
    const target = event.data.target === "vcs" || event.data.target === "vic20" ||
        event.data.target === "amiga" || event.data.target === "sharp"
        ? event.data.target : "c64";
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
        // Counter-bearing updates (tokens, nodesTotal) always go
        // out: throttling them away when a cache hit makes
        // tokenizing fast would lose the real counts entirely.
        // A fileDone event always goes out too: it becomes a
        // permanent console line with the file's final macro
        // count and expansion time, and there is one per file.
        if (progress.phase !== lastPhase || progress.tokens !== undefined
            || progress.nodesTotal !== undefined || progress.fileDone
            || now - lastSentAt >= 100) {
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
            zpRegisters: target === "c64" || target === "vic20" ||
                target === "vcs",
            allowSelfmod: event.data.allowSelfmod === true,
            vic20Ram: event.data.vic20Ram,
            sharpRom: target === "sharp" ? event.data.sharpRom : undefined,
            compact: target === "sharp" && event.data.compact === true,
            amigaDos: target === "amiga" && event.data.amigaDos === true,
            caxxSeed: Array.isArray(event.data.caxxSeed)
                ? event.data.caxxSeed : undefined,
            caxxCompilerHash: compilerHash,
            caxxExport: event.data.exportCaxx === true,
            logLevel: "quiet",
            onProgress,
        });
        if (currentPhase) {
            phaseMs[currentPhase] = (phaseMs[currentPhase] || 0) + (performance.now() - phaseStartedAt);
        }
        // Amiga: assemble the m68k output and wrap it into
        // the bootable ADF here, in the worker, so the main
        // thread only ever handles the finished image. An
        // assembly failure (hand-written asm outside the
        // assembler's subset) is a result error like a
        // compile failure, with the .asm still attached.
        let adf = null;
        let hunk = null;
        let assembleMs = null;
        if (target === "amiga") {
            const assembleStarted = performance.now();
            try {
                if (event.data.amigaDos === true) {
                    // AmigaDOS command: assemble the sections
                    // to a relocatable HUNK, validate it with
                    // the compiler's own HUNK parser, and wrap
                    // it in a DOS ADF whose startup-sequence
                    // runs it from C: and echoes the return
                    // code -- the CLI --amiga-dos run shape.
                    hunk = assembleM68kHunk(result.asm).hunk;
                    parseAmigaHunk(hunk);
                    const command = /^[A-Za-z0-9_.-]{1,30}$/
                        .test(event.data.dosCommand || "")
                        ? event.data.dosCommand : "cazzillo";
                    const args = typeof event.data.dosArgs === "string"
                        ? event.data.dosArgs.replace(/[^\w .-]/g, "") : "";
                    const startup = new TextEncoder().encode(
                        `${command}${args ? " " + args : ""}\n` +
                        `echo "RC=$RC"\n`);
                    adf = wrapAmigaDosAdf([
                        { path: `C/${command}`, data: hunk },
                        { path: "S/startup-sequence", data: startup },
                    ]);
                } else {
                    const { image } = assembleM68k(result.asm);
                    adf = wrapAmigaAdf(image);
                }
            } catch (e) {
                self.postMessage({
                    type: "result",
                    ok: false,
                    phaseMs,
                    asm: result.asm,
                    diagnostics: result.diagnostics,
                    message: String(e && e.message ? e.message : e),
                    ms: performance.now() - started,
                });
                return;
            }
            assembleMs = performance.now() - assembleStarted;
        }
        self.postMessage({
            type: "result",
            ok: true,
            phaseMs,
            asm: result.asm,
            adf,
            hunk,
            // Sharp: the flat LH5801 binary at its origin,
            // assembled by the compiler's internal assembler.
            binary: result.binary || null,
            sharpOrigin: result.sharpOrigin,
            sharpBytes: result.sharpBytes,
            sharpFree: result.sharpFree,
            assembleMs,
            diagnostics: result.diagnostics,
            // How the .caxx library cache served this
            // compilation ("hit" = a prebuilt snapshot
            // was used), plus the snapshot texts when
            // the build asked to harvest them.
            caxx: result.caxx,
            caxxSnapshots: result.caxxSnapshots,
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
