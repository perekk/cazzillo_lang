// Cazzillo Studio spike -- main thread.
//
// Pipeline on Run:
//   textarea source
//     -> fresh Web Worker running the Cazzillo compiler (cazz.ts)
//        over a virtual filesystem (project file + lib/*.cazz)
//     -> dasm assembly text
//     -> dasm (Emscripten build, npm package "dasm") in this thread
//     -> .prg bytes
//     -> Blob URL loaded into the EmulatorJS (VICE x64sc) iframe.
// A second Run repeats the whole pipeline and resets the iframe src,
// so the new program starts without a page refresh.

import dasm from "dasm";

const COMPILE_TIMEOUT_MS = 30000;

const els = {
    source: document.getElementById("source"),
    run: document.getElementById("run"),
    zp: document.getElementById("zp"),
    console: document.getElementById("console"),
    asm: document.getElementById("asm"),
    emulator: document.getElementById("emulator"),
    download: document.getElementById("download"),
    version: document.getElementById("version"),
};

let vfs = null; // { files: {"/lib/core.cazz": "..."}, example: "...", commit, branch }
let lastPrgUrl = null;
let runCount = 0;

function log(line) {
    els.console.textContent += line + "\n";
    els.console.scrollTop = els.console.scrollHeight;
}

function compileInWorker(files, zpRegisters) {
    return new Promise((resolve, reject) => {
        const worker = new Worker("compiler-worker.js", { type: "module" });
        const timer = setTimeout(() => {
            worker.terminate();
            reject(new Error(`compilation timed out after ${COMPILE_TIMEOUT_MS} ms (worker terminated)`));
        }, COMPILE_TIMEOUT_MS);
        worker.onmessage = (event) => {
            clearTimeout(timer);
            worker.terminate();
            resolve(event.data);
        };
        worker.onerror = (event) => {
            clearTimeout(timer);
            worker.terminate();
            reject(new Error("compiler worker error: " + (event.message || "unknown")));
        };
        worker.postMessage({ files, entry: "/main.cazz", zpRegisters });
    });
}

function assemble(asmText) {
    const started = performance.now();
    // quick: true is required -- the wrapper's list-file parser crashes
    // on our assembly (addresses it cannot parse). We only need the
    // binary and the error output.
    const result = dasm(asmText, { format: 1, quick: true });
    const ms = performance.now() - started;
    // result.success is not trustworthy: the wrapper reports success
    // even when dasm printed errors and aborted. Scan the output.
    const errorLines = result.output.filter((line) => /error/i.test(line));
    return { result, ms, errorLines };
}

async function run() {
    if (!vfs) return;
    runCount++;
    els.run.disabled = true;
    const zpRegisters = els.zp.checked;
    log(`--- run #${runCount} (zp-registers ${zpRegisters ? "on" : "off"}) ---`);
    try {
        const files = { ...vfs.files, "/main.cazz": els.source.value };
        const compiled = await compileInWorker(files, zpRegisters);
        for (const d of compiled.diagnostics) {
            log(`${d.filename}:${d.row}:${d.col}: ${d.warning ? "warning" : "error"}: ${d.message}`);
        }
        if (!compiled.ok) {
            log(`compile failed in ${compiled.ms.toFixed(0)} ms: ${compiled.message}`);
            return;
        }
        log(`cazzillo -> asm: ${compiled.ms.toFixed(0)} ms, ${compiled.asm.length} bytes asm, ${compiled.logLines} debug log lines suppressed`);
        els.asm.textContent = compiled.asm;

        const { result, ms, errorLines } = assemble(compiled.asm);
        if (errorLines.length > 0 || !result.data || result.data.length === 0) {
            log(`dasm failed in ${ms.toFixed(0)} ms:`);
            for (const line of errorLines.slice(0, 20)) log("  " + line);
            return;
        }
        log(`dasm -> prg: ${ms.toFixed(0)} ms, ${result.data.length} bytes prg`);

        if (lastPrgUrl) URL.revokeObjectURL(lastPrgUrl);
        const blob = new Blob([result.data], { type: "application/octet-stream" });
        lastPrgUrl = URL.createObjectURL(blob);
        els.download.href = lastPrgUrl;
        els.download.hidden = false;

        // Resetting the iframe src restarts the emulator with the new
        // program; the studio page itself is not refreshed.
        els.emulator.src = "emulator.html?prg=" + encodeURIComponent(lastPrgUrl);
        log("prg loaded into emulator (click the screen for keyboard/audio)");
    } catch (e) {
        log("error: " + (e && e.message ? e.message : String(e)));
    } finally {
        els.run.disabled = false;
    }
}

async function init() {
    const response = await fetch("vfs.json");
    vfs = await response.json();
    els.source.value = vfs.example;
    els.version.textContent =
        `compiler: ${vfs.branch} @ ${vfs.commit} (experimental channel)`;
    log("studio ready. Edit the source and press Run.");
    // Exposed for the headless end-to-end check.
    window.__studio = { run, els, get runCount() { return runCount; } };
}

els.run.addEventListener("click", run);
init().catch((e) => log("init error: " + e.message));
