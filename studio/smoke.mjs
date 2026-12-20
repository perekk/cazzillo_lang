// Headless smoke test for the built studio (dist/).
//
// Two layers, both against the exact bundles the page ships:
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
//    editor, "studio ready" logged) and a simulated Run click goes
//    through compile -> assemble -> prg Blob -> emulator iframe src,
//    with .prg bytes identical to layer 1. This layer exists because
//    the first published page was dead on arrival: the npm dasm
//    package's `path` dependency reads process.platform at import
//    time, which crashed main.js before init() in a real browser
//    while layer 1 (Node, where process exists) stayed green.
//
// Used locally and as the GitHub Pages deploy gate: if the compiler,
// the bundle or the page wiring is broken, this fails and nothing
// new is published.
//
// Usage: npm run build && node smoke.mjs

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import dasmModule from "dasm";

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
        ["--experimental-vm-modules", fileURLToPath(import.meta.url)],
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

function fail(message) {
    console.error("smoke: " + message);
    process.exit(1);
}

// ---- Layer 1: compiler worker bundle + browser dasm under Node ----

let reply = null;
globalThis.self = {
    postMessage: (message) => { reply = message; },
};
await import(join(distDir, "compiler-worker.js"));

const files = { ...vfs.files, "/main.cazz": vfs.example };
await globalThis.self.onmessage({
    data: { files, entry: "/main.cazz", zpRegisters: true },
});

if (!reply || !reply.ok) {
    console.error("smoke: compile failed:", reply && reply.message);
    for (const d of (reply && reply.diagnostics) || []) {
        console.error(`  ${d.filename}:${d.row}:${d.col}: ${d.message}`);
    }
    process.exit(1);
}
console.log(`smoke: cazzillo -> asm ok (${reply.asm.length} bytes, ${reply.ms.toFixed(0)} ms)`);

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

// ---- Layer 2: dist/main.js init + Run without Node globals ----

function makeElement(id) {
    return {
        id,
        textContent: id === "version" ? "loading compiler info..." : "",
        value: "",
        checked: true,
        disabled: false,
        hidden: id === "download",
        href: "#",
        src: "",
        scrollTop: 0,
        scrollHeight: 0,
        listeners: {},
        addEventListener(type, fn) { this.listeners[type] = fn; },
    };
}
const els = {};
for (const id of ["source", "run", "zp", "console", "asm", "emulator", "download", "version"]) {
    els[id] = makeElement(id);
}

const capturedBlobs = [];
class FakeBlob {
    constructor(parts) { this.parts = parts; capturedBlobs.push(this); }
}

// A Worker stand-in that runs the real compiler-worker bundle in its
// own vm context, mirroring the page's fresh-worker-per-Run wiring.
class FakeWorker {
    constructor(url) {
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

const pageSandbox = {
    console, performance, setTimeout, clearTimeout,
    TextEncoder, TextDecoder,
    Blob: FakeBlob,
    URL: {
        createObjectURL: () => "blob:smoke-prg",
        revokeObjectURL: () => {},
    },
    document: { getElementById: (id) => els[id] },
    fetch: async (url) => {
        if (url !== "vfs.json") throw new Error("unexpected fetch " + url);
        return { json: async () => vfs };
    },
    Worker: FakeWorker,
    addEventListener: () => {},
};
pageSandbox.window = pageSandbox;
pageSandbox.self = pageSandbox;
pageSandbox.globalThis = pageSandbox;
// Deliberately NO process, Buffer, require, module, __dirname: a real
// browser has none of them, and main.js must initialise without.

const pageContext = vm.createContext(pageSandbox);
try {
    const code = readFileSync(join(distDir, "main.js"), "utf8");
    const mod = new vm.SourceTextModule(code, { context: pageContext });
    await mod.link(() => { throw new Error("unexpected import in main bundle"); });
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
console.log("smoke: page init ok without Node globals (version stamp, example, ready log)");

// Simulated Run click: compile in the (fake) worker, assemble with
// the page's dasm, load the .prg Blob into the emulator iframe.
await els.run.listeners.click();
if (!els.console.textContent.includes("prg loaded into emulator")) {
    fail(`Run did not reach the emulator; console:\n${els.console.textContent}`);
}
if (!els.emulator.src.startsWith("emulator.html?prg=") ||
    !decodeURIComponent(els.emulator.src.slice("emulator.html?prg=".length)).startsWith("blob:")) {
    fail(`emulator iframe src not set to the prg Blob URL: ${JSON.stringify(els.emulator.src)}`);
}
if (els.download.hidden) {
    fail("download link still hidden after a successful Run");
}
if (capturedBlobs.length !== 1) {
    fail(`expected exactly one prg Blob, got ${capturedBlobs.length}`);
}
const pagePrg = Buffer.concat(capturedBlobs[0].parts.map((p) => Buffer.from(p)));
const pagePrgMd5 = createHash("md5").update(pagePrg).digest("hex");
if (pagePrgMd5 !== prgMd5) {
    fail(`page Run .prg differs from layer 1: ${pagePrg.length} bytes md5 ${pagePrgMd5} vs ${prgMd5}`);
}
console.log(`smoke: page Run ok (compile -> dasm -> prg Blob -> emulator iframe, md5 ${pagePrgMd5})`);
console.log("smoke: all checks passed");
