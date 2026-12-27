// Build the studio into dist/ (gitignored).
//
// What the future GitHub Actions deployment will do on every push to
// the compiler channel branch, this script does locally: bundle the
// compiler straight from ../cazz.ts, snapshot lib/*.cazz and the demo
// example into a virtual-filesystem JSON, and stamp the page with the
// compiler commit it was built from. If the compiler is broken, this
// build (and its smoke checks) fails and nothing new is published.

import { build } from "esbuild";
import { execFile, execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { CATALOG } from "./catalog.mjs";

const studioDir = dirname(fileURLToPath(import.meta.url));
const repoDir = join(studioDir, "..");
const distDir = join(studioDir, "dist");

rmSync(distDir, { recursive: true, force: true });
mkdirSync(distDir, { recursive: true });

const common = {
    bundle: true,
    format: "esm",
    minify: true,
    logLevel: "info",
    // The npm "dasm" Emscripten glue require()s Node builtins behind
    // runtime checks; stub them out for the browser bundle.
    alias: {
        fs: join(studioDir, "src/node-stub.js"),
        crypto: join(studioDir, "src/node-stub.js"),
    },
};
// The npm "dasm" package depends on path@0.12.7, an old Node path
// polyfill that reads process.platform at module top level and
// expects the bundler to inject a process global (webpack did;
// esbuild does not). Without this shim the published page crashed
// at import time with "process is not defined" before init() ran.
// The shim is deliberately minimal: platform/env/argv/cwd for the
// polyfills, on/exit/stdin for the Emscripten glue's Node branches
// (unreachable in a web page, where ENVIRONMENT_IS_WEB wins, but
// referenced). main.js also loads dasm lazily, so even a future
// breakage here cannot take init/editor down with it.
const processShim = "globalThis.process ??= {" +
    "platform: 'browser', env: {}, argv: [], pid: 0," +
    "cwd: () => '/', on: () => {}," +
    "exit: (code) => { throw new Error('process.exit(' + code + ') called in the browser'); }," +
    "stdin: { fd: 0 } };";
await build({
    ...common,
    entryPoints: [join(studioDir, "src/main.js")],
    outfile: join(distDir, "main.js"),
    banner: { js: processShim },
    // CodeMirror ships as its own chunk, dynamically imported by
    // main.js so an editor failure cannot take the page down with it
    // (the textarea fallback stays usable). See src/editor.js.
    external: ["./editor.js"],
});
await build({
    ...common,
    entryPoints: [join(studioDir, "src/editor.js")],
    outfile: join(distDir, "editor.js"),
});
await build({ ...common, entryPoints: [join(studioDir, "src/compiler-worker.js")], outfile: join(distDir, "compiler-worker.js") });
// Sharp PC-1500 emulator (src/pc1500/, TypeScript): bundled
// from source like the rest of the Studio, no ROM involved --
// the user loads their own dump in the browser (IndexedDB).
await build({ ...common, entryPoints: [join(studioDir, "src/pc1500/main.ts")], outfile: join(distDir, "pc1500.js") });

cpSync(join(studioDir, "index.html"), join(distDir, "index.html"));
cpSync(join(studioDir, "emulator.html"), join(distDir, "emulator.html"));
cpSync(join(studioDir, "emulator-vcs.html"), join(distDir, "emulator-vcs.html"));
cpSync(join(studioDir, "emulator-vic20.html"), join(distDir, "emulator-vic20.html"));
cpSync(join(studioDir, "emulator-amiga.html"), join(distDir, "emulator-amiga.html"));
cpSync(join(studioDir, "emulator-pc1500.html"), join(distDir, "emulator-pc1500.html"));
cpSync(join(studioDir, "AROS-NOTICE.md"), join(distDir, "AROS-NOTICE.md"));

// Virtual filesystem snapshot: the system libraries the compiler's
// include directives resolve against, plus the demo shown at startup.
// Every lib/*.cazz is snapshotted, so a future lib/vcs.cazz reaches
// the browser with no build change.
const files = {};
for (const name of readdirSync(join(repoDir, "lib")).filter((n) => n.endsWith(".cazz")).sort()) {
    files["/lib/" + name] = readFileSync(join(repoDir, "lib", name), "utf8");
}
const git = (args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
// In CI the checkout is a detached HEAD, so prefer the Actions
// environment for the branch/commit stamp shown on the page.
const vfs = {
    files,
    example: readFileSync(join(repoDir, "examples/c64/66_C64_demo.cazz"), "utf8"),
    startupId: "plasma",
    commit: process.env.GITHUB_SHA ? process.env.GITHUB_SHA.slice(0, 7) : git(["rev-parse", "--short", "HEAD"]),
    branch: process.env.GITHUB_REF_NAME || git(["rev-parse", "--abbrev-ref", "HEAD"]),
};
writeFileSync(join(distDir, "vfs.json"), JSON.stringify(vfs));

// Curated demo/example manifest (studio/catalog.mjs), with sources
// embedded so selecting a menu entry needs no extra request. The
// build fails on a duplicate id or a missing example file; smoke.mjs
// additionally compiles and assembles every entry.
const seenIds = new Set();
const catalog = CATALOG.map((entry) => {
    if (seenIds.has(entry.id)) throw new Error(`duplicate catalog id: ${entry.id}`);
    seenIds.add(entry.id);
    if (entry.kind !== "demo" && entry.kind !== "example") {
        throw new Error(`catalog entry ${entry.id} has unknown kind ${entry.kind}`);
    }
    const target = entry.target ?? "c64";
    if (target !== "c64" && target !== "vcs" && target !== "vic20" && target !== "amiga" && target !== "sharp") {
        throw new Error(`catalog entry ${entry.id} has unknown target ${entry.target}`);
    }
    // Exactly one of file (under examples/) or inline source
    // (studio/catalog.mjs, for targets with no example file yet).
    if ((entry.file == null) === (entry.source == null)) {
        throw new Error(`catalog entry ${entry.id} must set exactly one of file/source`);
    }
    let source = entry.source;
    if (entry.file != null) {
        const path = join(repoDir, "examples", entry.file);
        if (!existsSync(path)) throw new Error(`catalog entry ${entry.id} points at missing examples/${entry.file}`);
        source = readFileSync(path, "utf8");
    }
    return { ...entry, target, file: entry.file ?? null, source };
});
if (!catalog.some((entry) => entry.id === vfs.startupId)) {
    throw new Error(`startup example ${vfs.startupId} is not in the catalog`);
}

// AmigaDOS catalog, generated by sweeping every example
// through the shipped worker's AmigaDOS pipeline
// (sweep-amiga-dos.mjs, parallel chunks): the menu list
// is true by construction, and every refusal is recorded
// with its named reason in examples.json and this log.
// Demo 185 is promoted to the DOS demo with its greeting
// argument; the rest are examples titled from their file
// names. Bare-metal entries above are untouched.
// Class selection: the AmigaDOS sweep covers the core
// examples plus the Amiga-specific ones, never another
// platform's examples.
const exampleFiles = ["core", "amiga"].flatMap((cls) =>
    readdirSync(join(repoDir, "examples", cls))
        .filter((n) => n.endsWith(".cazz"))
        .map((n) => `${cls}/${n}`)).sort();
const sweepStarted = Date.now();
// Two chunks, not four: each sweep process accumulates
// compiler cache across its examples (RSS past 1.4 GB
// after the Decimal campaign), and four in parallel
// OOM-killed the build on an 8 GB host.
const sweepChunks = Array.from({ length: 2 }, () => []);
exampleFiles.forEach((file, i) => sweepChunks[i % 2].push(file));
const sweepResults = (await Promise.all(sweepChunks.map((chunk) =>
    new Promise((resolve, reject) => {
        execFile(process.execPath,
            [join(studioDir, "sweep-amiga-dos.mjs"), ...chunk],
            { maxBuffer: 16 * 1024 * 1024 },
            (error, stdout, stderr) => {
                if (error) {
                    reject(new Error(
                        `amiga-dos sweep failed: ${stderr || error.message}`));
                } else {
                    resolve(stdout.trim().split("\n")
                        .map((line) => JSON.parse(line)));
                }
            });
    })))).flat();
const sweepByFile = new Map(sweepResults.map((r) => [r.file, r]));
const amigaDosRefusals = [];
for (const file of exampleFiles) {
    const result = sweepByFile.get(file);
    if (!result || !result.ok) {
        amigaDosRefusals.push({
            file,
            error: result ? result.error : "sweep produced no result",
        });
        continue;
    }
    const base = file.split("/").pop().replace(/\.cazz$/, "");
    const isDemo = file === "amiga/185_AMIGA_dos_hello.cazz";
    const entry = {
        id: isDemo ? "amiga-dos-hello" : `amiga-dos-${base}`,
        kind: isDemo ? "demo" : "example",
        title: isDemo
            ? "AmigaDOS - Shell greeting (185)"
            : base.replace(/_/g, " "),
        target: "amiga",
        amigaMode: "dos",
        zpRegisters: false,
        file,
        source: readFileSync(join(repoDir, "examples", file), "utf8"),
    };
    if (isDemo) entry.dosArgs = "Perekk";
    if (seenIds.has(entry.id)) {
        throw new Error(`duplicate catalog id: ${entry.id}`);
    }
    seenIds.add(entry.id);
    catalog.push(entry);
}
console.log(
    `amiga-dos sweep: ${exampleFiles.length - amigaDosRefusals.length}` +
    `/${exampleFiles.length} examples compile as AmigaDOS commands ` +
    `in ${((Date.now() - sweepStarted) / 1000).toFixed(1)}s; ` +
    `${amigaDosRefusals.length} refusals recorded in examples.json`);
for (const refusal of amigaDosRefusals) {
    console.log(`  refused ${refusal.file}: ` +
        String(refusal.error).split("\n")[0].slice(0, 160));
}
writeFileSync(join(distDir, "examples.json"),
    JSON.stringify({ entries: catalog, amigaDosRefusals }));
console.log(
    "catalog:",
    catalog.filter((e) => e.kind === "demo").length, "demos,",
    catalog.filter((e) => e.kind === "example").length, "examples,",
    catalog.filter((e) => e.target === "vcs").length, "vcs",
    catalog.filter((e) => e.target === "amiga").length, "amiga",
    catalog.filter((e) => e.target === "sharp").length, "sharp",
    `(${catalog.filter((e) => e.amigaMode === "dos").length} amiga-dos)`,
);

for (const name of readdirSync(distDir).sort()) {
    console.log(name, statSync(join(distDir, name)).size, "bytes");
}
console.log("compiler:", vfs.branch, "@", vfs.commit);
