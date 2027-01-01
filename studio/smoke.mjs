// Headless smoke test for the built studio (dist/).
//
// Four layers, all against the exact bundles the page ships:
//
// 1. Compiler pipeline: run dist/compiler-worker.js under Node with a
//    minimal `self` shim, compile the startup demo (plasma) over the
//    built virtual filesystem, assemble with the same browser dasm
//    package the page uses, and check the .prg.
//
// 2. Page init + Run in a browser-like environment: load
//    dist/main.js in a vm context with NO Node globals (no process,
//    no Buffer, no require) and stubbed document/window/fetch/Worker,
//    then verify init completes (version stamp set, demo in the
//    editor, menus populated, "studio ready" logged, emulator
//    prewarm started), menu loading honours the unsaved-changes
//    confirm, and simulated Run clicks go through compile ->
//    assemble -> prg/asm download Blobs -> fast in-place program
//    load into the live emulator instance (bytes identical to
//    layer 1, iframe untouched), with the classic iframe reload
//    as fallback when the fast load is unverified or throws.
//    The CodeMirror chunk is made to fail in this layer, proving the
//    textarea fallback keeps the page usable. This layer exists
//    because the first published page was dead on arrival: the npm
//    dasm package's `path` dependency reads process.platform at
//    import time, which crashed main.js before init() in a real
//    browser while layer 1 (Node, where process exists) stayed green.
//
// 3. Curated catalog: every demo/example in dist/examples.json is
//    compiled in a fresh vm worker context and assembled with browser
//    dasm, using its declared target and flags (zpRegisters
//    for the API, allowSelfmod when declared), in
//    parallel child processes. A menu entry that stops compiling
//    fails the deploy; a VCS entry must assemble to exactly a
//    4096-byte raw ROM (dasm format 3). Layer 2 also runs the VCS
//    demo through the page (target selector, .bin download, Stella
//    iframe) and back to a C64 Run, proving the two emulator paths
//    do not leak into each other.
//
// 1b. Prebuilt .caxx snapshots: the startup demo seeded
//    with the dist/caxx files its catalog entry lists is
//    a cache hit with byte-identical asm; a comment-only
//    edit misses the program snapshot but still compiles
//    identically through the seeded library link; and a
//    touched library invalidates the seeded snapshots
//    (the new definition is visible, so no stale
//    snapshot was served).
//
// 4. CodeMirror editor in jsdom: dist/editor.js mounts, shows line
//    numbers, accepts setValue and renders lint gutter markers for
//    error/warning diagnostics. jsdom has no layout engine, so this
//    proves DOM/API wiring, not visual rendering.
//
// Used locally and as the GitHub Pages deploy gate: if the compiler,
// the bundle or the page wiring is broken, this fails and nothing
// new is published.
//
// Usage: npm run build && node smoke.mjs

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import vm from "node:vm";
import dasmModule from "dasm";
import { JSDOM } from "jsdom";

// vm.SourceTextModule (layer 2) needs --experimental-vm-modules.
// Re-exec once with the flag so `node smoke.mjs` stays the only
// command CI and humans need to know.
if (typeof vm.SourceTextModule !== "function") {
    if (process.env.CAZZILLO_SMOKE_VM) {
        console.error("smoke: vm.SourceTextModule unavailable even with --experimental-vm-modules");
        process.exit(1);
    }
    const child = spawnSync(
        process.execPath,
        ["--experimental-vm-modules", "--max-old-space-size=4096", fileURLToPath(import.meta.url)],
        { stdio: "inherit", env: { ...process.env, CAZZILLO_SMOKE_VM: "1" } },
    );
    process.exit(child.status ?? 1);
}

// The dasm package is CommonJS with an __esModule default; under
// Node ESM the callable sits at .default.default, while esbuild
// unwraps it for the browser bundle.
const dasm = typeof dasmModule === "function" ? dasmModule : dasmModule.default;

const studioDir = dirname(fileURLToPath(import.meta.url));
const distDir = join(studioDir, "dist");
const vfs = JSON.parse(readFileSync(join(distDir, "vfs.json"), "utf8"));
const catalogData = JSON.parse(readFileSync(join(distDir, "examples.json"), "utf8"));
const catalog = catalogData.entries;
const amigaDosRefusals = catalogData.amigaDosRefusals || [];

function fail(message) {
    console.error("smoke: " + message);
    process.exit(1);
}

// Compile one catalog entry in a fresh vm context running the shipped
// compiler-worker bundle (a fresh context per entry, for isolation),
// then assemble with browser dasm. Returns a plain result object.
async function compileCatalogEntry(entry, extraData = {}, returnAsm = false) {
    const started = Date.now();
    let reply = null;
    const progressPhases = [];
    const workerSelf = {
        postMessage: (message) => {
            if (message.type === "progress") progressPhases.push(message.progress.phase);
            else reply = message;
        },
    };
    const sandbox = {
        console, performance, setTimeout, clearTimeout,
        TextEncoder, TextDecoder, URL,
        self: workerSelf,
    };
    sandbox.globalThis = sandbox;
    const context = vm.createContext(sandbox);
    const code = readFileSync(join(distDir, "compiler-worker.js"), "utf8");
    const mod = new vm.SourceTextModule(code, { context });
    await mod.link(() => { throw new Error("unexpected import in worker bundle"); });
    await mod.evaluate();
    await workerSelf.onmessage({
        data: {
            files: { ...vfs.files, "/main.cazz": entry.source },
            entry: "/main.cazz",
            allowSelfmod: entry.allowSelfmod === true,
            target: entry.target || "c64",
            vic20Ram: entry.vic20Ram,
            sharpRom: entry.target === "sharp" ? "A03" : undefined,
            compact: entry.target === "sharp" && entry.compact === true,
            amigaDos: entry.amigaMode === "dos",
            dosCommand: entry.id.replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 30),
            dosArgs: entry.dosArgs || "",
            ...extraData,
        },
    });
    if (!reply || !reply.ok) {
        return {
            id: entry.id, ok: false, ms: Date.now() - started,
            error: (reply && reply.message) || "compile failed",
            diagnostics: (reply && reply.diagnostics) || [],
        };
    }
    if (entry.target === "amiga") {
        // The worker assembled the m68k output itself and
        // wrapped the bootable ADF; validate the image the
        // page would boot: 880K, DOS bootblock, checksum
        // longwords summing to $ffffffff, payload present.
        const adf = reply.adf;
        let checksumOk = false;
        if (adf && adf.length === 901120 &&
            adf[0] === 0x44 && adf[1] === 0x4f && adf[2] === 0x53) {
            let total = 0;
            for (let i = 0; i < 1024; i += 4) {
                total += ((adf[i] << 24) | (adf[i + 1] << 16) |
                    (adf[i + 2] << 8) | adf[i + 3]) >>> 0;
                total = (total % 0x100000000) + Math.floor(total / 0x100000000);
            }
            checksumOk = total === 0xffffffff &&
                adf.slice(1024, 2048).some((b) => b !== 0);
        }
        if (!checksumOk) {
            return {
                id: entry.id, ok: false, ms: Date.now() - started,
                error: `amiga ADF invalid: ${adf ? adf.length : "no"} bytes`,
                diagnostics: reply.diagnostics,
            };
        }
        if (entry.amigaMode === "dos") {
            // The HUNK command itself: HUNK_HEADER magic,
            // present beside the DOS ADF that runs it.
            const hunk = reply.hunk;
            const hunkOk = hunk && hunk.length > 40 &&
                hunk[0] === 0 && hunk[1] === 0 && hunk[2] === 0x03 &&
                hunk[3] === 0xf3;
            if (!hunkOk) {
                return {
                    id: entry.id, ok: false, ms: Date.now() - started,
                    error: `amiga-dos HUNK invalid: ${hunk ? hunk.length : "no"} bytes`,
                    diagnostics: reply.diagnostics,
                };
            }
        }
        return {
            id: entry.id, ok: true, ms: Date.now() - started,
            asmBytes: reply.asm.length, programBytes: adf.length,
            progressPhases,
        };
    }
    if (entry.target === "sharp") {
        // The worker assembled the flat LH5801 binary with
        // the compiler's internal assembler; dasm never
        // sees this target. Budget: honest 1792.
        const binary = reply.binary;
        if (!binary || binary.length === 0 || binary.length > 1792 ||
            reply.sharpOrigin !== 0x4100 ||
            reply.sharpBytes !== binary.length) {
            return {
                id: entry.id, ok: false, ms: Date.now() - started,
                error: `sharp binary invalid: ${binary && binary.length} bytes ` +
                    `at ${reply.sharpOrigin}`,
                diagnostics: reply.diagnostics,
            };
        }
        return {
            id: entry.id, ok: true, ms: Date.now() - started,
            asmBytes: reply.asm.length, programBytes: binary.length,
            progressPhases,
        };
    }
    const assembled = dasm(reply.asm, entry.target === "vcs"
        ? { format: 3, quick: true, machine: "atari2600" }
        : { format: 1, quick: true });
    const errorLines = assembled.output.filter((line) => /error/i.test(line));
    if (errorLines.length > 0 || !assembled.data || assembled.data.length === 0) {
        return {
            id: entry.id, ok: false, ms: Date.now() - started,
            error: "dasm: " + errorLines.slice(0, 3).join(" | "),
            diagnostics: reply.diagnostics,
        };
    }
    if (entry.target === "vcs" && assembled.data.length !== 4096) {
        return {
            id: entry.id, ok: false, ms: Date.now() - started,
            error: `vcs ROM is ${assembled.data.length} bytes, not 4096`,
            diagnostics: reply.diagnostics,
        };
    }
    return {
        id: entry.id, ok: true, ms: Date.now() - started,
        asmBytes: reply.asm.length, programBytes: assembled.data.length,
        progressPhases,
        ...(returnAsm ? { asm: reply.asm, caxx: reply.caxx } : {}),
    };
}

// Catalog child mode: layer 3 spawns copies of this script, each
// checking a chunk of entries and reporting one JSON line per entry.
// Compiling the whole catalog sequentially would make the deploy gate
// needlessly slow; entries are independent.
if (process.env.CAZZILLO_SMOKE_CATALOG_IDS) {
    const ids = process.env.CAZZILLO_SMOKE_CATALOG_IDS.split(",").filter(Boolean);
    for (const id of ids) {
        const entry = catalog.find((e) => e.id === id);
        if (!entry) {
            console.log(JSON.stringify({ id, ok: false, ms: 0, error: "not in catalog" }));
            continue;
        }
        try {
            console.log(JSON.stringify(await compileCatalogEntry(entry)));
        } catch (e) {
            console.log(JSON.stringify({
                id, ok: false, ms: 0,
                error: String(e && e.message ? e.message : e),
            }));
        }
    }
    process.exit(0);
}

// ---- Layer 1: compiler worker bundle + browser dasm under Node ----

let reply = null;
const layer1Progress = [];
globalThis.self = {
    postMessage: (message) => {
        if (message.type === "progress") layer1Progress.push(message.progress);
        else reply = message;
    },
};
await import(join(distDir, "compiler-worker.js"));

const files = { ...vfs.files, "/main.cazz": vfs.example };
await globalThis.self.onmessage({
    data: { files, entry: "/main.cazz", target: "c64" },
});

if (!reply || !reply.ok) {
    console.error("smoke: compile failed:", reply && reply.message);
    for (const d of (reply && reply.diagnostics) || []) {
        console.error(`  ${d.filename}:${d.row}:${d.col}: ${d.message}`);
    }
    process.exit(1);
}
console.log(`smoke: cazzillo -> asm ok (${reply.asm.length} bytes, ${reply.ms.toFixed(0)} ms)`);
// Quiet compilation with honest progress: phase stream present, in
// pipeline order, with real counters; no debug log lines at all.
{
    const phases = layer1Progress.map((p) => p.phase);
    for (const expected of ["tokenizing", "parsing", "checking", "generating"]) {
        if (!phases.includes(expected)) {
            fail(`progress stream missing phase ${expected}: ${phases.join(",")}`);
        }
    }
    const parsing = layer1Progress.find((p) => p.phase === "parsing" && p.tokens);
    if (!parsing || parsing.tokens < 100) {
        fail(`parsing progress has no real token count: ${JSON.stringify(layer1Progress)}`);
    }
    const generating = layer1Progress.filter((p) => p.phase === "generating" && p.nodesTotal);
    if (generating.length === 0 ||
        generating.some((p) => p.nodesCompiled > p.nodesTotal)) {
        fail(`generating progress counters wrong: ${JSON.stringify(generating)}`);
    }
    // Per-file expansion progress: at least the entry file
    // finishes with a fileDone event carrying its final
    // attributed macro count and expansion time (library
    // files served from the in-process cache emit none).
    const fileDone = layer1Progress.filter((p) => p.fileDone);
    if (fileDone.length === 0
        || fileDone.some((p) => !p.file || !p.file.endsWith(".cazz")
            || typeof p.fileMacrosExpanded !== "number"
            || typeof p.fileMs !== "number" || p.fileMs < 0)) {
        fail(`progress stream has no valid fileDone event: ${JSON.stringify(fileDone)}`);
    }
    if ("logLines" in reply) {
        fail("worker result still carries suppressed-debug-line counting; quiet mode should not generate them");
    }
    console.log(`smoke: progress stream ok (${layer1Progress.length} throttled updates, ` +
        `${parsing.tokens} tokens, phases ${[...new Set(phases)].join(" -> ")})`);
}

// quick: true matches the page (the wrapper's list-file parser
// crashes on our assembly); result.success is not trustworthy, so
// scan the output for errors like the page does.
const result = dasm(reply.asm, { format: 1, quick: true });
const errorLines = result.output.filter((line) => /error/i.test(line));
if (errorLines.length > 0 || !result.data || result.data.length === 0) {
    console.error("smoke: dasm failed:");
    for (const line of errorLines.slice(0, 20)) console.error("  " + line);
    process.exit(1);
}

// A C64 .prg starts with its little-endian load address ($0801).
const loadAddress = result.data[0] | (result.data[1] << 8);
if (loadAddress !== 0x0801 || result.data.length < 1024) {
    fail(`suspicious .prg: ${result.data.length} bytes, load address $${loadAddress.toString(16)}`);
}
const prgMd5 = createHash("md5").update(result.data).digest("hex");
console.log(`smoke: dasm -> prg ok (${result.data.length} bytes, load address $0801, md5 ${prgMd5})`);
console.log(`smoke: compiler ${vfs.branch} @ ${vfs.commit}`);

// ---- Layer 1b: prebuilt .caxx snapshots seed the worker ----

{
    const startup = catalog.find((e) => e.id === vfs.startupId);
    if (!startup || !Array.isArray(startup.caxx) || startup.caxx.length === 0) {
        fail(`startup entry ${vfs.startupId} lists no prebuilt .caxx snapshots`);
    }
    for (const entry of catalog) {
        for (const path of entry.caxx || []) {
            try {
                readFileSync(join(distDir, path), "utf8");
            } catch {
                fail(`catalog entry ${entry.id} lists missing snapshot ${path}`);
            }
        }
        if (entry.kind === "demo" && (!entry.caxx || entry.caxx.length === 0)) {
            fail(`demo ${entry.id} has no prebuilt .caxx snapshot`);
        }
    }
    const seed = startup.caxx.map(
        (path) => readFileSync(join(distDir, path), "utf8"));
    const seeded = await compileCatalogEntry(
        startup, { caxxSeed: seed }, true);
    if (!seeded.ok || seeded.caxx !== "hit" || seeded.asm !== reply.asm) {
        fail(`seeded startup compile not a byte-identical hit: `
            + `ok=${seeded.ok} caxx=${seeded.caxx} `
            + `asmSame=${seeded.asm === reply.asm} ${seeded.error || ""}`);
    }
    const edited = await compileCatalogEntry(
        { ...startup, source: startup.source + "\n; smoke edit\n" },
        { caxxSeed: seed }, true);
    if (!edited.ok || edited.caxx === "hit" || edited.asm !== reply.asm) {
        fail(`edited seeded compile wrong: ok=${edited.ok} `
            + `caxx=${edited.caxx} asmSame=${edited.asm === reply.asm} `
            + `${edited.error || ""}`);
    }
    // Touch a library the seeded snapshots were built
    // from: the new definition must resolve, proving the
    // stale snapshots missed instead of being served.
    const touchedFiles = {
        ...vfs.files,
        "/lib/std.cazz": vfs.files["/lib/std.cazz"]
            + "\n'smoke-seed-marker 123\n",
        "/main.cazz": 'include "lib/std.cazz"\nprint smoke-seed-marker\n',
    };
    const touched = await compileCatalogEntry(
        { ...startup, source: touchedFiles["/main.cazz"] },
        { caxxSeed: seed, files: touchedFiles }, true);
    if (!touched.ok || touched.caxx === "hit") {
        fail(`touched library did not invalidate seeded snapshots: `
            + `ok=${touched.ok} caxx=${touched.caxx} ${touched.error || ""}`);
    }
    console.log(`smoke: prebuilt .caxx ok (startup hit ${seeded.ms} ms `
        + `vs cold ${reply.ms.toFixed(0)} ms, edited ${edited.ms} ms, `
        + `touched library rebuilt)`);
}

// ---- Layer 2: dist/main.js init + Run without Node globals ----

function makeElement(id) {
    const classes = new Set();
    return {
        id,
        textContent: id === "version" ? "loading compiler info..." : "",
        value: "",
        checked: true,
        disabled: false,
        hidden: id === "download" || id === "download-asm",
        href: "#",
        download: "",
        src: "",
        scrollTop: 0,
        scrollHeight: 0,
        children: [],
        listeners: {},
        attrs: {},
        style: {
            setProperty(name, value) { this[name] = value; },
        },
        classList: {
            toggle(name, force) {
                if (force === undefined ? !classes.has(name) : force) classes.add(name);
                else classes.delete(name);
            },
            contains(name) { return classes.has(name); },
        },
        appendChild(child) { this.children.push(child); return child; },
        replaceChildren(...kids) { this.children = [...kids]; },
        addEventListener(type, fn) { this.listeners[type] = fn; },
        removeEventListener(type, fn) {
            if (this.listeners[type] === fn) delete this.listeners[type];
        },
        setAttribute(name, value) { this.attrs[name] = value; },
        setPointerCapture() {},
        getBoundingClientRect() { return { left: 0, width: 1000 }; },
    };
}
const els = {};
for (const id of [
    "editor", "source", "run", "allow-selfmod", "target", "console", "asm", "emulator", "emulator-status",
    "download", "download-asm", "version", "demo-menu", "example-menu", "current",
    "layout", "divider", "toggle-emulator", "vic20-ram", "vic20-ram-label",
    "amiga-mode", "amiga-mode-label", "download-hunk",
    "sharp-rom", "sharp-rom-label", "sharp-compact", "sharp-compact-label",
    "emulator-pc1500",
]) {
    els[id] = makeElement(id);
}
const fakeBody = makeElement("body");
const fakeStorage = new Map([
    // A returning user: wide editor, emulator panel collapsed.
    ["cazzillo-studio-layout", JSON.stringify({ editorPercent: 65, emulatorCollapsed: true })],
]);
const fakeLocalStorage = {
    getItem: (key) => fakeStorage.has(key) ? fakeStorage.get(key) : null,
    setItem: (key, value) => { fakeStorage.set(key, String(value)); },
};
// The menus start with their placeholder option in index.html.
els["vic20-ram"].value = "16k";
els["amiga-mode"].value = "bare";
els["sharp-rom"].value = "A03";
els["sharp-compact"].checked = false;
els["demo-menu"].children.push({ value: "", textContent: "Choose a demo..." });
els["example-menu"].children.push({ value: "", textContent: "Choose an example..." });

const capturedBlobs = [];
class FakeBlob {
    constructor(parts) { this.parts = parts; capturedBlobs.push(this); }
}

// A Worker stand-in that runs the real compiler-worker bundle in its
// own vm context. The page reuses one compiler worker across Runs
// (its in-process .caxx cache must survive: an include chain no
// prebuilt seed covers builds once, then hits), so instances are
// counted and the second Run below asserts no respawn happened.
let fakeWorkerCount = 0;
class FakeWorker {
    constructor(url) {
        fakeWorkerCount++;
        if (url !== "compiler-worker.js") throw new Error("unexpected worker url " + url);
        const workerSelf = {
            postMessage: (message) => { if (this.onmessage) this.onmessage({ data: message }); },
        };
        this.workerSelf = workerSelf;
        const sandbox = {
            console, performance, setTimeout, clearTimeout,
            TextEncoder, TextDecoder, URL,
            self: workerSelf,
        };
        sandbox.globalThis = sandbox;
        const context = vm.createContext(sandbox);
        const code = readFileSync(join(distDir, "compiler-worker.js"), "utf8");
        const mod = new vm.SourceTextModule(code, { context });
        this.ready = mod.link(() => { throw new Error("unexpected import in worker bundle"); })
            .then(() => mod.evaluate());
    }
    postMessage(data) {
        this.ready.then(() => this.workerSelf.onmessage({ data }));
    }
    terminate() {}
}

let blobCount = 0;
let confirmAnswer = true;
const pageSandbox = {
    console, performance, setTimeout, clearTimeout,
    TextEncoder, TextDecoder,
    Blob: FakeBlob,
    URL: {
        createObjectURL: () => `blob:smoke-${++blobCount}`,
        revokeObjectURL: () => {},
    },
    document: {
        body: fakeBody,
        getElementById: (id) => els[id],
        createElement: () => makeElement(""),
    },
    localStorage: fakeLocalStorage,
    fetch: async (url) => {
        if (url === "vfs.json") return { json: async () => vfs };
        if (url === "examples.json") return { json: async () => ({ entries: catalog }) };
        if (url.startsWith("caxx/")) {
            return {
                ok: true,
                text: async () => readFileSync(join(distDir, url), "utf8"),
            };
        }
        throw new Error("unexpected fetch " + url);
    },
    Worker: FakeWorker,
    confirm: () => confirmAnswer,
    addEventListener: (type, fn) => { pageListeners[type] = fn; },
};
const pageListeners = {};
pageSandbox.window = pageSandbox;
pageSandbox.self = pageSandbox;
pageSandbox.globalThis = pageSandbox;
// Deliberately NO process, Buffer, require, module, __dirname: a real
// browser has none of them, and main.js must initialise without.

const pageContext = vm.createContext(pageSandbox);
try {
    const code = readFileSync(join(distDir, "main.js"), "utf8");
    const mod = new vm.SourceTextModule(code, { context: pageContext });
    await mod.link((specifier) => {
        // The CodeMirror chunk is exercised for real in layer 4
        // (jsdom). Here it deliberately fails to load, proving init,
        // menus and Run survive on the textarea fallback.
        if (specifier === "./editor.js") {
            throw new Error("simulated editor chunk failure");
        }
        throw new Error("unexpected import in main bundle: " + specifier);
    });
    await mod.evaluate();
} catch (e) {
    fail(`main.js crashed at import time in a browser-like environment: ${e && e.message ? e.message : e}`);
}

// init() is async (fetch vfs.json); give it a bounded chance to settle.
for (let i = 0; i < 100 && !pageSandbox.__studio; i++) {
    await new Promise((r) => setTimeout(r, 20));
}
if (!pageSandbox.__studio) {
    fail(`page init did not complete: version=${JSON.stringify(els.version.textContent)} ` +
        `source=${els.source.value.length} chars console=${JSON.stringify(els.console.textContent)}`);
}
if (!els.version.textContent.includes(vfs.commit)) {
    fail(`version stamp not set from vfs.json: ${JSON.stringify(els.version.textContent)}`);
}
if (els.source.value !== vfs.example) {
    fail("editor does not contain the startup example after init");
}
if (!els.console.textContent.includes("studio ready")) {
    fail(`init did not log readiness; console: ${JSON.stringify(els.console.textContent)}`);
}
// Menus list only the selected target's entries: at init that
// is the C64, so the VCS demos are not in the demo menu yet.
const demoCount = catalog.filter((e) => e.kind === "demo" && (e.target || "c64") === "c64").length;
const exampleCount = catalog.filter((e) => e.kind === "example" && (e.target || "c64") === "c64").length;
if (els["demo-menu"].children.length !== demoCount + 1 ||
    els["example-menu"].children.length !== exampleCount + 1) {
    fail(`menus not populated from catalog: ${els["demo-menu"].children.length} demo options, ` +
        `${els["example-menu"].children.length} example options for ${demoCount}+${exampleCount} entries`);
}
if (els["demo-menu"].value !== vfs.startupId || !els.current.textContent.includes("Plasma")) {
    fail(`startup demo not reflected in menu/current: menu=${JSON.stringify(els["demo-menu"].value)} ` +
        `current=${JSON.stringify(els.current.textContent)}`);
}
// mountEditor() runs after __studio is exposed; wait for its outcome.
for (let i = 0; i < 100 && !els.console.textContent.includes("plain textarea"); i++) {
    await new Promise((r) => setTimeout(r, 20));
}
if (!els.console.textContent.includes("editor failed to load, using plain textarea")) {
    fail(`editor failure not surfaced with textarea fallback; console:\n${els.console.textContent}`);
}
if (els.source.hidden) {
    fail("textarea fallback hidden even though the editor chunk failed");
}
console.log(`smoke: page init ok without Node globals (version stamp, ${demoCount} demos + ${exampleCount} examples in menus, textarea fallback)`);

// Emulator prewarm: init points the iframe at the idle program and
// shows the loading overlay; the start callback marks the live
// instance ready for fast in-place loads, without claiming a
// program is running.
if (!els.emulator.src.startsWith("emulator.html?prewarm=1&prg=") ||
    !decodeURIComponent(els.emulator.src.split("prg=")[1]).startsWith("blob:")) {
    fail(`emulator prewarm src not set: ${JSON.stringify(els.emulator.src)}`);
}
if (els["emulator-status"].hidden || els["emulator-status"].textContent !== "Loading emulator...") {
    fail("emulator prewarm overlay not shown");
}
if (capturedBlobs.length !== 1 || capturedBlobs[0].parts[0][0] !== 0x01 ||
    capturedBlobs[0].parts[0][1] !== 0x08) {
    fail("prewarm idle program Blob missing or not a .prg at $0801");
}
const prewarmSrc = els.emulator.src;
els.emulator.contentWindow = {};
pageListeners.message({
    data: { type: "cazzillo-emulator-started", prewarm: true },
    source: els.emulator.contentWindow,
});
if (!pageSandbox.__studio.emulatorReady ||
    !els.console.textContent.includes("emulator ready (VICE x64sc preloaded")) {
    fail(`prewarm start not recorded as emulator ready; console:\n${els.console.textContent}`);
}
if (!els["emulator-status"].hidden) {
    fail("emulator overlay still visible after prewarm start");
}
console.log("smoke: emulator prewarm ok (idle program, ready for fast load)");

// Resizable layout: persisted width/collapsed state restored at
// init, divider drag and keyboard resize, collapse toggling that
// never touches the iframe src or the live emulator instance.
if (pageSandbox.__studio.editorPercent !== 65 ||
    pageSandbox.__studio.emulatorCollapsed !== true ||
    els.layout.style["--editor-width"] !== "65%" ||
    !fakeBody.classList.contains("emulator-collapsed") ||
    els["toggle-emulator"].textContent !== "Show emulator") {
    fail("persisted layout not restored at init");
}
els.divider.listeners.pointerdown({
    preventDefault() {}, pointerId: 1, clientX: 400,
});
els.divider.listeners.pointermove({ clientX: 420 });
els.divider.listeners.pointerup({});
if (pageSandbox.__studio.editorPercent !== 42 ||
    els.layout.style["--editor-width"] !== "42%" ||
    JSON.parse(fakeStorage.get("cazzillo-studio-layout")).editorPercent !== 42) {
    fail("divider drag did not resize and persist the editor width");
}
els.divider.listeners.keydown({ key: "ArrowRight", preventDefault() {} });
if (pageSandbox.__studio.editorPercent !== 44) {
    fail("divider keyboard resize did not apply");
}
els["toggle-emulator"].listeners.click();
if (pageSandbox.__studio.emulatorCollapsed !== false ||
    fakeBody.classList.contains("emulator-collapsed") ||
    els["toggle-emulator"].textContent !== "Hide emulator" ||
    els.emulator.src !== prewarmSrc ||
    !pageSandbox.__studio.emulatorReady) {
    fail("expanding the emulator panel disturbed the live instance");
}
els["toggle-emulator"].listeners.click();
if (pageSandbox.__studio.emulatorCollapsed !== true ||
    els.emulator.src !== prewarmSrc ||
    JSON.parse(fakeStorage.get("cazzillo-studio-layout")).emulatorCollapsed !== true) {
    fail("collapsing the emulator panel touched the iframe or did not persist");
}
console.log("smoke: resizable layout ok (persisted restore, divider drag/keys, collapse keeps instance)");
// The Run below must auto-expand the collapsed panel: a hidden
// iframe may have its frame loop paused, stalling verification.

// Simulated Run click: compile in the (fake) worker, assemble with
// the page's dasm, then fast-load the .prg into the live emulator
// instance -- iframe untouched, verified load logged with timing.
let fastLoadBytes = null;
els.emulator.contentWindow.__cazzillo = {
    loadProgram: async (bytes) => {
        fastLoadBytes = bytes;
        return { verified: true, ms: 42, method: "inject" };
    },
};
await els.run.listeners.click();
for (const expected of [
    "compiled in ", "bytes of assembly", "prebuilt library snapshot hit",
    "assembled in ", "bytes .prg",
    "program running (loaded in ", "direct RAM injection",
]) {
    if (!els.console.textContent.includes(expected)) {
        fail(`Run console missing phase line ${JSON.stringify(expected)}; console:\n${els.console.textContent}`);
    }
}
if (/debug log lines|After executing|macro .* expanded as/.test(els.console.textContent)) {
    fail(`compiler debug output leaked into the studio console:\n${els.console.textContent}`);
}
if (els.emulator.src !== prewarmSrc) {
    fail(`fast load touched the emulator iframe src: ${JSON.stringify(els.emulator.src)}`);
}
if (pageSandbox.__studio.emulatorCollapsed !== false) {
    fail("Run did not auto-expand the collapsed emulator panel");
}
if (!els["emulator-status"].hidden) {
    fail("emulator loading overlay still visible after fast program start");
}
if (els.download.hidden || els["download-asm"].hidden) {
    fail("download links still hidden after a successful Run");
}
if (els.download.download !== "plasma.prg" || els["download-asm"].download !== "plasma.asm") {
    fail(`download names not derived from current program: ` +
        `${JSON.stringify(els.download.download)}, ${JSON.stringify(els["download-asm"].download)}`);
}
if (capturedBlobs.length !== 3) {
    fail(`expected idle + asm + prg Blobs, got ${capturedBlobs.length}`);
}
const pageAsm = capturedBlobs[1].parts.join("");
if (pageAsm !== els.asm.textContent || !pageAsm.includes("processor 6502")) {
    fail("asm download Blob does not contain the generated assembly");
}
const pagePrg = Buffer.concat(capturedBlobs[2].parts.map((p) => Buffer.from(p)));
const pagePrgMd5 = createHash("md5").update(pagePrg).digest("hex");
if (pagePrgMd5 !== prgMd5) {
    fail(`page Run .prg differs from layer 1: ${pagePrg.length} bytes md5 ${pagePrgMd5} vs ${prgMd5}`);
}
if (!fastLoadBytes ||
    createHash("md5").update(Buffer.from(fastLoadBytes)).digest("hex") !== prgMd5) {
    fail("fast load did not receive the exact .prg bytes");
}
console.log(`smoke: page Run ok (compile -> dasm -> asm/prg Blobs -> fast in-place load, md5 ${pagePrgMd5})`);

// Fallback: an unverified fast load reloads the iframe the classic
// way, with the reason in the console and the overlay up until the
// emulator page reports the actual start.
els.emulator.contentWindow.__cazzillo = {
    loadProgram: async () => ({ verified: false, ms: 4000 }),
};
await els.run.listeners.click();
if (fakeWorkerCount !== 1) {
    fail(`compiler worker respawned across Runs (${fakeWorkerCount} instances); `
        + "its in-process .caxx cache would rebuild unseeded library chains every Run");
}
if (!els.console.textContent.includes("fast program load not verified; reloading the emulator")) {
    fail(`unverified fast load not reported; console:\n${els.console.textContent}`);
}
// Classic path boots the idle program first so a clean snapshot
// can be captured and the pending program injected into it.
if (!els.emulator.src.startsWith("emulator.html?prewarm=1&prg=") ||
    !decodeURIComponent(els.emulator.src.split("prg=")[1]).startsWith("blob:")) {
    fail(`fallback iframe src not set to the idle Blob URL: ${JSON.stringify(els.emulator.src)}`);
}
if (els["emulator-status"].hidden || els["emulator-status"].textContent !== "Loading program...") {
    fail("emulator loading overlay not shown during fallback reload");
}
if (pageSandbox.__studio.emulatorReady) {
    fail("emulator still marked ready during classic reload");
}
// Idle boot ready -> pending injection attempted -> still
// unverified -> last resort: boot the program file itself.
await pageListeners.message({
    data: { type: "cazzillo-emulator-started", prewarm: true },
    source: els.emulator.contentWindow,
});
if (!els.emulator.src.startsWith("emulator.html?prg=") ||
    !decodeURIComponent(els.emulator.src.slice("emulator.html?prg=".length)).startsWith("blob:")) {
    fail(`last-resort iframe src not set to the prg Blob URL: ${JSON.stringify(els.emulator.src)}`);
}
pageListeners.message({
    data: { type: "cazzillo-emulator-started", prewarm: false },
    source: els.emulator.contentWindow,
});
if (!pageSandbox.__studio.emulatorReady || !els["emulator-status"].hidden) {
    fail("classic reload start did not restore emulator ready state");
}
console.log("smoke: fast-load fallback ok (unverified -> idle boot -> inject retry -> program boot -> ready)");

// Menu loading: unsaved changes + confirm "no" keeps the editor and
// restores the menu; confirm "yes" loads the entry and sets the
// allow-selfmod checkbox from its declaration (n-queens declares
// none, so off), without auto-running. There is no zp checkbox.
const nQueens = catalog.find((e) => e.id === "n-queens");
els.source.value = "; unsaved edit\n";
confirmAnswer = false;
els["example-menu"].value = "n-queens";
els["example-menu"].listeners.change();
if (els.source.value !== "; unsaved edit\n" || els["example-menu"].value !== "") {
    fail("menu load ignored a negative unsaved-changes confirm");
}
confirmAnswer = true;
els["example-menu"].value = "n-queens";
els["example-menu"].listeners.change();
if (els.source.value !== nQueens.source ||
    els["allow-selfmod"].checked !== (nQueens.allowSelfmod === true) ||
    els.zp !== undefined ||
    pageSandbox.__studio.currentEntry.id !== "n-queens") {
    fail("menu load did not install the selected example and its allow-selfmod flag");
}
if (pageSandbox.__studio.runCount !== 2) {
    fail("menu load auto-ran the program; loading must not run");
}
console.log("smoke: menu load ok (confirm guard, allow-selfmod flag applied, no zp checkbox, no auto-run)");

// Negative: a compile error ends the compiling phase with the
// diagnostic in the console and no status line left hanging.
els.source.value = "parola-inesistente-xyz\n";
await els.run.listeners.click();
if (!els.console.textContent.includes("compilation failed in ") ||
    !els.console.textContent.includes("unknown word 'parola-inesistente-xyz'")) {
    fail(`compile error not reported with phase outcome; console:\n${els.console.textContent}`);
}
if (els.console.textContent.trimEnd().endsWith("...")) {
    fail(`status line left hanging after compile error; console:\n${els.console.textContent}`);
}
console.log("smoke: compile error ok (diagnostic shown, no hanging status line)");

// Fallback on exception: a throwing fast load also reloads the
// iframe classically instead of leaving the old program running.
els.source.value = vfs.example;
els.emulator.contentWindow.__cazzillo = {
    loadProgram: async () => { throw new Error("simulated core failure"); },
};
const srcBeforeThrow = els.emulator.src;
await els.run.listeners.click();
if (!els.console.textContent.includes("fast program load failed (simulated core failure); reloading the emulator")) {
    fail(`throwing fast load not reported; console:\n${els.console.textContent}`);
}
if (els.emulator.src === srcBeforeThrow ||
    !els.emulator.src.startsWith("emulator.html?prewarm=1&prg=")) {
    fail(`throwing fast load did not fall back to idle boot: ${JSON.stringify(els.emulator.src)}`);
}
await pageListeners.message({
    data: { type: "cazzillo-emulator-started", prewarm: true },
    source: els.emulator.contentWindow,
});
if (!els.emulator.src.startsWith("emulator.html?prg=")) {
    fail(`throwing injection after idle boot did not boot the program file: ${JSON.stringify(els.emulator.src)}`);
}
pageListeners.message({
    data: { type: "cazzillo-emulator-started", prewarm: false },
    source: els.emulator.contentWindow,
});
console.log("smoke: fast-load exception fallback ok");

// VCS target through the page, the way a user drives it: the
// target selector itself switches the machine -- menus
// regenerated with only the VCS entries, Stella iframe booted
// on the idle cartridge, zp-registers locked, stale C64
// downloads hidden, unsaved editor source kept. Then the VCS
// demo from the regenerated menu: Run compiles with target
// vcs, assembles a 4096-byte .bin ROM, offers it as download
// and boots the Stella iframe (no C64 fast load, no
// injection). The Stella start message ends the loading
// phase. Switching the selector back to the C64 regenerates
// the C64 menus and prewarms VICE again, and its Run must
// take the classic C64 boot -- the fast load must not fire
// into the Stella iframe.
{
    const vcsDemo = catalog.find((e) => e.id === "vcs-rainbow");
    if (!vcsDemo || vcsDemo.target !== "vcs" || vcsDemo.file !== null) {
        fail(`vcs demo missing/malformed in catalog: ${JSON.stringify(vcsDemo && { ...vcsDemo, source: undefined })}`);
    }
    confirmAnswer = true;
    // The editor holds unsaved C64 source at this point (the
    // fast-load exception Run above): a target switch must
    // keep it, not replace it with a VCS demo.
    const keptSource = els.source.value;
    els.target.value = "vcs";
    els.target.listeners.change();
    const vcsDemoCount = catalog.filter((e) => e.kind === "demo" && e.target === "vcs").length;
    const vcsExampleCount = catalog.filter((e) => e.kind === "example" && e.target === "vcs").length;
    if (pageSandbox.__studio.target !== "vcs" || els.zp !== undefined ||
        els["demo-menu"].children.length !== vcsDemoCount + 1 ||
        els["example-menu"].children.length !== vcsExampleCount + 1 ||
        !els["demo-menu"].children.some((o) => o.value === "vcs-rainbow") ||
        els["demo-menu"].children.some((o) => o.value === "plasma") ||
        pageSandbox.__studio.emulatorSystem !== "vcs" ||
        !els.emulator.src.startsWith("emulator-vcs.html?rom=") ||
        els.source.value !== keptSource || !els.download.hidden ||
        !els.console.textContent.includes("target: Atari VCS")) {
        fail(`target selector did not switch menus/emulator to VCS; ` +
            `demo options=${els["demo-menu"].children.map((o) => o.value).join(",")} ` +
            `example options=${els["example-menu"].children.length} ` +
            `emulator=${JSON.stringify(els.emulator.src)} console:\n${els.console.textContent}`);
    }
    console.log("smoke: target selector ok (VCS menus regenerated, Stella idle cartridge, unsaved source kept)");
    els["demo-menu"].value = "vcs-rainbow";
    els["demo-menu"].listeners.change();
    if (pageSandbox.__studio.target !== "vcs" || els.target.value !== "vcs" ||
        els.zp !== undefined || els.source.value !== vcsDemo.source ||
        !els.current.textContent.includes("inline source") ||
        !els.download.hidden) {
        fail(`vcs demo load did not switch target/hide stale downloads; ` +
            `target=${pageSandbox.__studio.target} current=${JSON.stringify(els.current.textContent)}`);
    }
    await els.run.listeners.click();
    for (const expected of [
        "target vcs", "4096 bytes .bin ROM", "loading the ROM into Stella",
    ]) {
        if (!els.console.textContent.includes(expected)) {
            fail(`VCS Run console missing ${JSON.stringify(expected)}; console:\n${els.console.textContent}`);
        }
    }
    if (els.download.hidden || els.download.download !== "vcs-rainbow.bin" ||
        els.download.textContent !== "download .bin ROM") {
        fail(`VCS download not offered as .bin ROM: hidden=${els.download.hidden} ` +
            `name=${JSON.stringify(els.download.download)} label=${JSON.stringify(els.download.textContent)}`);
    }
    const romBlob = capturedBlobs[capturedBlobs.length - 1];
    const romBytes = Buffer.concat(romBlob.parts.map((part) => Buffer.from(part)));
    if (romBytes.length !== 4096) {
        fail(`VCS ROM Blob is ${romBytes.length} bytes, not 4096`);
    }
    if (!els.emulator.src.startsWith("emulator-vcs.html?rom=") ||
        !decodeURIComponent(els.emulator.src.slice("emulator-vcs.html?rom=".length)).startsWith("blob:")) {
        fail(`VCS Run did not boot the Stella iframe: ${JSON.stringify(els.emulator.src)}`);
    }
    if (pageSandbox.__studio.emulatorReady || els["emulator-status"].hidden) {
        fail("VCS loading state wrong before the Stella start message");
    }
    pageListeners.message({
        data: { type: "cazzillo-emulator-started", system: "vcs" },
        source: els.emulator.contentWindow,
    });
    if (!pageSandbox.__studio.emulatorReady || !els["emulator-status"].hidden ||
        !els.console.textContent.includes("VCS program running in Stella")) {
        fail(`Stella start message not recorded; console:\n${els.console.textContent}`);
    }
    console.log("smoke: VCS page Run ok (target switch, 4096-byte .bin, Stella iframe)");

    // Back to C64 through the selector: menus regenerated with
    // the C64 entries, VICE prewarm restarted, and -- the
    // editor holding the unmodified VCS demo -- the first C64
    // demo loaded so editor, menus and machine agree. The
    // fast load must not fire into Stella.
    els.target.value = "c64";
    els.target.listeners.change();
    if (pageSandbox.__studio.target !== "c64" || els.zp !== undefined ||
        !els.download.hidden ||
        els["demo-menu"].children.length !== demoCount + 1 ||
        els["example-menu"].children.length !== exampleCount + 1 ||
        els["demo-menu"].children.some((o) => o.value === "vcs-rainbow") ||
        pageSandbox.__studio.emulatorSystem !== "c64" ||
        pageSandbox.__studio.emulatorReady ||
        !els.emulator.src.startsWith("emulator.html?prewarm=1&prg=") ||
        pageSandbox.__studio.currentEntry.id !== "plasma" ||
        els["demo-menu"].value !== "plasma") {
        fail("switching the selector back to C64 did not restore menus/emulator/demo");
    }
    console.log("smoke: target selector back to C64 ok (menus regenerated, VICE prewarm, first demo loaded)");
    els.emulator.contentWindow.__cazzillo = {
        loadProgram: async () => ({ verified: true, ms: 1, method: "inject" }),
    };
    await els.run.listeners.click();
    if (!els.emulator.src.startsWith("emulator.html?prewarm=1&prg=")) {
        fail(`C64 Run after VCS did not classic-boot the C64 emulator: ${JSON.stringify(els.emulator.src)}`);
    }
    await pageListeners.message({
        data: { type: "cazzillo-emulator-started", prewarm: true },
        source: els.emulator.contentWindow,
    });
    if (!pageSandbox.__studio.emulatorReady || !els["emulator-status"].hidden) {
        fail("C64 program did not start after returning from VCS");
    }
    console.log("smoke: back to C64 after VCS ok (classic boot, no fast load into Stella)");
}

// emulator-vcs.html wiring, fake window: documented EmulatorJS
// atari2600/stella2014 configuration, .bin game name for the
// extensionless Blob URL, start callback tagged system vcs.
// This proves our page, not the CDN core: live Stella start is
// declared unverified in the page and the studio log.
{
    const html = readFileSync(join(distDir, "emulator-vcs.html"), "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const posted = [];
    const vcsSandbox = {
        console, URLSearchParams,
        location: { search: "?rom=blob:smoke-rom" },
        parent: { postMessage: (message) => posted.push(message) },
    };
    vcsSandbox.window = vcsSandbox;
    vcsSandbox.globalThis = vcsSandbox;
    vm.runInNewContext(script, vcsSandbox);
    if (vcsSandbox.EJS_core !== "stella2014" ||
        vcsSandbox.EJS_gameUrl !== "blob:smoke-rom" ||
        vcsSandbox.EJS_gameName !== "cazzillo.bin" ||
        !vcsSandbox.EJS_pathtodata.includes("cdn.emulatorjs.org/4.2.3")) {
        fail(`emulator-vcs.html EJS config wrong: core=${vcsSandbox.EJS_core} ` +
            `url=${vcsSandbox.EJS_gameUrl} name=${vcsSandbox.EJS_gameName}`);
    }
    // EJS_defaultControls must be complete: EmulatorJS
    // setupKeys() loops players 0-3 and slots 0-29 and
    // dereferences controls[player][slot]; a partial mapping
    // throws and Stella never starts (regression: arrows-only
    // object). Player 1 needs every slot, players 2-4 must
    // at least exist, arrows/fire must be the VCS mapping.
    const controls = vcsSandbox.EJS_defaultControls;
    const controlsOk = controls &&
        [0, 1, 2, 3].every((p) => controls[p] && typeof controls[p] === "object") &&
        Array.from({ length: 30 }, (_, slot) => slot)
            .every((slot) => controls[0][slot] &&
                typeof controls[0][slot].value === "string") &&
        controls[0][4].value === "up arrow" &&
        controls[0][5].value === "down arrow" &&
        controls[0][6].value === "left arrow" &&
        controls[0][7].value === "right arrow" &&
        controls[0][8].value === "z" &&
        controls[0][8].value2 === "BUTTON_1";
    if (!controlsOk) {
        fail(`emulator-vcs.html EJS_defaultControls incomplete: ` +
            JSON.stringify(controls));
    }
    vcsSandbox.EJS_onGameStart();
    if (posted.length !== 1 || posted[0].type !== "cazzillo-emulator-started" ||
        posted[0].system !== "vcs") {
        fail(`emulator-vcs.html start message wrong: ${JSON.stringify(posted)}`);
    }
    console.log("smoke: emulator-vcs.html ok (stella2014 config, vcs start message; CDN core not exercised)");
}

// VIC-20 target through the page: the demo entry carries its
// 3k RAM layout, and the layout must reach the emulator
// iframe (?ram=3k), not just the compiler -- the vice_xvic
// core defaults to an unexpanded machine, where a 3k-layout
// program (load address $0401) shows a white screen with
// garbled text. Regression test for that live bug: switch
// to the VIC-20, load the demo from the menu, Run, and
// check the xvic iframe boot carries the layout, the .prg
// download is offered, and the start message lands. The
// emulator-vic20.html half (layout -> core option) is
// checked with a fake window below.
{
    const vic20Demo = catalog.find((e) => e.id === "vic20-demo");
    if (!vic20Demo || vic20Demo.target !== "vic20" || vic20Demo.vic20Ram !== "3k") {
        fail(`vic20 demo missing/malformed in catalog: ${JSON.stringify(vic20Demo && { ...vic20Demo, source: undefined })}`);
    }
    confirmAnswer = true;
    els.target.value = "vic20";
    els.target.listeners.change();
    if (pageSandbox.__studio.target !== "vic20" ||
        pageSandbox.__studio.emulatorSystem !== "vic20" ||
        !els.emulator.src.startsWith("emulator-vic20.html?ram=") ||
        !els.console.textContent.includes("target: Commodore VIC-20")) {
        fail(`target selector did not switch to VIC-20; ` +
            `emulator=${JSON.stringify(els.emulator.src)} console:\n${els.console.textContent}`);
    }
    els["demo-menu"].value = "vic20-demo";
    els["demo-menu"].listeners.change();
    if (els["vic20-ram"].value !== "3k" ||
        els.source.value !== vic20Demo.source) {
        fail(`vic20 demo load did not set the 3k layout: ram=${els["vic20-ram"].value}`);
    }
    await els.run.listeners.click();
    for (const expected of [
        "target vic20", "RAM layout 3k",
    ]) {
        if (!els.console.textContent.includes(expected)) {
            fail(`VIC-20 Run console missing ${JSON.stringify(expected)}; console:\n${els.console.textContent}`);
        }
    }
    if (!els.emulator.src.startsWith("emulator-vic20.html?ram=3k&prg=") ||
        !decodeURIComponent(els.emulator.src.slice("emulator-vic20.html?ram=3k&prg=".length)).startsWith("blob:")) {
        fail(`VIC-20 Run did not boot xvic with the 3k layout: ${JSON.stringify(els.emulator.src)}`);
    }
    if (els.download.hidden || els.download.download !== "vic20-demo.prg") {
        fail(`VIC-20 download not offered as .prg: hidden=${els.download.hidden} ` +
            `name=${JSON.stringify(els.download.download)}`);
    }
    pageListeners.message({
        data: { type: "cazzillo-emulator-started", system: "vic20" },
        source: els.emulator.contentWindow,
    });
    if (!pageSandbox.__studio.emulatorReady || !els["emulator-status"].hidden ||
        !els.console.textContent.includes("VIC-20 program running in xvic")) {
        fail(`xvic start message not recorded; console:\n${els.console.textContent}`);
    }
    console.log("smoke: VIC-20 page Run ok (3k layout reaches compiler and xvic iframe, .prg download)");
    // Back to the C64 so later layers see the startup machine.
    els.target.value = "c64";
    els.target.listeners.change();
}

// emulator-vic20.html wiring, fake window: every studio RAM
// layout maps to the vice_xvic memory-expansion core option
// (32k layout = blocks 1-3 = the core's 24kB), local
// storage stays off so EmulatorJS keeps defaultOptions,
// and the start callback is tagged system vic20.
{
    const html = readFileSync(join(distDir, "emulator-vic20.html"), "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const expected = {
        "unexpanded": "none", "3k": "3kB", "8k": "8kB",
        "16k": "16kB", "32k": "24kB",
    };
    for (const [layout, expansion] of Object.entries(expected)) {
        const posted = [];
        const vic20Sandbox = {
            console, URLSearchParams,
            location: { search: `?ram=${layout}&prg=blob:smoke-prg` },
            parent: { postMessage: (message) => posted.push(message) },
        };
        vic20Sandbox.window = vic20Sandbox;
        vic20Sandbox.globalThis = vic20Sandbox;
        vm.runInNewContext(script, vic20Sandbox);
        if (vic20Sandbox.EJS_core !== "vice_xvic" ||
            vic20Sandbox.EJS_gameUrl !== "blob:smoke-prg" ||
            vic20Sandbox.EJS_gameName !== "cazzillo.prg" ||
            vic20Sandbox.EJS_disableLocalStorage !== true ||
            !vic20Sandbox.EJS_defaultOptions ||
            vic20Sandbox.EJS_defaultOptions.vice_vic20_memory_expansions !== expansion) {
            fail(`emulator-vic20.html config wrong for layout ${layout}: ` +
                JSON.stringify(vic20Sandbox.EJS_defaultOptions));
        }
        vic20Sandbox.EJS_onGameStart();
        if (posted.length !== 1 || posted[0].system !== "vic20") {
            fail(`emulator-vic20.html start message wrong: ${JSON.stringify(posted)}`);
        }
    }
    console.log("smoke: emulator-vic20.html ok (layout -> vice_vic20_memory_expansions for all 5 layouts)");
}

// Amiga target through the page: switch to the Amiga, load
// the raster demo from the menu, Run, and check the worker
// produced the ADF (no dasm on this path), the .adf
// download is offered, the PUAE iframe boots it, and the
// start message lands. No zp choice exists in the page:
// the m68k backend has no zero-page mode.
{
    const amigaDemo = catalog.find((e) => e.id === "amiga-raster");
    if (!amigaDemo || amigaDemo.target !== "amiga" || amigaDemo.zpRegisters !== false) {
        fail(`amiga demo missing/malformed in catalog: ${JSON.stringify(amigaDemo && { ...amigaDemo, source: undefined })}`);
    }
    confirmAnswer = true;
    els.target.value = "amiga";
    els.target.listeners.change();
    if (pageSandbox.__studio.target !== "amiga" ||
        pageSandbox.__studio.emulatorSystem !== "amiga" ||
        els.zp !== undefined ||
        !els.emulator.src.startsWith("emulator-amiga.html?adf=") ||
        // The idle boot must carry a real blank-ADF Blob:
        // an empty gameUrl makes EmulatorJS download the
        // page HTML as game data and die with ErrnoError.
        !decodeURIComponent(els.emulator.src.slice("emulator-amiga.html?adf=".length)).startsWith("blob:") ||
        !els.console.textContent.includes("target: Commodore Amiga")) {
        fail(`target selector did not switch to Amiga; ` +
            `emulator=${JSON.stringify(els.emulator.src)} console:\n${els.console.textContent}`);
    }
    els["demo-menu"].value = "amiga-raster";
    els["demo-menu"].listeners.change();
    if (els.source.value !== amigaDemo.source) {
        fail("amiga demo load did not put its source in the editor");
    }
    await els.run.listeners.click();
    for (const expected of [
        "target amiga", "901120 bytes .adf", "booting the .adf in PUAE",
    ]) {
        if (!els.console.textContent.includes(expected)) {
            fail(`Amiga Run console missing ${JSON.stringify(expected)}; console:\n${els.console.textContent}`);
        }
    }
    if (!els.emulator.src.startsWith("emulator-amiga.html?adf=") ||
        !decodeURIComponent(els.emulator.src.slice("emulator-amiga.html?adf=".length)).startsWith("blob:")) {
        fail(`Amiga Run did not boot PUAE with the ADF: ${JSON.stringify(els.emulator.src)}`);
    }
    if (els.download.hidden || els.download.download !== "amiga-raster.adf" ||
        els.download.textContent !== "download .adf") {
        fail(`Amiga download not offered as .adf: hidden=${els.download.hidden} ` +
            `name=${JSON.stringify(els.download.download)} label=${JSON.stringify(els.download.textContent)}`);
    }
    const adfBlob = capturedBlobs[capturedBlobs.length - 1];
    const adfBytes = Buffer.concat(adfBlob.parts.map((part) => Buffer.from(part)));
    if (adfBytes.length !== 901120 ||
        adfBytes.toString("latin1", 0, 3) !== "DOS") {
        fail(`Amiga ADF Blob is ${adfBytes.length} bytes without a DOS bootblock`);
    }
    pageListeners.message({
        data: { type: "cazzillo-emulator-started", system: "amiga" },
        source: els.emulator.contentWindow,
    });
    if (!pageSandbox.__studio.emulatorReady || !els["emulator-status"].hidden ||
        !els.console.textContent.includes("Amiga program booting in PUAE on AROS")) {
        fail(`PUAE start message not recorded; console:\n${els.console.textContent}`);
    }
    console.log("smoke: Amiga page Run ok (worker ADF, .adf download, PUAE iframe)");

    // Resident floppy swap: with the core started, later
    // Amiga Runs hand the ADF to the iframe page's swapAdf
    // and must not reload the iframe src (the reload path
    // re-instantiated the core and could boot black).
    const swapCalls = [];
    els.emulator.contentWindow.__cazzilloAmiga = {
        ready: () => true,
        swapAdf: (bytes) => { swapCalls.push(bytes.length); return true; },
    };
    const srcBeforeSwap = els.emulator.src;
    await els.run.listeners.click();
    if (swapCalls.length !== 1 || swapCalls[0] !== 901120 ||
        els.emulator.src !== srcBeforeSwap) {
        fail(`resident Amiga swap not used: calls=${JSON.stringify(swapCalls)} ` +
            `srcChanged=${els.emulator.src !== srcBeforeSwap}`);
    }
    pageListeners.message({
        data: { type: "cazzillo-emulator-swapped", system: "amiga" },
        source: els.emulator.contentWindow,
    });
    if (!pageSandbox.__studio.emulatorReady || !els["emulator-status"].hidden ||
        !els.console.textContent.includes("floppy swapped in the resident PUAE core")) {
        fail(`Amiga swap message not recorded; console:\n${els.console.textContent}`);
    }
    console.log("smoke: resident Amiga floppy swap ok (no iframe reload on later Runs)");

    // AmigaDOS mode through the page: the mode selector
    // swaps the menus to the build-swept command list
    // (demo 185 plus every compilable example), Run of
    // the demo and of 33 n-queens produces HUNK + DOS ADF
    // downloads and boots the Shell disk, and switching
    // back restores the bare-metal demo list.
    const dosEntries = catalog.filter((e) => e.amigaMode === "dos");
    const dosDemo = catalog.find((e) => e.id === "amiga-dos-hello");
    const dosQueens = catalog.find((e) => e.id === "amiga-dos-33_n_queens");
    // The sweep must account for every examples/*.cazz file
    // present: entries + named refusals = the file count,
    // counted here from the repository, not hardcoded --
    // a literal total goes stale the day an example is
    // added and blocks the deploy for no real failure.
    // The sweep covers core + Amiga classes only.
    const exampleFileCount = ["core", "amiga"].reduce((total, cls) =>
        total + readdirSync(join(studioDir, "..", "examples", cls))
            .filter((name) => name.endsWith(".cazz")).length, 0);
    if (!dosDemo || dosDemo.kind !== "demo" || dosDemo.dosArgs !== "Perekk" ||
        !dosQueens || dosQueens.kind !== "example" ||
        dosEntries.length + amigaDosRefusals.length !== exampleFileCount ||
        !amigaDosRefusals.every((r) => r.file && r.error) ||
        !amigaDosRefusals.some((r) => r.file === "amiga/183_AMIGA_raster.cazz")) {
        fail(`amiga-dos catalog malformed: ${dosEntries.length} entries, ` +
            `${amigaDosRefusals.length} refusals, ${exampleFileCount} example files, ` +
            `demo=${!!dosDemo}, queens=${!!dosQueens}`);
    }
    els["amiga-mode"].value = "dos";
    els["amiga-mode"].listeners.change();
    const dosDemoCount = dosEntries.filter((e) => e.kind === "demo").length;
    const dosExampleCount = dosEntries.filter((e) => e.kind === "example").length;
    if (pageSandbox.__studio.amigaMode !== "dos" ||
        els["amiga-mode-label"].hidden ||
        els["demo-menu"].children.length !== dosDemoCount + 1 ||
        els["example-menu"].children.length !== dosExampleCount + 1 ||
        els.source.value !== dosDemo.source ||
        !els.console.textContent.includes("Amiga mode: AmigaDOS command")) {
        fail(`amiga-dos mode switch wrong: mode=${pageSandbox.__studio.amigaMode} ` +
            `menus=${els["demo-menu"].children.length}/${els["example-menu"].children.length} ` +
            `console:\n${els.console.textContent}`);
    }
    await els.run.listeners.click();
    for (const expected of [
        "mode amiga-dos", "bytes HUNK command",
        "startup-sequence runs C:amiga-dos-hello in the Shell",
    ]) {
        if (!els.console.textContent.includes(expected)) {
            fail(`AmigaDOS demo Run console missing ${JSON.stringify(expected)}; console:\n${els.console.textContent}`);
        }
    }
    if (els["download-hunk"].hidden ||
        els["download-hunk"].download !== "amiga-dos-hello" ||
        els.download.hidden || els.download.download !== "amiga-dos-hello.adf") {
        fail(`AmigaDOS downloads wrong: hunk hidden=${els["download-hunk"].hidden} ` +
            `name=${JSON.stringify(els["download-hunk"].download)} ` +
            `adf=${JSON.stringify(els.download.download)}`);
    }
    const hunkBlob = capturedBlobs[capturedBlobs.length - 1];
    const hunkBytes = Buffer.concat(hunkBlob.parts.map((part) => Buffer.from(part)));
    if (hunkBytes.readUInt32BE(0) !== 0x3f3) {
        fail("AmigaDOS HUNK download has no HUNK_HEADER");
    }
    els["example-menu"].value = "amiga-dos-33_n_queens";
    els["example-menu"].listeners.change();
    if (els.source.value !== dosQueens.source) {
        fail("amiga-dos queens load did not put its source in the editor");
    }
    await els.run.listeners.click();
    if (!els.console.textContent.includes(
            "startup-sequence runs C:amiga-dos-33_n_queens in the Shell") ||
        els["download-hunk"].download !== "amiga-dos-33_n_queens") {
        fail(`AmigaDOS queens Run wrong; console:\n${els.console.textContent}`);
    }
    console.log(
        `smoke: AmigaDOS page ok (mode selector, ${dosEntries.length} swept ` +
        `commands in menus, ${amigaDosRefusals.length} named refusals, ` +
        "185 + n-queens HUNK/DOS ADF downloads, Shell boot)");
    els["amiga-mode"].value = "bare";
    els["amiga-mode"].listeners.change();
    if (pageSandbox.__studio.amigaMode !== "bare" ||
        els["demo-menu"].children.length !== 2 ||
        els["example-menu"].children.length !== 1 ||
        els.source.value !== amigaDemo.source) {
        fail("switching back to bare-metal did not restore the 183 demo list");
    }
    els.target.value = "c64";
    els.target.listeners.change();
}

// emulator-amiga.html wiring, fake window: PUAE core, .adf
// game name, the free AROS firmware selected by core option
// (no BIOS URL anywhere), A500 model, local storage off so
// EmulatorJS keeps defaultOptions, start tagged amiga.
{
    const html = readFileSync(join(distDir, "emulator-amiga.html"), "utf8");
    const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
    const posted = [];
    const amigaSandbox = {
        console, URLSearchParams,
        location: { search: "?adf=blob:smoke-adf" },
        parent: { postMessage: (message) => posted.push(message) },
    };
    amigaSandbox.window = amigaSandbox;
    amigaSandbox.globalThis = amigaSandbox;
    vm.runInNewContext(script, amigaSandbox);
    if (amigaSandbox.EJS_core !== "puae" ||
        amigaSandbox.EJS_gameUrl !== "blob:smoke-adf" ||
        amigaSandbox.EJS_gameName !== "cazzillo.adf" ||
        amigaSandbox.EJS_biosUrl !== undefined ||
        amigaSandbox.EJS_disableLocalStorage !== true ||
        !amigaSandbox.EJS_defaultOptions ||
        amigaSandbox.EJS_defaultOptions.puae_kickstart !== "aros" ||
        amigaSandbox.EJS_defaultOptions.puae_model !== "A500" ||
        amigaSandbox.EJS_defaultOptions.puae_floppy_speed !== "0" ||
        amigaSandbox.EJS_defaultOptions.keyboardInput !== "enabled" ||
        amigaSandbox.EJS_defaultOptions.altKeyboardInput !== "enabled" ||
        !amigaSandbox.__cazzilloAmiga ||
        typeof amigaSandbox.__cazzilloAmiga.swapAdf !== "function" ||
        amigaSandbox.__cazzilloAmiga.ready() !== false ||
        amigaSandbox.__cazzilloAmiga.swapAdf(new Uint8Array(901120)) !== false ||
        !amigaSandbox.EJS_pathtodata.includes("cdn.emulatorjs.org/4.2.3")) {
        fail(`emulator-amiga.html EJS config wrong: core=${amigaSandbox.EJS_core} ` +
            `options=${JSON.stringify(amigaSandbox.EJS_defaultOptions)}`);
    }
    amigaSandbox.EJS_onGameStart();
    if (posted.length !== 1 || posted[0].type !== "cazzillo-emulator-started" ||
        posted[0].system !== "amiga") {
        fail(`emulator-amiga.html start message wrong: ${JSON.stringify(posted)}`);
    }
    console.log("smoke: emulator-amiga.html ok (puae, AROS firmware option, no BIOS, " +
        "direct keyboard, resident swap API, amiga start message)");

    // Input wiring on every emulator page: direct keyboard
    // on the computer targets (C64/VIC-20/Amiga), never on
    // the VCS (arrows+Z stay joystick/fire there), focus on
    // the .ejs_parent element EmulatorJS listens on, and
    // pointer-lock allowed for the Amiga mouse.
    for (const [page, direct] of [
        ["emulator.html", true], ["emulator-vic20.html", true],
        ["emulator-amiga.html", true], ["emulator-vcs.html", false],
    ]) {
        const pageHtml = readFileSync(join(distDir, page), "utf8");
        if (pageHtml.includes('keyboardInput: "enabled"') !== direct ||
            !pageHtml.includes('querySelector(".ejs_parent")')) {
            fail(`${page} input wiring wrong: directKeyboard expected ${direct}`);
        }
    }
    const indexHtml = readFileSync(join(distDir, "index.html"), "utf8");
    if (!indexHtml.includes("pointer-lock") || !indexHtml.includes("fullscreen")) {
        fail("index.html iframe does not allow pointer-lock/fullscreen");
    }
    console.log("smoke: input wiring ok (direct keyboard C64/VIC-20/Amiga, " +
        "VCS joystick keys, .ejs_parent focus, pointer-lock allowed)");
}

// ---- Layer 3: every catalog entry compiles + assembles ----

{
    const ids = new Set();
    for (const entry of catalog) {
        if (ids.has(entry.id)) fail(`duplicate catalog id in examples.json: ${entry.id}`);
        ids.add(entry.id);
        if (!entry.title || !entry.source ||
            (entry.kind !== "demo" && entry.kind !== "example") ||
            (entry.target !== "c64" && entry.target !== "vcs" &&
             entry.target !== "vic20" && entry.target !== "amiga" &&
             entry.target !== "sharp") ||
            (entry.file !== null && typeof entry.file !== "string") ||
            (entry.amigaMode !== undefined &&
             entry.amigaMode !== "bare" && entry.amigaMode !== "dos") ||
            typeof entry.zpRegisters !== "boolean" ||
            (entry.allowSelfmod !== undefined &&
             typeof entry.allowSelfmod !== "boolean")) {
            fail(`malformed catalog entry: ${JSON.stringify({ ...entry, source: undefined })}`);
        }
    }
    if (!ids.has(vfs.startupId)) fail(`startup id ${vfs.startupId} missing from catalog`);

    // The generated AmigaDOS entries were already compiled
    // end-to-end by the build sweep through this same
    // worker pipeline (that is how they entered the
    // catalog); recompiling all of them here would double
    // the gate for no new evidence. Layer 3 recompiles the
    // curated catalog plus the DOS demo and n-queens as
    // representatives, and asserts the sweep accounting
    // above (entries + named refusals = every example).
    const checked = catalog.filter((entry) =>
        entry.amigaMode !== "dos" ||
        entry.id === "amiga-dos-hello" ||
        entry.id === "amiga-dos-33_n_queens");
    const started = Date.now();
    // Small sequential chunks, recycled per chunk: each
    // catalog child accumulates compiler cache across its
    // entries (heap past 2 GB after the Decimal campaign),
    // so no child may compile the whole catalog.
    const concurrency = 1;
    const chunks = [];
    for (let i = 0; i < checked.length; i += 6) {
        chunks.push(checked.slice(i, i + 6).map((entry) => entry.id));
    }
    const runChunk = (chunk) => new Promise((resolve, reject) => {
        const child = spawn(
            process.execPath,
            ["--experimental-vm-modules", "--max-old-space-size=4096", fileURLToPath(import.meta.url)],
            {
                env: {
                    ...process.env,
                    CAZZILLO_SMOKE_VM: "1",
                    CAZZILLO_SMOKE_CATALOG_IDS: chunk.join(","),
                },
            },
        );
        let stdout = "";
        let stderr = "";
        child.stdout.on("data", (d) => { stdout += d; });
        child.stderr.on("data", (d) => { stderr += d; });
        child.on("error", reject);
        child.on("close", (status) => {
            if (status !== 0) {
                reject(new Error(`catalog chunk ${chunk.join(",")} exited ${status}: ${stderr}`));
                return;
            }
            try {
                resolve(stdout.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)));
            } catch (e) {
                reject(new Error(`unparseable catalog chunk output: ${stdout} ${stderr}`));
            }
        });
    });
    const results = [];
    for (const chunk of chunks) results.push(...await runChunk(chunk));
    if (results.length !== checked.length) {
        fail(`catalog check returned ${results.length} results for ${checked.length} entries`);
    }
    const failures = results.filter((r) => !r.ok);
    for (const failure of failures) {
        console.error(`smoke: catalog entry ${failure.id} failed: ${failure.error}`);
        for (const d of failure.diagnostics || []) {
            console.error(`  ${d.filename}:${d.row}:${d.col}: ${d.message}`);
        }
    }
    if (failures.length > 0) {
        fail(`${failures.length}/${checked.length} catalog entries do not compile+assemble`);
    }
    console.log(
        `smoke: catalog ok (${checked.length} entries compile+assemble with their target/zp flag ` +
        `(${catalog.length} in catalog; generated amiga-dos entries sweep-proved at build), ` +
        `${concurrency} parallel chunks, ${((Date.now() - started) / 1000).toFixed(1)} s)`,
    );
}

// ---- Layer 2b: emulator.html injection + fallback, fake core ----
//
// The shipped emulator.html script runs in a vm against a stub
// EmulatorJS instance whose getState returns the state format the
// pinned core really produces: RetroArch's RASTATE container
// ("RASTATE"+version, "MEM " block, "END " terminator, 8-byte
// alignment) wrapping a VICE .vsf snapshot with native module
// sizes measured from x64sc 3.7.1 (58-byte header, MAINCPU 113,
// C64MEM 65577 = header + 4-byte prefix + 64K RAM + 15 suffix,
// RAM at BASIC READY). The first injection build assumed a bare
// .vsf and never injected live; this fixture is the regression
// test for that. Boot must capture that clean state and pause;
// loadProgram must then inject by patching the snapshot (program
// body at its load address, BASIC pointers, RUN in the keyboard
// buffer), loadState it, and verify bytes + drained buffer --
// with no restart and no fast-forward at all. A second stub
// whose snapshot is not a VICE snapshot must fall back to the
// autostart restart, with fast-forward toggled on and back off
// (toggle presses: toggle_fastforward(0) does not switch it off,
// live evidence @31d09aa) and vsync restored.
{
    const html = readFileSync(join(distDir, "emulator.html"), "utf8");
    for (const needle of [
        "EJS_disableLocalStorage = true",
        'vice_autostart: "warp"',
        "C64MEM",
        "loadState",
        "Click to resume",
    ]) {
        if (!html.includes(needle)) fail(`emulator.html missing ${needle}`);
    }
    const script = html.split("<script>")[1].split("</script>")[0];

    function makeSnapshot(ramFill) {
        const modules = [];
        const module = (name, body) => {
            const header = new Uint8Array(22);
            for (let i = 0; i < name.length; i++) header[i] = name.charCodeAt(i);
            header[16] = 1; header[17] = 0;
            const size = 22 + body.length;
            header[18] = size & 0xff; header[19] = (size >> 8) & 0xff;
            header[20] = (size >> 16) & 0xff; header[21] = (size >> 24) & 0xff;
            const out = new Uint8Array(size);
            out.set(header); out.set(body, 22);
            return out;
        };
        const ram = new Uint8Array(65536);
        if (ramFill) ramFill(ram);
        const c64memBody = new Uint8Array(4 + 65536 + 15);
        c64memBody.set(ram, 4);
        modules.push(module("MAINCPU", new Uint8Array(113 - 22)));
        modules.push(module("C64MEM", c64memBody));
        modules.push(module("CIA1", new Uint8Array(74 - 22)));
        const header = new Uint8Array(58);
        const magic = "VICE Snapshot File\x1a";
        for (let i = 0; i < magic.length; i++) header[i] = magic.charCodeAt(i);
        header[19] = 2; // snapshot major
        header.set([0x43, 0x36, 0x34, 0x53, 0x43], 21); // "C64SC"
        const vsfLength = 58 + modules.reduce((n, m) => n + m.length, 0);
        const vsf = new Uint8Array(vsfLength);
        vsf.set(header);
        let at = 58;
        for (const m of modules) { vsf.set(m, at); at += m.length; }
        // RetroArch RASTATE container around the core payload.
        const aligned = (vsfLength + 7) & ~7;
        const state = new Uint8Array(8 + 8 + aligned + 8);
        state.set([0x52, 0x41, 0x53, 0x54, 0x41, 0x54, 0x45, 1], 0); // RASTATE\x01
        state.set([0x4d, 0x45, 0x4d, 0x20], 8); // "MEM "
        state[12] = vsfLength & 0xff;
        state[13] = (vsfLength >> 8) & 0xff;
        state[14] = (vsfLength >> 16) & 0xff;
        state[15] = (vsfLength >> 24) & 0xff;
        state.set(vsf, 16);
        state.set([0x45, 0x4e, 0x44, 0x20], 16 + aligned); // "END "
        return state;
    }
    const cleanRam = (ram) => {
        ram[0x002b] = 0x01; ram[0x002c] = 0x08; // TXTTAB $0801
        ram[0x00c6] = 0;
        const ready = [18, 5, 1, 4, 25]; // READY screen codes
        ram.set(ready, 0x0400 + 120);
    };
    const ramOf = (state) => {
        // RASTATE header+MEM header (16) + VSF header (58) +
        // MAINCPU module (113) + C64MEM header (22) + prefix (4).
        const offset = 16 + 58 + 113 + 22 + 4;
        return state.subarray(offset, offset + 65536);
    };

    function runEmulatorPage(emulator, calls) {
        const sandbox = {
            console, performance, setTimeout, clearTimeout, URLSearchParams,
            location: { search: "?prewarm=1&prg=blob:x" },
            document: { body: {}, querySelectorAll: () => [] },
            MutationObserver: class { observe() {} },
            parent: { postMessage: (msg) => calls.push(
            `post ${msg.type} clean=${msg.cleanState} reason=${msg.cleanStateReason || "-"}`) },
        };
        sandbox.window = sandbox;
        sandbox.globalThis = sandbox;
        vm.createContext(sandbox);
        vm.runInContext(script, sandbox);
        sandbox.EJS_emulator = emulator;
        return sandbox;
    }

    // -- Injection path --
    {
        const calls = [];
        let frame = 100;
        let liveState = makeSnapshot(cleanRam);
        let loadedState = null;
        const emulator = {
            started: true,
            paused: true, // iOS-style suspended start
            isFastForward: false,
            fileName: "cazzillo program",
            play() { calls.push("play"); this.paused = false; },
            pause() { calls.push("pause"); this.paused = true; },
            gameManager: {
                FS: { writeFile(path) { calls.push(`write ${path}`); } },
                setVariable(k, v) { calls.push(`setVariable ${k}=${v}`); },
                restart() { calls.push("restart"); },
                getState() { frame += 2; return new Uint8Array(liveState); },
                loadState(state) {
                    calls.push("loadState");
                    loadedState = new Uint8Array(state);
                    // Kernal consumes the keyboard buffer, program runs.
                    liveState = new Uint8Array(state);
                    ramOf(liveState)[0x00c6] = 0;
                },
                functions: {
                    getFrameNum: () => frame,
                    setFastForwardRatio: (r) => calls.push(`ffRatio ${r}`),
                    setVSync: (v) => calls.push(`vsync ${v}`),
                    toggleFastForward: (v) => calls.push(`ff ${v}`),
                },
            },
        };
        const sandbox = runEmulatorPage(emulator, calls);
        sandbox.EJS_onGameStart();
        for (let i = 0; i < 100 && !calls.some((c) => c.startsWith("post ")); i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        if (!calls.includes("post cazzillo-emulator-started clean=true reason=-")) {
            fail(`clean state not captured at idle boot; calls: ${calls.join(", ")}`);
        }
        if (!emulator.paused) fail("prewarmed emulator not paused after capture");
        if (!sandbox.__cazzillo.ready) fail("emulator.html not ready with stub core");

        // Plasma-shaped .prg: $0801, BASIC stub 10 SYS2064, body.
        const prg = new Uint8Array(4096);
        prg[0] = 0x01; prg[1] = 0x08;
        prg.set([0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x34, 0x00, 0x00, 0x00], 2);
        for (let i = 14; i < prg.length; i++) prg[i] = (i * 37 + 11) & 0xff;
        const result = await sandbox.__cazzillo.loadProgram(prg);
        if (!result.verified || result.method !== "inject") {
            fail(`injection not verified: ${JSON.stringify(result)}`);
        }
        if (calls.includes("restart") || calls.some((c) => c.startsWith("ff"))) {
            fail(`injection used restart/fast-forward; calls: ${calls.join(", ")}`);
        }
        const ram = ramOf(loadedState);
        for (let i = 0; i < prg.length - 2; i++) {
            if (ram[0x0801 + i] !== prg[2 + i]) {
                fail(`injected RAM mismatch at $${(0x0801 + i).toString(16)}`);
            }
        }
        const end = 0x0801 + prg.length - 2;
        if ((ram[0x002d] | (ram[0x002e] << 8)) !== end) {
            fail("BASIC VARTAB not set to program end after injection");
        }
        const buffer = String.fromCharCode(...ram.subarray(0x0277, 0x0277 + 4));
        if (buffer !== "RUN\r" || ram[0x00c6] !== 4) {
            fail(`keyboard buffer not armed with RUN: ${JSON.stringify(buffer)} count=${ram[0x00c6]}`);
        }
        const t = result.timings || {};
        if (t.patchMs === undefined || t.loadStateMs === undefined ||
            t.verifiedMs === undefined || !(t.framesToVerified >= 3)) {
            fail(`injection timings incomplete: ${JSON.stringify(t)}`);
        }
        console.log(
            `smoke: emulator injection ok (RASTATE+VSF clean snapshot captured, RAM patched, ` +
            `RUN armed, verified in ${result.ms.toFixed(0)} ms, no restart/fast-forward)`,
        );
    }

    // -- Autostart fallback when the snapshot is not a VICE one --
    {
        const calls = [];
        let frame = 100;
        let polls = 0;
        const prg = new Uint8Array(4096);
        prg[0] = 0x01; prg[1] = 0x08;
        for (let i = 2; i < prg.length; i++) prg[i] = (i * 37 + 11) & 0xff;
        const emulator = {
            started: true,
            paused: true,
            isFastForward: false,
            fileName: "cazzillo program",
            play() { calls.push("play"); this.paused = false; },
            pause() { calls.push("pause"); this.paused = true; },
            gameManager: {
                FS: { writeFile(path, bytes) { calls.push(`write ${path} ${bytes.length}`); } },
                setVariable(k, v) { calls.push(`setVariable ${k}=${v}`); },
                restart() { calls.push("restart"); },
                getState() {
                    polls++;
                    frame += 30;
                    const state = new Uint8Array(8192); // not a snapshot
                    if (polls >= 3) state.set(prg.subarray(64, 512), 1000);
                    return state;
                },
                loadState() { calls.push("loadState"); },
                functions: {
                    getFrameNum: () => frame,
                    setFastForwardRatio: (r) => calls.push(`ffRatio ${r}`),
                    setVSync: (v) => calls.push(`vsync ${v}`),
                    toggleFastForward: (v) => calls.push(`ff ${v}`),
                },
            },
        };
        const sandbox = runEmulatorPage(emulator, calls);
        sandbox.EJS_onGameStart();
        for (let i = 0; i < 100 && !calls.some((c) => c.startsWith("post ")); i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        if (!calls.some((c) => c.startsWith(
            "post cazzillo-emulator-started clean=false reason=no VICE snapshot"))) {
            fail(`non-snapshot state not reported clean=false; calls: ${calls.join(", ")}`);
        }
        const result = await sandbox.__cazzillo.loadProgram(prg);
        if (!result.verified || result.method !== "autostart") {
            fail(`autostart fallback not verified: ${JSON.stringify(result)}`);
        }
        if (!result.timings || !/no VICE snapshot/.test(result.timings.injectReason || "")) {
            fail(`fallback reason not reported: ${JSON.stringify(result.timings)}`);
        }
        for (const expected of [
            "write /cazzillo program 4096",
            "setVariable vice_autostart=warp",
            "ffRatio 0", "vsync 0", "restart", "vsync 1", "ffRatio 3",
        ]) {
            if (!calls.includes(expected)) {
                fail(`autostart fallback missing call ${expected}; calls: ${calls.join(", ")}`);
            }
        }
        // Toggle-press semantics: on and off are both ff 1 presses,
        // wrapped around the restart, ending switched off.
        const ffCalls = calls.filter((c) => c.startsWith("ff "));
        if (ffCalls.length !== 2 || ffCalls.some((c) => c !== "ff 1") ||
            emulator.isFastForward !== false) {
            fail(`fast-forward not toggled on then off; calls: ${calls.join(", ")}`);
        }
        if (calls.indexOf("restart") < calls.indexOf("ff 1")) {
            fail(`fast-forward not enabled before restart; calls: ${calls.join(", ")}`);
        }
        console.log(
            `smoke: emulator autostart fallback ok (non-VICE snapshot, reason logged, ` +
            `fast-forward toggled on/off around restart, vsync restored)`,
        );
    }

    // -- Firefox stall: prewarm capture never reaches READY --
    //
    // Live Firefox evidence: idle boot frames do not advance
    // before a gesture, TXTTAB stays $ffff (power-on RAM), the
    // 10 s capture timed out, the failed promise was cached and
    // the machine was paused pre-READY, so injection stayed
    // unavailable forever. The fix must: abort the stalled
    // capture early with a diagnostic reason, not pause, retry
    // capture at Run, fall back to autostart for that Run while
    // capturing the clean READY state its boot passes through,
    // and inject from the second Run on.
    {
        const calls = [];
        let frame = 7; // stalled until restart
        let restarted = false;
        let pollsAfterRestart = 0;
        let liveState = null;
        const notReady = makeSnapshot((ram) => {
            ram.fill(0xff); // power-on RAM: TXTTAB $ffff, as live
            ram[0x00c6] = 0;
        });
        const prg = new Uint8Array(4096);
        prg[0] = 0x01; prg[1] = 0x08;
        prg.set([0x0b, 0x08, 0x0a, 0x00, 0x9e, 0x32, 0x30, 0x36, 0x34, 0x00, 0x00, 0x00], 2);
        for (let i = 14; i < prg.length; i++) prg[i] = (i * 37 + 11) & 0xff;
        const emulator = {
            started: true,
            paused: false, // Firefox: not paused, just not advancing
            isFastForward: false,
            fileName: "cazzillo program",
            play() { calls.push("play"); this.paused = false; },
            pause() { calls.push("pause"); this.paused = true; },
            gameManager: {
                FS: { writeFile(path) { calls.push(`write ${path}`); } },
                setVariable(k, v) { calls.push(`setVariable ${k}=${v}`); },
                restart() { calls.push("restart"); restarted = true; },
                getState() {
                    if (liveState) { frame += 2; return new Uint8Array(liveState); }
                    if (!restarted) return new Uint8Array(notReady);
                    frame += 30;
                    pollsAfterRestart++;
                    if (pollsAfterRestart < 3) {
                        // Autostart boot passing through READY.
                        return makeSnapshot(cleanRam);
                    }
                    const state = makeSnapshot(cleanRam);
                    ramOf(state).set(prg.subarray(2), 0x0801);
                    return state;
                },
                loadState(state) {
                    calls.push("loadState");
                    liveState = new Uint8Array(state);
                    ramOf(liveState)[0x00c6] = 0;
                },
                functions: {
                    getFrameNum: () => frame,
                    setFastForwardRatio: (r) => calls.push(`ffRatio ${r}`),
                    setVSync: (v) => calls.push(`vsync ${v}`),
                    toggleFastForward: (v) => calls.push(`ff ${v}`),
                },
            },
        };
        const sandbox = runEmulatorPage(emulator, calls);
        const bootStarted = Date.now();
        sandbox.EJS_onGameStart();
        for (let i = 0; i < 400 && !calls.some((c) => c.startsWith("post ")); i++) {
            await new Promise((r) => setTimeout(r, 10));
        }
        const bootMs = Date.now() - bootStarted;
        if (!calls.some((c) => c.startsWith(
            "post cazzillo-emulator-started clean=false reason=no clean READY state") &&
            /TXTTAB is \$ffff/.test(c) && /frames advanced 0 then stalled/.test(c))) {
            fail(`stalled capture not reported with diagnostic; calls: ${calls.join(", ")}`);
        }
        if (bootMs > 5000) {
            fail(`stalled capture did not abort early (${bootMs} ms)`);
        }
        if (emulator.paused || calls.includes("pause")) {
            fail(`machine paused after failed capture; calls: ${calls.join(", ")}`);
        }
        const first = await sandbox.__cazzillo.loadProgram(prg);
        if (!first.verified || first.method !== "autostart") {
            fail(`first Run after stall not autostart-verified: ${JSON.stringify(first)}`);
        }
        if (!/TXTTAB is \$ffff/.test(first.timings.injectReason || "")) {
            fail(`first Run inject reason missing TXTTAB diagnostic: ${JSON.stringify(first.timings)}`);
        }
        const second = await sandbox.__cazzillo.loadProgram(prg);
        if (!second.verified || second.method !== "inject") {
            fail(`second Run did not inject after opportunistic capture: ${JSON.stringify(second)}`);
        }
        if (calls.filter((c) => c === "restart").length !== 1) {
            fail(`expected exactly one restart across both Runs; calls: ${calls.join(", ")}`);
        }
        console.log(
            `smoke: emulator Firefox stall ok (capture aborted early with ` +
            `TXTTAB/frame diagnostic, no pause, first Run autostart + ` +
            `opportunistic READY capture, second Run injects)`,
        );
    }
}


// ---- Sharp PC-1500 target: backend + resident emulator ----
// The selector switches to the resident PC-1500 iframe (loaded
// once, never reloaded by target switches), the demo menu
// offers the verified example 190, zp locks, and Run compiles
// with the LH5801 backend and posts the flat binary to the
// frame for injection. The emulator page itself ships without
// a ROM: the "No ROM loaded" screen is the expected state,
// and compiled programs run without one.
{
    const html = readFileSync(join(distDir, "index.html"), "utf8");
    if (!html.includes('value="sharp"') ||
        !html.includes('id="emulator-pc1500"') ||
        !html.includes('id="sharp-rom"') ||
        !html.includes('id="sharp-compact"')) {
        fail("index.html lacks the Sharp target, iframe, ROM selector or compact switch");
    }
    const page = readFileSync(join(distDir, "emulator-pc1500.html"), "utf8");
    if (!page.includes("No ROM loaded") || !page.includes("pc1500.js") ||
        !page.includes('id="keyboard"') || !page.includes('id="romfile"')) {
        fail("emulator-pc1500.html lacks the no-ROM screen, bundle, keyboard or ROM loader");
    }
    const bundle = readFileSync(join(distDir, "pc1500.js"), "utf8");
    if (!bundle.includes("cazzillo-emulator-started") ||
        !bundle.includes("NEW0")) {
        fail("pc1500.js bundle does not look like the PC-1500 emulator");
    }
    const sharpDemo = catalog.find((e) => e.id === "sharp-factorial");
    if (!sharpDemo || sharpDemo.target !== "sharp") {
        fail("sharp demo missing/malformed in catalog");
    }
    els.target.value = "sharp";
    els.target.listeners.change();
    if (pageSandbox.__studio.target !== "sharp" ||
        pageSandbox.__studio.emulatorSystem !== "sharp" ||
        els.zp !== undefined ||
        els["emulator-pc1500"].src !== "emulator-pc1500.html" ||
        els["emulator-pc1500"].hidden !== false ||
        els.emulator.hidden !== true ||
        els["demo-menu"].children.length !== 2 ||
        els["example-menu"].children.length !== 1 ||
        !els.source.value.includes("FATT 5") ||
        !els.console.textContent.includes("target: Sharp PC-1500 (LH5801 backend")) {
        fail(`target selector did not switch to Sharp; target=${pageSandbox.__studio.target} ` +
            `system=${pageSandbox.__studio.emulatorSystem} ` +
            `src=${JSON.stringify(els["emulator-pc1500"].src)} ` +
            `menus=${els["demo-menu"].children.length}/${els["example-menu"].children.length}`);
    }
    let sharpRunMessage = null;
    els["emulator-pc1500"].contentWindow = {
        postMessage: (message) => { sharpRunMessage = message; },
    };
    await pageSandbox.__studio.run();
    if (!sharpRunMessage ||
        sharpRunMessage.type !== "cazzillo-sharp-run" ||
        sharpRunMessage.origin !== 0x4100 ||
        !sharpRunMessage.binary ||
        sharpRunMessage.binary.length === 0 ||
        sharpRunMessage.binary.length > 1792 ||
        !els.console.textContent.includes(
            "Sharp program injected and running") ||
        els.run.disabled) {
        fail("Sharp Run did not compile and inject the binary " +
            `(message=${JSON.stringify(sharpRunMessage && {
                ...sharpRunMessage,
                binary: sharpRunMessage.binary &&
                    sharpRunMessage.binary.length,
            })})`);
    }
    // Switching away and back must not reload the Sharp frame.
    els.target.value = "c64";
    els.target.listeners.change();
    if (els["emulator-pc1500"].hidden !== true ||
        els.emulator.hidden !== false) {
        fail("switching back to C64 did not hide the Sharp frame");
    }
    els.target.value = "sharp";
    els.target.listeners.change();
    if (els["emulator-pc1500"].src !== "emulator-pc1500.html" ||
        els["emulator-pc1500"].hidden !== false) {
        fail("returning to Sharp reloaded or hid the resident frame");
    }
    els.target.value = "c64";
    els.target.listeners.change();
    console.log("smoke: Sharp PC-1500 target ok (resident emulator frame, " +
        "example 190 demo, Run compiles and injects, no-ROM page)");
}

// ---- Layer 4: CodeMirror editor mounts in jsdom ----

{
    const dom = new JSDOM(
        '<!doctype html><body><div id="editor"></div></body>',
        { pretendToBeVisual: true, url: "http://localhost/" },
    );
    const win = dom.window;
    const globals = [
        "window", "document", "HTMLElement", "Element", "Node", "Window",
        "Document", "MutationObserver", "getComputedStyle",
        "requestAnimationFrame", "cancelAnimationFrame", "Range",
        "Selection", "Event", "KeyboardEvent", "MouseEvent",
    ];
    for (const name of globals) {
        try { globalThis[name] = win[name]; } catch { /* read-only global */ }
    }
    globalThis.window = win;
    globalThis.document = win.document;
    globalThis.self = win;
    Object.defineProperty(globalThis, "navigator", {
        value: win.navigator, configurable: true,
    });
    if (!win.Range.prototype.getClientRects) {
        win.Range.prototype.getClientRects = () => [];
    }
    if (!win.Range.prototype.getBoundingClientRect) {
        win.Range.prototype.getBoundingClientRect = () => ({
            x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0,
        });
    }

    const editorModule = await import(pathToFileURL(join(distDir, "editor.js")).href);
    let runRequests = 0;
    const editor = editorModule.createEditor(
        win.document.getElementById("editor"),
        "; comment\nprint 1 + 2\n'x :[x]\n",
        { onRun: () => { runRequests++; } },
    );
    const root = win.document.getElementById("editor");
    if (!root.querySelector(".cm-editor") || !root.querySelector(".cm-lineNumbers")) {
        fail("CodeMirror did not mount with line numbers in jsdom");
    }
    if (editor.getValue() !== "; comment\nprint 1 + 2\n'x :[x]\n") {
        fail("CodeMirror initial document mismatch");
    }
    editor.setDiagnostics([
        { row: 2, col: 7, message: "boom", warning: false },
        { row: 3, col: 1, message: "careful", warning: true },
    ]);
    await new Promise((r) => setTimeout(r, 50));
    if (!root.querySelector(".cm-lint-marker-error") ||
        !root.querySelector(".cm-lint-marker-warning")) {
        fail("lint gutter markers not rendered for error/warning diagnostics");
    }
    editor.clearDiagnostics();
    await new Promise((r) => setTimeout(r, 50));
    if (root.querySelector(".cm-lint-marker")) {
        fail("lint gutter markers not cleared");
    }
    editor.setValue("print 42\n");
    if (editor.getValue() !== "print 42\n") {
        fail("CodeMirror setValue/getValue round-trip failed");
    }
    editor.destroy();
    console.log("smoke: CodeMirror editor ok in jsdom (mount, line numbers, lint gutter, setValue)");
}

console.log("smoke: all checks passed");
