// Cazzillo Studio -- main thread.
//
// Pipeline on Run:
//   editor source
//     -> fresh Web Worker running the Cazzillo compiler (cazz.ts)
//        over a virtual filesystem (project file + lib/*.cazz)
//     -> dasm assembly text
//     -> dasm (Emscripten build, npm package "dasm") in this thread
//     -> .prg bytes
//     -> Blob URL loaded into the EmulatorJS (VICE x64sc) iframe.
// A second Run repeats the whole pipeline and resets the iframe src,
// so the new program starts without a page refresh.
//
// Robustness rules learned from the first published page:
// - dasm is loaded lazily on the first Run, never at import time: the
//   npm package's dependency tree (path@0.12.7) reads Node globals
//   such as process.platform while its modules initialise, and a
//   static import once crashed this whole module before init() could
//   run -- the published page sat mute on "loading compiler info...".
//   build.mjs also shims the missing process global so dasm itself
//   works in the browser.
// - CodeMirror is likewise a separate dynamically imported chunk
//   (dist/editor.js). If it fails to load or mount, the plain
//   textarea fallback stays visible and usable, and the failure is
//   reported in the page console. Init, menus and Run never depend
//   on the fancy editor.

const COMPILE_TIMEOUT_MS = 30000;

const els = {
    editor: document.getElementById("editor"),
    source: document.getElementById("source"),
    run: document.getElementById("run"),
    zp: document.getElementById("zp"),
    console: document.getElementById("console"),
    asm: document.getElementById("asm"),
    emulator: document.getElementById("emulator"),
    emulatorStatus: document.getElementById("emulator-status"),
    download: document.getElementById("download"),
    downloadAsm: document.getElementById("download-asm"),
    version: document.getElementById("version"),
    demoMenu: document.getElementById("demo-menu"),
    exampleMenu: document.getElementById("example-menu"),
    current: document.getElementById("current"),
};

let vfs = null; // { files: {"/lib/core.cazz": "..."}, example, startupId, commit, branch }
let catalog = []; // curated demos/examples from examples.json, sources embedded
let editor = null; // CodeMirror adapter from editor.js, or null for textarea fallback
let currentEntry = null; // catalog entry currently loaded, if any
let loadedSource = ""; // source as loaded, for unsaved-changes detection
let lastPrgUrl = null;
let lastAsmUrl = null;
let runCount = 0;

function log(line) {
    clearStatusLine();
    els.console.textContent += line + "\n";
    els.console.scrollTop = els.console.scrollHeight;
}

// One live status line at the end of the console, updated in place
// while a phase runs (compiling with its progress counters,
// assembling, loading the program) and replaced by the phase's
// permanent result line when it finishes. Without it a Run is a
// silent wait and every phase feels slow.
let statusLineStart = -1;
function logStatus(line) {
    if (statusLineStart >= 0) {
        els.console.textContent = els.console.textContent.slice(0, statusLineStart);
    }
    statusLineStart = els.console.textContent.length;
    els.console.textContent += line + "\n";
    els.console.scrollTop = els.console.scrollHeight;
}
function clearStatusLine() {
    if (statusLineStart >= 0) {
        els.console.textContent = els.console.textContent.slice(0, statusLineStart);
        statusLineStart = -1;
    }
}

function describeProgress(progress) {
    switch (progress.phase) {
        case "tokenizing":
            return "compiling: tokenizing...";
        case "parsing": {
            const parts = [];
            if (progress.tokens !== undefined) parts.push(`${progress.tokens} tokens`);
            if (progress.macrosExpanded) parts.push(`${progress.macrosExpanded} macro expansions`);
            return `compiling: parsing and expanding macros${parts.length ? ` (${parts.join(", ")})` : ""}...`;
        }
        case "checking":
            return `compiling: checking${progress.macrosExpanded ? ` (${progress.macrosExpanded} macro expansions)` : ""}...`;
        case "generating":
            return progress.nodesTotal
                ? `compiling: generating code (${progress.nodesCompiled}/${progress.nodesTotal} nodes)...`
                : "compiling: generating code...";
        case "optimizing":
            return "compiling: optimizing assembly...";
        default:
            return "compiling...";
    }
}

// Never a mute page: surface uncaught errors in the studio console.
window.addEventListener("error", (event) => {
    log("error: " + (event.message || "unknown"));
});
window.addEventListener("unhandledrejection", (event) => {
    const reason = event.reason;
    log("error: " + (reason && reason.message ? reason.message : String(reason)));
});

function getSource() {
    return editor ? editor.getValue() : els.source.value;
}

function setSource(value) {
    els.source.value = value;
    if (editor) editor.setValue(value);
}

function clearDiagnostics() {
    if (editor) editor.clearDiagnostics();
}

function showDiagnostics(diagnostics) {
    if (!editor) return;
    // Only the edited file gets gutter markers; diagnostics pointing
    // into lib/ or macro definitions stay in the console log, where
    // their full filename:row:col is already printed.
    const own = diagnostics.filter((d) => d.filename === "/main.cazz");
    editor.setDiagnostics(own);
}

function compileInWorker(files, zpRegisters, onProgress) {
    return new Promise((resolve, reject) => {
        const worker = new Worker("compiler-worker.js", { type: "module" });
        const timer = setTimeout(() => {
            worker.terminate();
            reject(new Error(`compilation timed out after ${COMPILE_TIMEOUT_MS} ms (worker terminated)`));
        }, COMPILE_TIMEOUT_MS);
        worker.onmessage = (event) => {
            if (event.data && event.data.type === "progress") {
                if (onProgress) onProgress(event.data.progress);
                return;
            }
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

function downloadName(extension) {
    const base = currentEntry ? currentEntry.id : "cazzillo";
    return `${base}.${extension}`;
}

function setDownload(link, previousUrl, blob, filename) {
    if (previousUrl) URL.revokeObjectURL(previousUrl);
    const url = URL.createObjectURL(blob);
    link.href = url;
    link.download = filename;
    link.hidden = false;
    return url;
}

// Emulator start notification: emulator.html forwards the
// EmulatorJS ready/start callbacks to this page, so the loading
// phase ends when the program actually runs, not when the iframe
// src is set. If the callback never arrives (CDN hiccup, browser
// blocking autoplay until a click), the overlay and status line
// say so instead of hanging forever.
let emulatorStartedAt = 0;
let emulatorLoadTimer = null;
let runStartedAt = 0;
window.addEventListener("message", (event) => {
    if (!event.data || event.source !== els.emulator.contentWindow) return;
    if (event.data.type === "cazzillo-emulator-started") {
        if (emulatorLoadTimer) {
            clearTimeout(emulatorLoadTimer);
            emulatorLoadTimer = null;
        }
        els.emulatorStatus.hidden = true;
        const loadMs = emulatorStartedAt ? performance.now() - emulatorStartedAt : 0;
        const totalMs = runStartedAt ? performance.now() - runStartedAt : 0;
        log(`program running (loaded in ${loadMs.toFixed(0)} ms, ` +
            `${totalMs.toFixed(0)} ms from Run; click the screen for keyboard/audio)`);
    }
});

async function run() {
    if (!vfs) return;
    runCount++;
    els.run.disabled = true;
    clearDiagnostics();
    const zpRegisters = els.zp.checked;
    runStartedAt = performance.now();
    log(`--- run #${runCount} (zp-registers ${zpRegisters ? "on" : "off"}) ---`);
    try {
        logStatus("compiling...");
        const files = { ...vfs.files, "/main.cazz": getSource() };
        const compiled = await compileInWorker(files, zpRegisters, (progress) => {
            logStatus(describeProgress(progress));
        });
        for (const d of compiled.diagnostics) {
            log(`${d.filename}:${d.row}:${d.col}: ${d.warning ? "warning" : "error"}: ${d.message}`);
        }
        showDiagnostics(compiled.diagnostics);
        if (!compiled.ok) {
            log(`compilation failed in ${compiled.ms.toFixed(0)} ms: ${compiled.message}`);
            return;
        }
        log(`compiled in ${compiled.ms.toFixed(0)} ms (${compiled.asm.length} bytes of assembly)`);
        els.asm.textContent = compiled.asm;
        lastAsmUrl = setDownload(
            els.downloadAsm, lastAsmUrl,
            new Blob([compiled.asm], { type: "text/plain" }),
            downloadName("asm"),
        );

        logStatus("assembling with dasm...");
        const { result, ms, errorLines } = await assemble(compiled.asm);
        if (errorLines.length > 0 || !result.data || result.data.length === 0) {
            log(`assembly failed in ${ms.toFixed(0)} ms:`);
            for (const line of errorLines.slice(0, 20)) log("  " + line);
            return;
        }
        log(`assembled in ${ms.toFixed(0)} ms (${result.data.length} bytes .prg)`);

        lastPrgUrl = setDownload(
            els.download, lastPrgUrl,
            new Blob([result.data], { type: "application/octet-stream" }),
            downloadName("prg"),
        );

        // Resetting the iframe src restarts the emulator with the
        // new program; the studio page itself is not refreshed.
        // EmulatorJS has no documented API to swap the loaded
        // program in a running instance (its restart only restarts
        // the same program), so the iframe reload stays -- but the
        // core is cached after decompression and our overlay says
        // "loading program" while EmulatorJS decompresses.
        logStatus("loading program into the emulator...");
        els.emulatorStatus.textContent = "Loading program...";
        els.emulatorStatus.hidden = false;
        emulatorStartedAt = performance.now();
        if (emulatorLoadTimer) clearTimeout(emulatorLoadTimer);
        emulatorLoadTimer = setTimeout(() => {
            emulatorLoadTimer = null;
            els.emulatorStatus.hidden = true;
            log("the emulator is taking a while to start; " +
                "click the screen to give it focus/audio");
        }, 20000);
        els.emulator.src = "emulator.html?prg=" + encodeURIComponent(lastPrgUrl);
    } catch (e) {
        els.emulatorStatus.hidden = true;
        log("error: " + (e && e.message ? e.message : String(e)));
    } finally {
        els.run.disabled = false;
    }
}

function loadEntry(entry, { announce = true } = {}) {
    currentEntry = entry;
    loadedSource = entry.source;
    setSource(entry.source);
    els.zp.checked = entry.zpRegisters;
    els.current.textContent = `${entry.kind === "demo" ? "Demo" : "Example"}: ${entry.title} (${entry.file})`;
    els.demoMenu.value = entry.kind === "demo" ? entry.id : "";
    els.exampleMenu.value = entry.kind === "example" ? entry.id : "";
    clearDiagnostics();
    if (announce) {
        log(`loaded ${entry.kind} "${entry.title}" from examples/${entry.file} ` +
            `(zp-registers ${entry.zpRegisters ? "on" : "off"}); press Run`);
    }
}

function onMenuChange(menu) {
    const entry = catalog.find((e) => e.id === menu.value);
    if (!entry) return;
    if (getSource() !== loadedSource &&
        typeof confirm === "function" &&
        !confirm("The editor has unsaved changes. Replace them with the selected program?")) {
        // Restore the menus to the program still in the editor.
        if (currentEntry) {
            els.demoMenu.value = currentEntry.kind === "demo" ? currentEntry.id : "";
            els.exampleMenu.value = currentEntry.kind === "example" ? currentEntry.id : "";
        } else {
            menu.value = "";
        }
        return;
    }
    // Loading never auto-runs, demos included: Run is one click and
    // the user may want to read or edit first.
    loadEntry(entry);
}

function populateMenus() {
    for (const entry of catalog) {
        const option = document.createElement("option");
        option.value = entry.id;
        option.textContent = entry.title;
        (entry.kind === "demo" ? els.demoMenu : els.exampleMenu).appendChild(option);
    }
}

async function mountEditor() {
    try {
        const mod = await import("./editor.js");
        editor = mod.createEditor(els.editor, getSource(), {
            onRun: () => { run(); },
            onChange: () => { els.source.value = editor.getValue(); },
        });
        els.source.hidden = true;
        log("CodeMirror editor ready (Ctrl/Cmd+Enter runs).");
    } catch (e) {
        editor = null;
        els.source.hidden = false;
        log("editor failed to load, using plain textarea: " +
            (e && e.message ? e.message : String(e)));
    }
}

async function init() {
    const [vfsResponse, catalogResponse] = await Promise.all([
        fetch("vfs.json"),
        fetch("examples.json"),
    ]);
    vfs = await vfsResponse.json();
    const catalogData = await catalogResponse.json();
    catalog = catalogData.entries;
    populateMenus();

    const startup = catalog.find((e) => e.id === vfs.startupId) || catalog[0];
    if (startup) {
        loadEntry(startup, { announce: false });
    } else {
        loadedSource = vfs.example;
        setSource(vfs.example);
    }
    els.version.textContent =
        `compiler: ${vfs.branch} @ ${vfs.commit} (experimental channel)`;
    log("studio ready. Edit the source and press Run.");
    // Exposed for the headless end-to-end check.
    window.__studio = {
        run,
        els,
        loadEntry,
        getSource,
        get catalog() { return catalog; },
        get currentEntry() { return currentEntry; },
        get editor() { return editor; },
        get runCount() { return runCount; },
    };
    await mountEditor();
}

els.run.addEventListener("click", run);
els.demoMenu.addEventListener("change", () => onMenuChange(els.demoMenu));
els.exampleMenu.addEventListener("change", () => onMenuChange(els.exampleMenu));
// Ctrl/Cmd+Enter also works from the textarea fallback.
els.source.addEventListener("keydown", (event) => {
    if ((event.ctrlKey || event.metaKey) && event.key === "Enter") {
        event.preventDefault();
        run();
    }
});
init().catch((e) => {
    els.version.textContent = "init failed (see console)";
    log("init error: " + (e && e.message ? e.message : String(e)));
});
