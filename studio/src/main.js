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
//
// dasm is loaded lazily on the first Run, never at import time: the
// npm package's dependency tree (path@0.12.7) reads Node globals such
// as process.platform while its modules initialise, and a static
// import once crashed this whole module before init() could run --
// the published page sat mute on "loading compiler info...". Lazy
// loading keeps init/editor alive whatever dasm does, and a load
// failure lands in the page console instead of killing the page.
// build.mjs also shims the missing process global so dasm itself
// works in the browser.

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

// Never a mute page: surface uncaught errors in the studio console.
window.addEventListener("error", (event) => {
    log("error: " + (event.message || "unknown"));
});
window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    log("error: " + (reason && reason.message ? reason.message : String(reason)));
});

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

let dasmPromise = null;
function loadDasm() {
    if (!dasmPromise) {
        dasmPromise = import("dasm").then((mod) => {
            // CommonJS __esModule interop differs between the raw
            // package and the esbuild bundle; accept every shape.
            const dasm = mod.default && mod.default.default ? mod.default.default
                : mod.default ? mod.default
                : mod;
            if (typeof dasm !== "function") {
                throw new Error("dasm module did not provide a callable assembler");
            }
            return dasm;
        });
        // A failed load may be transient (network, cache): let the
        // next Run retry instead of caching the rejection forever.
        dasmPromise.catch(() => { dasmPromise = null; });
    }
    return dasmPromise;
}

async function assemble(asmText) {
    const dasm = await loadDasm();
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

        const { result, ms, errorLines } = await assemble(compiled.asm);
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
init().catch((e) => {
    els.version.textContent = "init failed (see console)";
    log("init error: " + (e && e.message ? e.message : String(e)));
});
