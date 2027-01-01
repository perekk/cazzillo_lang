// Cazzillo Studio -- main thread.
//
// Pipeline on Run:
//   editor source
//     -> reused Web Worker running the Cazzillo compiler (cazz.ts)
//        over a virtual filesystem (project file + lib/*.cazz),
//        for the selected target ("c64", "vcs", "vic20" or
//        "amiga"; the Amiga worker also assembles the m68k
//        output and wraps the bootable .adf, see
//        m68k-assembler.js)
//     -> dasm assembly text
//     -> dasm (Emscripten build, npm package "dasm") in this thread
//     -> .prg bytes (C64, dasm format 1) or a raw 4 KB .bin ROM
//        (Atari VCS, dasm format 3)
//     -> loaded into the EmulatorJS iframe: VICE x64sc for the
//        C64 (prewarmed, fast in-place load below), Stella 2014
//        for the VCS (emulator-vcs.html, plain iframe reload per
//        Run -- a cartridge ROM needs no autostart or injection,
//        and that path is declared experimental in the page).
// The emulator is prewarmed at page open with a tiny idle program
// (desktop only; see IS_IOS below): emulator.html captures a
// clean BASIC-READY machine snapshot and pauses, so a Run loads
// by direct RAM injection into that snapshot -- no VICE autostart
// (~154 frames, ~1.6 s warm even with warp/fast-forward), no
// iframe reload. Fallbacks: autostart restart inside the live
// instance, then resetting the iframe src with a fresh Blob URL,
// which restarts the machine from scratch without a page refresh.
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
// ?debug=1 in the studio URL logs the fast-load timing breakdown
// (filesystem write, restart call, first frame, RAM verification)
// that emulator.html measures on every load.
const DEBUG = typeof location !== "undefined" &&
    /[?&]debug=1\b/.test(location.search || "");
// iOS Safari kills tabs/workers under memory pressure far sooner
// than desktop browsers. The compiler heap itself is small
// (~16 MB measured for the plasma demo, zp or not); the peak is
// the whole tab: CodeMirror + dasm + a resident VICE core. So on
// iOS the emulator is not prewarmed -- the core loads on the
// first Run, after the compiler worker has been terminated.
const IS_IOS = typeof navigator !== "undefined" &&
    (/iP(hone|ad|od)/.test(navigator.userAgent || "") ||
     (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

const els = {
    editor: document.getElementById("editor"),
    source: document.getElementById("source"),
    run: document.getElementById("run"),
    allowSelfmod: document.getElementById("allow-selfmod"),
    target: document.getElementById("target"),
    vic20Ram: document.getElementById("vic20-ram"),
    vic20RamLabel: document.getElementById("vic20-ram-label"),
    amigaMode: document.getElementById("amiga-mode"),
    amigaModeLabel: document.getElementById("amiga-mode-label"),
    sharpRom: document.getElementById("sharp-rom"),
    sharpRomLabel: document.getElementById("sharp-rom-label"),
    sharpCompact: document.getElementById("sharp-compact"),
    sharpCompactLabel: document.getElementById("sharp-compact-label"),
    console: document.getElementById("console"),
    asm: document.getElementById("asm"),
    emulator: document.getElementById("emulator"),
    emulatorPc1500: document.getElementById("emulator-pc1500"),
    emulatorStatus: document.getElementById("emulator-status"),
    download: document.getElementById("download"),
    downloadAsm: document.getElementById("download-asm"),
    downloadHunk: document.getElementById("download-hunk"),
    version: document.getElementById("version"),
    demoMenu: document.getElementById("demo-menu"),
    exampleMenu: document.getElementById("example-menu"),
    current: document.getElementById("current"),
    layout: document.getElementById("layout"),
    divider: document.getElementById("divider"),
    toggleEmulator: document.getElementById("toggle-emulator"),
};

// Resizable layout: draggable divider between editor and emulator
// plus a collapsible emulator panel for programming sessions where
// the emulator only takes space. Both are pure CSS/DOM state --
// collapsing never removes the iframe or touches its src, so the
// running program survives (its frame loop may pause while hidden
// and resumes on restore). Width and collapsed state persist in
// localStorage; storage failures (private mode) are non-fatal.
const LAYOUT_STORAGE_KEY = "cazzillo-studio-layout";
let editorPercent = 55;
let emulatorCollapsed = false;

function persistLayout() {
    try {
        localStorage.setItem(LAYOUT_STORAGE_KEY, JSON.stringify({
            editorPercent,
            emulatorCollapsed,
        }));
    } catch (e) { /* layout persistence is best-effort */ }
}

function applyLayout() {
    els.layout.style.setProperty("--editor-width", editorPercent + "%");
    document.body.classList.toggle("emulator-collapsed", emulatorCollapsed);
    els.toggleEmulator.textContent = emulatorCollapsed ? "Show emulator" : "Hide emulator";
    els.toggleEmulator.setAttribute("aria-expanded", emulatorCollapsed ? "false" : "true");
    if (editor && typeof editor.refresh === "function") editor.refresh();
}

function setEditorPercent(percent) {
    editorPercent = Math.min(80, Math.max(25, Math.round(percent)));
    applyLayout();
    persistLayout();
}

function setEmulatorCollapsed(collapsed) {
    emulatorCollapsed = collapsed;
    applyLayout();
    persistLayout();
}

function restoreLayout() {
    try {
        const saved = JSON.parse(localStorage.getItem(LAYOUT_STORAGE_KEY) || "null");
        if (saved) {
            if (typeof saved.editorPercent === "number") {
                editorPercent = Math.min(80, Math.max(25, saved.editorPercent));
            }
            emulatorCollapsed = saved.emulatorCollapsed === true;
        }
    } catch (e) { /* fall back to defaults */ }
    applyLayout();
}

let vfs = null; // { files: {"/lib/core.cazz": "..."}, example, startupId, commit, branch }
let catalog = []; // curated demos/examples from examples.json, sources embedded
let editor = null; // CodeMirror adapter from editor.js, or null for textarea fallback
let currentEntry = null; // catalog entry currently loaded, if any
// Prebuilt .caxx library snapshots shipped by the build
// (dist/caxx/, listed per catalog entry in examples.json):
// fetched once per file, cached as text, and seeded into
// the compiler worker so the first Run of a demo
// hits the parsed-library snapshot instead of re-parsing
// the libraries. A failed fetch seeds nothing and the
// compilation parses as before; the compiler validates
// every snapshot header (compiler hash, target, options,
// library contents) before using it, so a stale file can
// only ever be a miss.
const caxxSeedCache = new Map(); // path -> Promise<string|null>
function fetchCaxxSeed(entry) {
    const paths = (entry && entry.caxx) || [];
    return Promise.all(paths.map((path) => {
        if (!caxxSeedCache.has(path)) {
            caxxSeedCache.set(path, Promise.resolve()
                .then(() => fetch(path))
                .then((r) => (r.ok ? r.text() : null))
                .catch(() => null));
        }
        return caxxSeedCache.get(path);
    })).then((texts) => texts.filter((t) => t !== null));
}
let loadedSource = ""; // source as loaded, for unsaved-changes detection
let lastProgramUrl = null;
let lastAsmUrl = null;
let lastHunkUrl = null;
let runCount = 0;
// Compile target: "c64" (default, startup demo) or "vcs" (Atari
// VCS, experimental). Session-only on purpose: persisting it
// would reopen the page on a VCS target with the C64 startup
// demo in the editor. The selector is a machine switch, not
// just a compile flag: changing it regenerates the demo and
// example menus with only that target's entries, swaps the
// emulator iframe (VICE x64sc <-> Stella), hides the other
// target's downloads, and -- when the editor still holds the
// unmodified program of the other target -- loads the new
// target's first demo so editor, menus and machine agree.
// Unsaved edits are never destroyed by a switch: the source
// stays, and the log says it is still the other target's.
let target = "c64";
// Amiga output mode: "bare" (bootable ADF, the 183 demo)
// or "dos" (AmigaDOS HUNK command run from the Shell on
// a DOS ADF; the example menu then lists every example
// the build sweep proved compilable as a command).
// Session-only like the target, preserved across target
// switches so returning to the Amiga keeps the mode.
let amigaMode = "bare";

function entryAmigaMode(entry) {
    return entry && entry.amigaMode === "dos" ? "dos" : "bare";
}

function entryVisible(entry) {
    if ((entry.target || "c64") !== target) return false;
    return target !== "amiga" || entryAmigaMode(entry) === amigaMode;
}

function setAmigaMode(next, { announce = true } = {}) {
    const previous = amigaMode;
    amigaMode = next === "dos" ? "dos" : "bare";
    els.amigaMode.value = amigaMode;
    if (amigaMode === previous) return;
    // Downloads from the other mode would be mislabelled.
    els.download.hidden = true;
    els.downloadAsm.hidden = true;
    els.downloadHunk.hidden = true;
    if (target !== "amiga") return;
    populateMenus();
    let keptSource = false;
    if (currentEntry && (currentEntry.target || "c64") === "amiga" &&
        entryAmigaMode(currentEntry) !== amigaMode) {
        if (getSource() === loadedSource) {
            const first = catalog.find((e) =>
                e.kind === "demo" && entryVisible(e));
            if (first) loadEntry(first, { announce: false });
        } else {
            keptSource = true;
            els.demoMenu.value = "";
            els.exampleMenu.value = "";
        }
    }
    if (announce) {
        log((amigaMode === "dos"
            ? "Amiga mode: AmigaDOS command (the Examples menu lists every " +
              "example that compiles as a Shell command; Run boots a DOS " +
              "disk and executes it in the AROS Shell, echoing RC; the " +
              "HUNK command and the DOS .adf are offered as downloads)"
            : "Amiga mode: bare-metal (Run boots the .adf floppy image)") +
            (keptSource
                ? "; the editor still holds your unsaved source from the " +
                  "other mode, pick a demo or example to replace it"
                : ""));
    }
}

function setTarget(next, { announce = true } = {}) {
    const previous = target;
    target = next === "vcs" || next === "vic20" || next === "amiga" ||
        next === "sharp" ? next : "c64";
    const changed = target !== previous;
    if (changed) {
        // Downloads from the other target would be mislabelled
        // (.prg bytes behind a ".bin ROM" link); hide until the
        // next Run produces this target's artifacts.
        els.download.hidden = true;
        els.downloadAsm.hidden = true;
        els.downloadHunk.hidden = true;
    }
    els.target.value = target;
    // No zp-registers choice in the Studio any more: the
    // C64, VIC-20 and VCS backends compile with zp
    // registers, full stop (classic survives only as a
    // CLI/API escape on the VIC-20). The Amiga and Sharp
    // backends have no zero-page mode. The one visible
    // compile permission is allow-selfmod, below.
    els.download.textContent = target === "vcs" ? "download .bin ROM"
        : target === "sharp" ? "download .bin"
        : target === "amiga" ? "download .adf" : "download .prg";
    els.vic20RamLabel.hidden = target !== "vic20";
    els.amigaModeLabel.hidden = target !== "amiga";
    els.sharpRomLabel.hidden = target !== "sharp";
    els.sharpCompactLabel.hidden = target !== "sharp";
    // The Sharp machine lives in its own resident iframe:
    // showing/hiding frames never reloads either machine, so
    // the PC-1500 keeps its state (and ROM) across switches.
    els.emulator.hidden = target === "sharp";
    els.emulatorPc1500.hidden = target !== "sharp";
    if (target === "sharp") els.emulatorStatus.hidden = true;
    els.emulator.title = target === "vcs"
        ? "Atari VCS emulator (Stella via EmulatorJS, experimental)"
        : target === "vic20"
            ? "Commodore VIC-20 emulator (VICE xvic via EmulatorJS)"
            : target === "amiga"
                ? "Commodore Amiga emulator (PUAE via EmulatorJS, AROS firmware)"
                : "Commodore 64 emulator (VICE x64sc via EmulatorJS)";
    if (!changed) return;
    populateMenus();
    switchEmulator(target);
    const entryTarget = currentEntry ? (currentEntry.target || "c64") : null;
    let keptSource = false;
    if (entryTarget !== null && entryTarget !== target) {
        if (getSource() === loadedSource) {
            const first = catalog.find((e) =>
                e.kind === "demo" && entryVisible(e));
            if (first) loadEntry(first, { announce: false });
        } else {
            keptSource = true;
            els.demoMenu.value = "";
            els.exampleMenu.value = "";
        }
    }
    if (announce) {
        log((target === "sharp"
            ? "target: Sharp PC-1500 (LH5801 backend, honest 1792-byte " +
              "budget at $4100, declared ROM revision mandatory, " +
              "compact optimises for space with ROM routines; " +
              "Run compiles and injects the flat .bin " +
              "into the resident emulator frame, also offered as a " +
              "download. Load your own system ROM dump in the frame " +
              "for BASIC, it stays in your browser's IndexedDB; " +
              "compiled programs write the LCD directly)"
            : target === "vcs"
            ? "target: Atari VCS (experimental; Stella emulator, VCS demos in the menu). " +
              "Press Run to compile for the VCS; the ROM is also offered as a .bin download."
            : target === "vic20"
                ? "target: Commodore VIC-20 (xvic emulator; the RAM selector sets both the " +
                  "compile layout and the emulated machine's memory expansion). Press Run."
                : target === "amiga"
                    ? "target: Commodore Amiga (A500, PUAE emulator on the free AROS firmware; " +
                      (amigaMode === "dos"
                          ? "AmigaDOS mode: Run compiles a HUNK command and executes it " +
                            "in the AROS Shell from a DOS .adf). Press Run."
                          : "bare-metal mode: Run compiles, assembles and boots an .adf, " +
                            "also offered as download). Press Run.")
                    : "target: Commodore 64 (VICE emulator, C64 demos and examples in the menus)") +
            (keptSource
                ? "; the editor still holds your unsaved " +
                  (entryTarget === "vcs" ? "VCS" : entryTarget === "vic20" ? "VIC-20"
                      : entryTarget === "amiga" ? "Amiga"
                      : entryTarget === "sharp" ? "Sharp PC-1500" : "C64") +
                  " source, pick a demo or example to replace it"
                : ""));
    }
}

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
    // A finished file is a permanent console line in
    // Perekk's format, with its final attributed macro
    // count and expansion time; the caller logs it with
    // log(), not the transient status line.
    if (progress.fileDone) {
        const name = (progress.file || "").split("/").pop();
        const seconds = String(Number(((progress.fileMs || 0) / 1000).toFixed(2)));
        return `file ${name} ${progress.fileMacrosExpanded || 0} macro expanded in ${seconds} sec`;
    }
    switch (progress.phase) {
        case "tokenizing":
            return "compiling: tokenizing...";
        case "parsing": {
            // Live per-file counter while a file expands.
            if (progress.file !== undefined) {
                const name = progress.file.split("/").pop();
                return `compiling: file ${name} ${progress.fileMacrosExpanded || 0} macro expanded...`;
            }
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

// The compiler worker is reused across Runs: its
// in-process .caxx store is the library cache for
// programs the prebuilt seeds do not cover (an edited
// include chain, e.g. lib/sharp-real.cazz, which no
// catalog entry seeds), and terminating the worker
// after every Run rebuilt those links from scratch
// every time. compileCazzillo resets compiler state
// per compilation; the cache store is byte-capped.
// A timeout or worker error still terminates it --
// a hung or crashed worker is never trusted again --
// and the next Run spawns a fresh one.
let compilerWorker = null;
function compileInWorker(files, allowSelfmod, compileTarget, onProgress, dos = null, caxxSeed = []) {
    return new Promise((resolve, reject) => {
        if (!compilerWorker) {
            compilerWorker = new Worker("compiler-worker.js", { type: "module" });
        }
        const worker = compilerWorker;
        const dropWorker = () => {
            worker.terminate();
            if (compilerWorker === worker) compilerWorker = null;
        };
        const timer = setTimeout(() => {
            dropWorker();
            reject(new Error(`compilation timed out after ${COMPILE_TIMEOUT_MS} ms (worker terminated)`));
        }, COMPILE_TIMEOUT_MS);
        worker.onmessage = (event) => {
            if (event.data && event.data.type === "progress") {
                if (onProgress) onProgress(event.data.progress);
                return;
            }
            clearTimeout(timer);
            resolve(event.data);
        };
        worker.onerror = (event) => {
            clearTimeout(timer);
            dropWorker();
            reject(new Error("compiler worker error: " + (event.message || "unknown")));
        };
        worker.postMessage({
            files, entry: "/main.cazz", allowSelfmod, target: compileTarget,
            vic20Ram: els.vic20Ram.value,
            sharpRom: els.sharpRom ? els.sharpRom.value : undefined,
            compact: !!(els.sharpCompact && els.sharpCompact.checked),
            amigaDos: !!(dos && dos.amigaDos),
            dosCommand: dos ? dos.command : undefined,
            dosArgs: dos ? dos.args : undefined,
            caxxSeed,
        });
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

async function assemble(asmText, assembleTarget) {
    const dasm = await loadDasm();
    const started = performance.now();
    // quick: true is required -- the wrapper's list-file parser crashes
    // on our assembly (addresses it cannot parse). We only need the
    // binary and the error output. Format 1 is the C64 .prg (2-byte
    // load-address header); format 3 is the raw cartridge image a
    // VCS ROM must be, and machine "atari2600" puts dasm's own
    // vcs.h/macro.h on the include path in case the generated
    // assembly includes them (harmless when it does not).
    const result = dasm(asmText, assembleTarget === "vcs"
        ? { format: 3, quick: true, machine: "atari2600" }
        : { format: 1, quick: true });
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

// Emulator state. The iframe is prewarmed at page open (tiny idle
// program, then paused: no audio, no CPU burn) so the first Run
// can already use the fast in-place load. emulatorReady means a
// live instance is up and loadProgram may be attempted; a classic
// iframe reload clears it until the start callback fires again.
let emulatorReady = false;
// Which machine the iframe currently holds: "c64", "vcs" or null.
// The C64 fast load must never run against a Stella iframe (and
// a C64 start message must not end a VCS load), so every boot
// path records its system here.
let emulatorSystem = null;
let emulatorPrewarming = false;
let classicLoadPending = false;
// Program bytes waiting for a classic idle boot to finish, to be
// injected once emulator.html reports its clean snapshot ready.
let pendingProgram = null;
let pendingProgramUrl = null;
let lastLoadMethod = null;
let emulatorStartedAt = 0;
let emulatorLoadTimer = null;
let runStartedAt = 0;

function clearEmulatorLoadTimer() {
    if (emulatorLoadTimer) {
        clearTimeout(emulatorLoadTimer);
        emulatorLoadTimer = null;
    }
}

// Emulator start notification: emulator.html forwards the
// EmulatorJS start callback to this page, so the loading phase
// ends when the program actually runs, not when the iframe src is
// set. If the callback never arrives (CDN hiccup, browser blocking
// autoplay until a click), the overlay and status line say so
// instead of hanging forever.
window.addEventListener("message", async (event) => {
    if (!event.data) return;
    if (event.data.system === "sharp") {
        if (event.source !== els.emulatorPc1500.contentWindow) return;
        if (event.data.type === "cazzillo-emulator-started") {
            if (sharpReadyLogged) return;
            sharpReadyLogged = true;
            log("Sharp PC-1500 emulator ready (load your system ROM " +
                "dump in the frame if asked; click the machine for " +
                "the physical keyboard)");
        }
        if (event.data.type === "cazzillo-sharp-rom") {
            // Compare the loaded ROM's checksums with the
            // declared revision (known checksums mirror
            // src/sharprom.ts). Warn, never refuse: other
            // legitimate dumps of a revision may exist.
            const known = {
                A03: { sha1: ["4bf748ba4d7c2b7cd7da7f3fdefcdd2e4cd41c4e"],
                       crc32: ["d480b50d"] },
            };
            const rev = els.sharpRom.value;
            if (!event.data.sha1) {
                log("Sharp ROM removed; compiled programs still run, " +
                    "BASIC and compact ROM routines need the ROM");
            } else if (known[rev] &&
                (known[rev].sha1.includes(event.data.sha1) ||
                 known[rev].crc32.includes(event.data.crc32))) {
                log(`Sharp ROM matches declared revision ${rev} ` +
                    `(CRC32 ${event.data.crc32})`);
            } else {
                log(`warning: loaded Sharp ROM (SHA1 ` +
                    `${String(event.data.sha1).slice(0, 12)}..., CRC32 ` +
                    `${event.data.crc32}) does not match the known ` +
                    `checksums of declared revision ${rev}; compact ` +
                    `ROM routine addresses are verified for ${rev}`);
            }
        }
        if (event.data.type === "cazzillo-sharp-finished") {
            log("Sharp program finished (" + event.data.stop +
                "); press Reset in the emulator frame for BASIC");
        }
        return;
    }
    if (event.source !== els.emulator.contentWindow) return;
    if (event.data.system === "amiga") {
        if (event.data.type === "cazzillo-emulator-swapped") {
            // Resident floppy swap: the core stayed loaded,
            // only the machine reset with the new disk.
            clearEmulatorLoadTimer();
            emulatorReady = true;
            els.emulatorStatus.hidden = true;
            log("floppy swapped in the resident PUAE core (machine reset, " +
                "no core reload; click the screen for keyboard/mouse capture)");
            if (els.emulator.focus) els.emulator.focus();
            return;
        }
        if (event.data.type !== "cazzillo-emulator-started") return;
        clearEmulatorLoadTimer();
        emulatorReady = true;
        els.emulatorStatus.hidden = true;
        const loadMs = emulatorStartedAt ? performance.now() - emulatorStartedAt : 0;
        const totalMs = runStartedAt ? performance.now() - runStartedAt : 0;
        log(`Amiga program booting in PUAE on AROS (core started in ${loadMs.toFixed(0)} ms, ` +
            `${totalMs.toFixed(0)} ms from Run; the floppy boot takes a few seconds; ` +
            "click the screen for keyboard/mouse capture, Esc releases the mouse, " +
            "arrow keys are the Amiga cursor keys, a gamepad steers the joystick)");
        if (els.emulator.focus) els.emulator.focus();
        return;
    }
    if (event.data.system === "vic20") {
        if (event.data.type !== "cazzillo-emulator-started") return;
        clearEmulatorLoadTimer();
        emulatorReady = true;
        els.emulatorStatus.hidden = true;
        const loadMs = emulatorStartedAt ? performance.now() - emulatorStartedAt : 0;
        const totalMs = runStartedAt ? performance.now() - runStartedAt : 0;
        log(`VIC-20 program running in xvic (loaded in ${loadMs.toFixed(0)} ms, ` +
            `${totalMs.toFixed(0)} ms from Run; click the screen and type in BASIC, ` +
            "arrow keys are the cursor keys, a gamepad steers the joystick)");
        if (els.emulator.focus) els.emulator.focus();
        return;
    }
    if (event.data.system === "vcs") {
        if (event.data.type !== "cazzillo-emulator-started") return;
        clearEmulatorLoadTimer();
        emulatorReady = true;
        els.emulatorStatus.hidden = true;
        const loadMs = emulatorStartedAt ? performance.now() - emulatorStartedAt : 0;
        const totalMs = runStartedAt ? performance.now() - runStartedAt : 0;
        log(`VCS program running in Stella (loaded in ${loadMs.toFixed(0)} ms, ` +
            `${totalMs.toFixed(0)} ms from Run; click the screen, arrow keys steer ` +
            "the joystick, Z is fire)");
        // Give the emulator keyboard focus right away: without
        // it the arrow keys go to the editor/divider and the
        // joystick never sees left/right.
        if (els.emulator.focus) els.emulator.focus();
        return;
    }
    if (emulatorSystem === "vcs" || emulatorSystem === "vic20" ||
        emulatorSystem === "amiga") return; // stale C64 message
    if (event.data.type === "cazzillo-injection-ready") {
        log("direct RAM injection ready (clean BASIC READY snapshot captured)");
        return;
    }
    if (event.data.type !== "cazzillo-emulator-started") return;
    clearEmulatorLoadTimer();
    emulatorReady = true;
    if (event.data.prewarm && !classicLoadPending) {
        emulatorPrewarming = false;
        els.emulatorStatus.hidden = true;
        log("emulator ready (VICE x64sc preloaded; press Run)" +
            (event.data.cleanState === false && event.data.cleanStateReason
                ? `; direct RAM injection unavailable: ${event.data.cleanStateReason}`
                : ""));
        return;
    }
    if (pendingProgram) {
        // Classic idle boot finished (first Run on iOS, or a
        // fallback reload): inject the waiting program now. The
        // loaded time honestly includes the boot on this path.
        const bytes = pendingProgram;
        const url = pendingProgramUrl;
        pendingProgram = null;
        pendingProgramUrl = null;
        classicLoadPending = false;
        emulatorPrewarming = false;
        if (await tryFastLoad(bytes)) {
            els.emulatorStatus.hidden = true;
            const loadMs = emulatorStartedAt ? performance.now() - emulatorStartedAt : 0;
            const totalMs = runStartedAt ? performance.now() - runStartedAt : 0;
            log(`program running (loaded in ${loadMs.toFixed(0)} ms, ` +
                `${totalMs.toFixed(0)} ms from Run; click the screen for keyboard/audio)`);
            return;
        }
        log("fast program load not verified; reloading the emulator");
        bootEmulatorWithProgram(url);
        return;
    }
    classicLoadPending = false;
    emulatorPrewarming = false;
    els.emulatorStatus.hidden = true;
    const loadMs = emulatorStartedAt ? performance.now() - emulatorStartedAt : 0;
    const totalMs = runStartedAt ? performance.now() - runStartedAt : 0;
    log(`program running (loaded in ${loadMs.toFixed(0)} ms, ` +
        `${totalMs.toFixed(0)} ms from Run; click the screen for keyboard/audio)`);
});

// Classic iframe boot with the program itself as the autostart
// file: the last-resort path, ~1.8 s warm.
function bootEmulatorWithProgram(prgUrl) {
    emulatorSystem = "c64";
    emulatorReady = false;
    emulatorPrewarming = false;
    classicLoadPending = true;
    pendingProgram = null;
    pendingProgramUrl = null;
    emulatorStartedAt = performance.now();
    clearEmulatorLoadTimer();
    emulatorLoadTimer = setTimeout(() => {
        emulatorLoadTimer = null;
        els.emulatorStatus.hidden = true;
        log("the emulator is taking a while to start; " +
            "click the screen to give it focus/audio");
    }, 20000);
    els.emulator.src = "emulator.html?prg=" + encodeURIComponent(prgUrl);
}

// A minimal idle .prg for prewarming: 10 SYS 2064, then RTS
// straight back to a BASIC READY prompt. emulator.html captures
// that clean machine snapshot for direct RAM injection, then
// pauses until the first Run.
function idleProgramBytes() {
    return new Uint8Array([
        0x01, 0x08, // load address $0801
        0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x34, 0x00, // 10 SYS2064
        0x00, 0x00, // end of BASIC
        0x00, 0x00, 0x00, // pad to $0810
        0x60, // RTS back to READY
    ]);
}

function prewarmEmulator() {
    emulatorSystem = "c64";
    emulatorReady = false;
    emulatorPrewarming = true;
    classicLoadPending = false;
    pendingProgram = null;
    pendingProgramUrl = null;
    els.emulatorStatus.textContent = "Loading emulator...";
    els.emulatorStatus.hidden = false;
    const url = URL.createObjectURL(
        new Blob([idleProgramBytes()], { type: "application/octet-stream" }),
    );
    els.emulator.src = "emulator.html?prewarm=1&prg=" + encodeURIComponent(url);
    clearEmulatorLoadTimer();
    emulatorLoadTimer = setTimeout(() => {
        emulatorLoadTimer = null;
        if (emulatorPrewarming && !classicLoadPending) {
            emulatorPrewarming = false;
            els.emulatorStatus.hidden = true;
            log("emulator preload did not finish; the first Run will load it");
        }
    }, 20000);
}

// VCS boot: reload the iframe with the Stella page and the ROM
// Blob URL. No prewarm/injection counterpart exists (or is
// needed) for a cartridge, and the in-browser Stella core is
// not verified live yet, so a start that never arrives ends in
// a declared message pointing at the .bin download, which is
// set before this is called.
function bootVcsEmulator(romUrl, { idle = false } = {}) {
    emulatorSystem = "vcs";
    emulatorReady = false;
    emulatorPrewarming = false;
    classicLoadPending = false;
    pendingProgram = null;
    pendingProgramUrl = null;
    emulatorStartedAt = performance.now();
    clearEmulatorLoadTimer();
    emulatorLoadTimer = setTimeout(() => {
        emulatorLoadTimer = null;
        els.emulatorStatus.hidden = true;
        log("the in-browser Stella core did not report a start; " +
            (idle
                ? "press Run and download the .bin ROM for a desktop Stella"
                : "download the .bin ROM above and run it in a desktop Stella"));
    }, 20000);
    els.emulator.src = "emulator-vcs.html?rom=" + encodeURIComponent(romUrl);
}

// A minimal idle cartridge for switching to the VCS before
// any Run: JMP $F000 at the reset vector, black screen, the
// Stella counterpart of the C64 idle program. 4 KB exactly,
// vectors at $FFFA.
function idleRomBytes() {
    const rom = new Uint8Array(4096);
    rom.set([0x4c, 0x00, 0xf0], 0); // JMP $F000
    rom.set([0x00, 0xf0, 0x00, 0xf0], 4092); // reset + IRQ vectors
    return rom;
}

let idleVcsUrl = null;

// VIC-20 boot: reload the iframe with the xvic page and the
// .prg Blob URL, like the VCS cartridge boot. The selected
// RAM layout travels with the boot (?ram=): the layout is
// part of the machine, and emulator-vic20.html turns it
// into the vice_xvic memory-expansion core option, whose
// default (none, an unexpanded machine) cannot run a
// program compiled for any expanded layout.
function bootVic20Emulator(prgUrl, { idle = false } = {}) {
    emulatorSystem = "vic20";
    emulatorReady = false;
    emulatorPrewarming = false;
    classicLoadPending = false;
    pendingProgram = null;
    pendingProgramUrl = null;
    emulatorStartedAt = performance.now();
    clearEmulatorLoadTimer();
    emulatorLoadTimer = setTimeout(() => {
        emulatorLoadTimer = null;
        els.emulatorStatus.hidden = true;
        log("the in-browser xvic core did not report a start; " +
            (idle
                ? "press Run and download the .prg for a desktop xvic"
                : "download the .prg above and run it in a desktop xvic"));
    }, 20000);
    els.emulator.src = "emulator-vic20.html?ram=" +
        encodeURIComponent(els.vic20Ram.value) +
        "&prg=" + encodeURIComponent(prgUrl);
}

// A blank idle floppy for switching to the Amiga before any
// Run: 880 KB of zeroes, a valid ADF size with no bootblock,
// so AROS shows its insert-disk screen -- the honest proof
// the firmware runs. Passing no floppy at all (an empty
// gameUrl) is not an option: EmulatorJS 4.2.3 downloads the
// empty URL, gets this page's HTML back, and dies in
// downloadRom with an uncaught ErrnoError from the WASM
// filesystem, leaving the frame stuck on "Decompress Game
// Data" (reported live 2026-12-24, reproduced headless).
function idleAdfBytes() {
    return new Uint8Array(901120);
}

let idleAmigaUrl = null;

// Resident Amiga Run: when the PUAE core is already
// running in the iframe, hand the new .adf to the page's
// swapAdf (overwrite the image in the core filesystem +
// reset only the machine) instead of reloading the whole
// iframe. Reloading on every Run re-instantiated the core
// and the second AROS boot could stay black in Firefox.
// Returns false when no resident core is available, so the
// caller falls back to the classic iframe boot.
function tryResidentAmigaSwap(adfBytes) {
    if (!emulatorReady || emulatorSystem !== "amiga") return false;
    try {
        const api = els.emulator.contentWindow &&
            els.emulator.contentWindow.__cazzilloAmiga;
        if (!api || !api.ready()) return false;
        return api.swapAdf(adfBytes) === true;
    } catch (e) {
        return false;
    }
}

// Amiga boot: reload the iframe with the PUAE page and the
// .adf Blob URL, like the VCS cartridge boot. The firmware
// is the AROS replacement built into the core, selected in
// emulator-amiga.html; no Kickstart file is involved. The
// idle boot passes the blank floppy above.
function bootAmigaEmulator(adfUrl, { idle = false } = {}) {
    emulatorSystem = "amiga";
    emulatorReady = false;
    emulatorPrewarming = false;
    classicLoadPending = false;
    pendingProgram = null;
    pendingProgramUrl = null;
    emulatorStartedAt = performance.now();
    clearEmulatorLoadTimer();
    emulatorLoadTimer = setTimeout(() => {
        emulatorLoadTimer = null;
        els.emulatorStatus.hidden = true;
        log("the in-browser PUAE core did not report a start; " +
            (idle
                ? "press Run and download the .adf for a desktop FS-UAE/WinUAE"
                : "download the .adf above and boot it in a desktop FS-UAE/WinUAE"));
    }, 30000);
    els.emulator.src = "emulator-amiga.html?adf=" + encodeURIComponent(adfUrl);
}

// Swap the emulator iframe to the selected target's machine.
// Switching is explicit user intent, so the new core loads
// even on iOS (where the C64 core is not prewarmed at page
// open); switching back to the C64 on iOS leaves the iframe
// blank until the first Run, as at page open. A Run after a
// switch always boots its own program, so no stale program
// from the other machine can be fast-loaded or injected.
let pc1500Loaded = false;
let sharpReadyLogged = false;
function switchEmulator(next) {
    if (next === "sharp") {
        // Resident frame, loaded once on first selection and
        // never reloaded by target switches: the machine state
        // and the ROM in IndexedDB survive. The other targets'
        // iframe keeps its machine too, just hidden.
        emulatorSystem = "sharp";
        clearEmulatorLoadTimer();
        els.emulatorStatus.hidden = true;
        if (!pc1500Loaded) {
            pc1500Loaded = true;
            els.emulatorPc1500.src = "emulator-pc1500.html";
        }
        if (els.emulatorPc1500.focus) els.emulatorPc1500.focus();
        return;
    }
    if (next === "amiga") {
        if (idleAmigaUrl) URL.revokeObjectURL(idleAmigaUrl);
        idleAmigaUrl = URL.createObjectURL(
            new Blob([idleAdfBytes()], { type: "application/octet-stream" }),
        );
        els.emulatorStatus.textContent = "Loading PUAE emulator (AROS)...";
        els.emulatorStatus.hidden = false;
        bootAmigaEmulator(idleAmigaUrl, { idle: true });
        return;
    }
    if (next === "vic20") {
        els.emulatorStatus.textContent = "Loading xvic emulator...";
        els.emulatorStatus.hidden = false;
        bootVic20Emulator("", { idle: true });
        return;
    }
    if (next === "vcs") {
        if (idleVcsUrl) URL.revokeObjectURL(idleVcsUrl);
        idleVcsUrl = URL.createObjectURL(
            new Blob([idleRomBytes()], { type: "application/octet-stream" }),
        );
        els.emulatorStatus.textContent = "Loading Stella emulator...";
        els.emulatorStatus.hidden = false;
        bootVcsEmulator(idleVcsUrl, { idle: true });
        return;
    }
    if (IS_IOS) {
        emulatorSystem = "c64";
        emulatorReady = false;
        emulatorPrewarming = false;
        classicLoadPending = false;
        pendingProgram = null;
        pendingProgramUrl = null;
        clearEmulatorLoadTimer();
        els.emulatorStatus.hidden = true;
        els.emulator.src = "about:blank";
        log("emulator will load on the first Run (iOS memory limits)");
        return;
    }
    prewarmEmulator();
}

// Fast in-place load into the live emulator instance. Resolves
// true only when emulator.html verified the new program in RAM;
// any failure (no live instance, exception, timeout, unverified)
// resolves false and the caller reloads the iframe the classic
// way. The timeout here sits above emulator.html's own verify
// deadline so its honest "not verified" wins the race.
async function tryFastLoad(prgBytes) {
    if (!emulatorReady || emulatorSystem !== "c64") return false;
    let loadProgram = null;
    try {
        const frame = els.emulator.contentWindow;
        loadProgram = frame && frame.__cazzillo && frame.__cazzillo.loadProgram;
    } catch (e) {
        loadProgram = null;
    }
    if (typeof loadProgram !== "function") return false;
    try {
        const result = await Promise.race([
            loadProgram(new Uint8Array(prgBytes)),
            new Promise((resolve) => setTimeout(() => resolve(null), 10000)),
        ]);
        if (DEBUG && result && result.timings) {
            const t = result.timings;
            const fmt = (v) => v === undefined ? "-" : v.toFixed(0);
            log(`fast load timings: method ${result.method || "-"} ` +
                `(state ${t.stateFormat || "-"}), ` +
                (t.injectReason ? `injection skipped: ${t.injectReason}; ` : "") +
                `patch ${fmt(t.patchMs)} ms, ` +
                `loadState ${fmt(t.loadStateMs)} ms, ` +
                `write ${fmt(t.writeMs)} ms, ` +
                `restart call ${fmt(t.restartCallMs)} ms, ` +
                `first frame ${fmt(t.firstFrameMs)} ms, ` +
                `verified ${fmt(t.verifiedMs)} ms, ` +
                `${t.polls} polls, getState ${fmt(t.getStateMs)} ms total ` +
                `(max ${fmt(t.getStateMaxMs)}), ` +
                `frames to verified ${t.framesToVerified ?? "-"}`);
        }
        lastLoadMethod = result && result.method;
        if (result && result.verified && result.method !== "inject" &&
            result.timings && result.timings.injectReason) {
            log("direct RAM injection unavailable (" +
                result.timings.injectReason + "); used fast restart");
        }
        return !!(result && result.verified);
    } catch (e) {
        log("fast program load failed (" +
            (e && e.message ? e.message : String(e)) + "); reloading the emulator");
        return false;
    }
}

async function run() {
    if (!vfs) return;
    // Running means wanting to see the result, and a hidden iframe
    // may have its frame loop paused, which would stall the fast
    // load verification. Restore the panel first.
    if (emulatorCollapsed) setEmulatorCollapsed(false);
    runCount++;
    els.run.disabled = true;
    clearDiagnostics();
    const runTarget = target;
    const runAmigaDos = runTarget === "amiga" && amigaMode === "dos";
    const allowSelfmod = !!(els.allowSelfmod && els.allowSelfmod.checked);
    runStartedAt = performance.now();
    log(`--- run #${runCount} (target ${runTarget}` +
        `${runTarget === "amiga" ? `, mode ${runAmigaDos ? "amiga-dos" : "bare-metal"}` : ""}` +
        `${allowSelfmod ? ", allow-selfmod on" : ""}) ---`);
    try {
        logStatus("compiling...");
        const files = { ...vfs.files, "/main.cazz": getSource() };
        const caxxSeed = await fetchCaxxSeed(currentEntry);
        const dosCommand = (currentEntry ? currentEntry.id : "cazzillo")
            .replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 30);
        const compiled = await compileInWorker(files, allowSelfmod, runTarget, (progress) => {
            // Finished files stay in the console; everything
            // else is the transient status line.
            if (progress.fileDone) log(describeProgress(progress));
            else logStatus(describeProgress(progress));
        }, runAmigaDos ? {
            amigaDos: true,
            command: dosCommand,
            args: currentEntry && currentEntry.dosArgs
                ? currentEntry.dosArgs : "",
        } : null, caxxSeed);
        for (const d of compiled.diagnostics) {
            log(`${d.filename}:${d.row}:${d.col}: ${d.warning ? "warning" : "error"}: ${d.message}`);
        }
        showDiagnostics(compiled.diagnostics);
        if (!compiled.ok) {
            if (compiled.asm) {
                els.asm.textContent = compiled.asm;
                lastAsmUrl = setDownload(
                    els.downloadAsm, lastAsmUrl,
                    new Blob([compiled.asm], { type: "text/plain" }),
                    downloadName("asm"),
                );
            }
            log(`compilation failed in ${compiled.ms.toFixed(0)} ms: ${compiled.message}`);
            if (/out of memory|memory/i.test(compiled.message || "")) {
                log("the browser ran out of memory compiling this program" +
                    "; try closing other tabs and pressing Run again");
            }
            return;
        }
        log(`compiled in ${compiled.ms.toFixed(0)} ms (${compiled.asm.length} bytes of assembly)`
            + (compiled.caxx === "hit"
                ? ", prebuilt library snapshot hit" : ""));
        if (DEBUG && compiled.phaseMs) {
            const parts = Object.entries(compiled.phaseMs)
                .map(([phase, ms]) => `${phase} ${ms.toFixed(0)} ms`);
            log(`compile phase timings: ${parts.join(", ")}`);
        }
        els.asm.textContent = compiled.asm;
        lastAsmUrl = setDownload(
            els.downloadAsm, lastAsmUrl,
            new Blob([compiled.asm], { type: "text/plain" }),
            downloadName("asm"),
        );

        if (runTarget === "sharp") {
            // The worker assembled the flat binary with the
            // compiler's internal LH5801 assembler; inject
            // it into the resident PC-1500 frame, which
            // runs it at the origin and reports back when
            // it returns to the HLT sentinel.
            if (!compiled.binary || compiled.binary.length === 0) {
                log("assembly produced no Sharp .bin; the .asm " +
                    "download above has the generated assembly");
                return;
            }
            const origin = compiled.sharpOrigin || 0x4100;
            log(`assembled ${compiled.sharpBytes} bytes at ` +
                `$${origin.toString(16).toUpperCase()} ` +
                `(${compiled.sharpFree} of 1792 free, ROM ` +
                `${els.sharpRom.value}` +
                `${els.sharpCompact.checked ? ", compact" : ""})`);
            lastProgramUrl = setDownload(
                els.download, lastProgramUrl,
                new Blob([compiled.binary],
                    { type: "application/octet-stream" }),
                downloadName("bin"),
            );
            const frame = els.emulatorPc1500.contentWindow;
            if (!frame || !frame.postMessage) {
                log("Sharp emulator frame not ready; the .bin " +
                    "download above injects at $" +
                    origin.toString(16).toUpperCase());
                return;
            }
            frame.postMessage({
                type: "cazzillo-sharp-run", system: "sharp",
                origin, binary: compiled.binary,
            }, "*");
            log("Sharp program injected and running in the " +
                "emulator frame (the .bin download runs on a " +
                "real PC-1500 with CALL &" +
                origin.toString(16).toUpperCase() + ")");
            if (els.emulatorPc1500.focus) els.emulatorPc1500.focus();
            return;
        }

        if (runTarget === "amiga") {
            // The worker already assembled the m68k output
            // and wrapped the bootable ADF (the browser has
            // no vasmm68k_mot); dasm is a 6502 assembler and
            // never sees this target.
            if (!compiled.adf || compiled.adf.length !== 901120) {
                log("assembly produced no bootable .adf; " +
                    "the .asm download above has the generated assembly");
                return;
            }
            log(`assembled in ${compiled.assembleMs.toFixed(0)} ms ` +
                `(${compiled.adf.length} bytes .adf` +
                `${runAmigaDos && compiled.hunk
                    ? `, ${compiled.hunk.length} bytes HUNK command` : ""})`);
            lastProgramUrl = setDownload(
                els.download, lastProgramUrl,
                new Blob([compiled.adf], { type: "application/octet-stream" }),
                downloadName("adf"),
            );
            if (runAmigaDos && compiled.hunk) {
                lastHunkUrl = setDownload(
                    els.downloadHunk, lastHunkUrl,
                    new Blob([compiled.hunk],
                        { type: "application/octet-stream" }),
                    dosCommand,
                );
            } else {
                els.downloadHunk.hidden = true;
            }
            logStatus("loading program into the emulator...");
            els.emulatorStatus.textContent = "Loading program...";
            els.emulatorStatus.hidden = false;
            emulatorStartedAt = performance.now();
            if (!tryResidentAmigaSwap(compiled.adf)) {
                bootAmigaEmulator(lastProgramUrl);
            }
            log(runAmigaDos
                ? `booting the DOS .adf in PUAE on AROS: the startup-sequence ` +
                  `runs C:${dosCommand} in the Shell and echoes RC ` +
                  "(the HUNK download is the command itself, for C: on a " +
                  "real Amiga; the .adf boots in a desktop FS-UAE/WinUAE too)..."
                : "booting the .adf in PUAE on the free AROS firmware " +
                  "(the .adf download boots in a desktop FS-UAE/WinUAE too)...");
            return;
        }

        logStatus("assembling with dasm...");
        const { result, ms, errorLines } = await assemble(compiled.asm, runTarget);
        if (errorLines.length > 0 || !result.data || result.data.length === 0) {
            log(`assembly failed in ${ms.toFixed(0)} ms:`);
            for (const line of errorLines.slice(0, 20)) log("  " + line);
            return;
        }
        if (runTarget === "vcs" && result.data.length !== 4096) {
            // A 4 KB cartridge is the contract with the compiler
            // backend; anything else is not a ROM Stella (or a
            // real VCS) can boot, so offer no download/emulator.
            log(`assembly produced ${result.data.length} bytes, not a 4096-byte VCS ROM; ` +
                "not loading it (the .asm download above has the generated assembly)");
            return;
        }
        log(`assembled in ${ms.toFixed(0)} ms (${result.data.length} bytes ` +
            `${runTarget === "vcs" ? ".bin ROM" : ".prg"})`);

        lastProgramUrl = setDownload(
            els.download, lastProgramUrl,
            new Blob([result.data], { type: "application/octet-stream" }),
            downloadName(runTarget === "vcs" ? "bin" : "prg"),
        );

        logStatus("loading program into the emulator...");
        els.emulatorStatus.textContent = "Loading program...";
        els.emulatorStatus.hidden = false;
        emulatorStartedAt = performance.now();

        if (runTarget === "vic20") {
            bootVic20Emulator(lastProgramUrl);
            log(`loading the .prg into xvic (RAM layout ${els.vic20Ram.value}, ` +
                "core memory expansion set to match; " +
                "the .prg download works in a desktop xvic too)...");
            return;
        }
        if (runTarget === "vcs") {
            // Cartridge boot in the Stella iframe; the start
            // message (or the declared timeout in bootVcsEmulator)
            // ends the loading phase. The .bin download above is
            // already set, whatever the core does.
            bootVcsEmulator(lastProgramUrl);
            log("loading the ROM into Stella (experimental; " +
                "the .bin download works in a desktop Stella too)...");
            return;
        }

        // Fast path: swap the program inside the live emulator
        // instance and restart the core (see emulator.html). Only
        // a verified load counts; anything else falls through to
        // the classic iframe reload below.
        if (await tryFastLoad(result.data)) {
            els.emulatorStatus.hidden = true;
            const loadMs = performance.now() - emulatorStartedAt;
            const totalMs = performance.now() - runStartedAt;
            log(`program running (loaded in ${loadMs.toFixed(0)} ms, ` +
                `${totalMs.toFixed(0)} ms from Run; ` +
                `${lastLoadMethod === "inject" ? "direct RAM injection" : "fast restart"}, ` +
                "click the screen for keyboard/audio)");
            return;
        }
        if (emulatorReady) {
            log("fast program load not verified; reloading the emulator");
        }

        // Classic path: boot the idle program in a fresh iframe
        // (core decompression + autostart to READY), capture the
        // clean snapshot, then inject this program -- so even a
        // cold first Run on iOS ends with injection available for
        // every later Run. If injection then fails, the message
        // handler falls back to booting the program file itself.
        emulatorSystem = "c64";
        emulatorReady = false;
        emulatorPrewarming = false;
        classicLoadPending = true;
        pendingProgram = new Uint8Array(result.data);
        pendingProgramUrl = lastProgramUrl;
        emulatorStartedAt = performance.now();
        clearEmulatorLoadTimer();
        emulatorLoadTimer = setTimeout(() => {
            emulatorLoadTimer = null;
            els.emulatorStatus.hidden = true;
            log("the emulator is taking a while to start; " +
                "click the screen to give it focus/audio");
        }, 20000);
        const idleUrl = URL.createObjectURL(
            new Blob([idleProgramBytes()], { type: "application/octet-stream" }),
        );
        els.emulator.src = "emulator.html?prewarm=1&prg=" +
            encodeURIComponent(idleUrl);
    } catch (e) {
        els.emulatorStatus.hidden = true;
        const message = e && e.message ? e.message : String(e);
        log("error: " + message);
        if (/out of memory|memory/i.test(message)) {
            log("the browser ran out of memory" +
                "; try closing other tabs and pressing Run again");
        }
    } finally {
        els.run.disabled = false;
    }
}

function loadEntry(entry, { announce = true } = {}) {
    currentEntry = entry;
    // Prefetch the entry's prebuilt library snapshots so
    // the first Run does not wait on the network for them.
    fetchCaxxSeed(entry);
    loadedSource = entry.source;
    setSource(entry.source);
    if (entry.vic20Ram) els.vic20Ram.value = entry.vic20Ram;
    if ((entry.target || "c64") === "amiga") {
        setAmigaMode(entryAmigaMode(entry), { announce: false });
    }
    setTarget(entry.target || "c64", { announce: false });
    populateMenus();
    // The catalog entry declares whether it needs the
    // self-modifying-code permission; loading it sets
    // the visible checkbox, absent means off, so a
    // previous entry's permission never leaks across.
    if (els.allowSelfmod) {
        els.allowSelfmod.checked = entry.allowSelfmod === true;
    }
    els.current.textContent = `${entry.kind === "demo" ? "Demo" : "Example"}: ${entry.title}` +
        (entry.file ? ` (${entry.file})` : " (inline source)");
    els.demoMenu.value = entry.kind === "demo" ? entry.id : "";
    els.exampleMenu.value = entry.kind === "example" ? entry.id : "";
    clearDiagnostics();
    if (announce) {
        log(`loaded ${entry.kind} "${entry.title}" from ` +
            (entry.file ? `examples/${entry.file}` : "the inline studio catalog") +
            ` (target ${target}${entry.allowSelfmod ? ", allow-selfmod on" : ""}); press Run`);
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

// The menus only ever list the selected target's programs:
// a C64 demo under a VCS target (or the reverse) would
// compile for the wrong machine or not at all. Rebuilt from
// scratch on every target switch, placeholder first; the
// current entry stays selected when it belongs to the target.
function populateMenus() {
    const build = (menu, kind, placeholder) => {
        const options = [];
        const head = document.createElement("option");
        head.value = "";
        head.textContent = placeholder;
        options.push(head);
        for (const entry of catalog) {
            if (entry.kind !== kind || !entryVisible(entry)) continue;
            const option = document.createElement("option");
            option.value = entry.id;
            option.textContent = entry.title;
            options.push(option);
        }
        menu.replaceChildren(...options);
        menu.value = currentEntry && currentEntry.kind === kind &&
            entryVisible(currentEntry) ? currentEntry.id : "";
    };
    build(els.demoMenu, "demo", "Choose a demo...");
    build(els.exampleMenu, "example", "Choose an example...");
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
    restoreLayout();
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
    setTarget(target, { announce: false });
    els.version.textContent =
        `compiler: ${vfs.branch} @ ${vfs.commit} (experimental channel)`;
    log("studio ready. Edit the source and press Run.");
    // Preload the emulator core in the background so the first Run
    // can load in place instead of paying the full iframe reload.
    // Not on iOS: keeping the core resident while the compiler
    // worker runs is what pushed the plasma demo (zp on) into
    // "Out of memory" there; the first Run loads it classic-style
    // after compilation, later Runs still take the fast path.
    if (IS_IOS) {
        log("emulator will load on the first Run (iOS memory limits)");
    } else {
        prewarmEmulator();
    }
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
        get emulatorReady() { return emulatorReady; },
        get emulatorSystem() { return emulatorSystem; },
        get target() { return target; },
        setTarget,
        get amigaMode() { return amigaMode; },
        setAmigaMode,
        get editorPercent() { return editorPercent; },
        get emulatorCollapsed() { return emulatorCollapsed; },
    };
    await mountEditor();
}

els.toggleEmulator.addEventListener("click", () => {
    setEmulatorCollapsed(!emulatorCollapsed);
});
els.divider.addEventListener("pointerdown", (event) => {
    event.preventDefault();
    if (typeof els.divider.setPointerCapture === "function") {
        els.divider.setPointerCapture(event.pointerId);
    }
    const rect = els.layout.getBoundingClientRect();
    const onMove = (moveEvent) => {
        if (rect.width > 0) {
            setEditorPercent((moveEvent.clientX - rect.left) / rect.width * 100);
        }
    };
    const onUp = () => {
        els.divider.removeEventListener("pointermove", onMove);
        els.divider.removeEventListener("pointerup", onUp);
    };
    els.divider.addEventListener("pointermove", onMove);
    els.divider.addEventListener("pointerup", onUp);
    onMove(event);
});
els.divider.addEventListener("keydown", (event) => {
    if (event.key === "ArrowLeft") {
        event.preventDefault();
        setEditorPercent(editorPercent - 2);
    } else if (event.key === "ArrowRight") {
        event.preventDefault();
        setEditorPercent(editorPercent + 2);
    }
});
els.target.addEventListener("change", () => setTarget(els.target.value));
els.amigaMode.addEventListener("change", () => setAmigaMode(els.amigaMode.value));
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
