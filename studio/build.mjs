// Build the studio into dist/ (gitignored).
//
// What the GitHub Actions deployment does on every push to
// main, this script does locally: bundle the compiler
// straight from ../cazz.ts, snapshot lib/*.cazz and the demo
// example into a virtual-filesystem JSON, precompile the
// .caxx library snapshots for every catalog entry into
// dist/caxx/ (so a visitor's first Run seeds its worker
// instead of re-parsing the libraries), and stamp the page
// with the compiler commit it was built from. If the
// compiler is broken, this build (and its smoke checks)
// fails and nothing new is published.

import { build } from "esbuild";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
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
// Hash of the compiler sources this bundle is built
// from, stamped into the worker (see compiler-worker.js).
// The prebuilt .caxx snapshots below carry it in their
// headers and the compiler validates it on every load,
// so a stale snapshot served beside a newer bundle is a
// miss, never a hit. Every compiler source counts, not
// only the parser-side ones the disk cache hashes
// (src/caxx.ts caxxCompilerHash): in the bundle there is
// no disk cache to keep compatible with, and a wider
// hash only ever costs a re-parse.
const compilerHash = (() => {
    const hash = createHash("sha256");
    const sources = ["cazz.ts",
        ...readdirSync(join(repoDir, "src"))
            .filter((n) => n.endsWith(".ts")).sort()
            .map((n) => "src/" + n)];
    for (const name of sources) {
        hash.update(name + "\0");
        hash.update(readFileSync(join(repoDir, name)));
        hash.update("\0");
    }
    return hash.digest("hex");
})();
await build({
    ...common,
    entryPoints: [join(studioDir, "src/compiler-worker.js")],
    outfile: join(distDir, "compiler-worker.js"),
    define: { __CAZZ_COMPILER_HASH__: JSON.stringify(compilerHash) },
});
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
const caxxDir = join(distDir, "caxx");
mkdirSync(caxxDir, { recursive: true });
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
            [join(studioDir, "sweep-amiga-dos.mjs"),
                `--caxx-dir=${caxxDir}`, ...chunk],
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
    entry.caxx = result.caxx ?? [];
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
// Prebuilt .caxx snapshots for the curated catalog
// (the AmigaDOS entries harvested theirs during the
// sweep above): compile every curated entry through
// the shipped worker with its Run options and ship the
// selected snapshots in dist/caxx/ (prebuild-caxx.mjs,
// caxx-select.mjs). Two chunks like the sweep, for the
// same memory reason. A curated entry that stops
// compiling fails the build here.
const curated = catalog.filter((e) => e.amigaMode !== "dos");
const prebuildStarted = Date.now();
const prebuildChunks = Array.from({ length: 2 }, () => []);
curated.forEach((entry, i) => prebuildChunks[i % 2].push(entry));
const prebuildResults = (await Promise.all(prebuildChunks.map((chunk, i) =>
    new Promise((resolve, reject) => {
        const entriesPath = join(distDir, `.prebuild-${i}.json`);
        writeFileSync(entriesPath, JSON.stringify(chunk.map((e) => ({
            id: e.id, kind: e.kind, target: e.target,
            amigaMode: e.amigaMode ?? null,
            allowSelfmod: e.allowSelfmod === true,
            vic20Ram: e.vic20Ram ?? null,
            dosArgs: e.dosArgs ?? "",
            includeProgram: e.id === vfs.startupId,
            source: e.source,
        }))));
        execFile(process.execPath,
            [join(studioDir, "prebuild-caxx.mjs"), entriesPath, caxxDir],
            { maxBuffer: 16 * 1024 * 1024 },
            (error, stdout, stderr) => {
                rmSync(entriesPath, { force: true });
                if (error) {
                    reject(new Error(
                        `caxx prebuild failed: ${stderr || error.message}`));
                } else {
                    resolve(stdout.trim().split("\n")
                        .map((line) => JSON.parse(line)));
                }
            });
    })))).flat();
const prebuildById = new Map(prebuildResults.map((r) => [r.id, r]));
for (const entry of curated) {
    const result = prebuildById.get(entry.id);
    if (!result || !result.ok) {
        throw new Error(`caxx prebuild: catalog entry ${entry.id} `
            + `does not compile: ${result ? result.error : "no result"}`);
    }
    entry.caxx = result.caxx;
}
// The same chain link harvested by two chunk processes
// can differ by a byte of captured diagnostics, so
// content addressing alone does not dedupe it. Keep
// one file per snapshot store key (the header fields
// the compiler keys its cache by, deps excluded --
// they are validated, not keyed) and point every entry
// at the survivor.
{
    const canonical = new Map(); // store key -> file name
    const rename = new Map(); // duplicate name -> canonical name
    for (const name of readdirSync(caxxDir)
        .filter((n) => n.endsWith(".caxx")).sort()) {
        const text = readFileSync(join(caxxDir, name), "utf8");
        const header = JSON.parse(text.slice(0, text.indexOf("\n")));
        const key = JSON.stringify([
            header.compilerVersion, header.compilerHash, header.target,
            header.amigaDos, header.numberWidth, header.runtime,
            header.kind, header.entry, header.options,
            header.leadingIncludes,
        ]);
        if (canonical.has(key)) {
            rename.set(name, canonical.get(key));
            rmSync(join(caxxDir, name));
        } else {
            canonical.set(key, name);
        }
    }
    if (rename.size > 0) {
        for (const entry of catalog) {
            entry.caxx = [...new Set((entry.caxx ?? []).map((path) => {
                const name = path.slice("caxx/".length);
                return "caxx/" + (rename.get(name) ?? name);
            }))];
        }
        console.log(`caxx prebuild: pruned ${rename.size} duplicate `
            + `snapshot files harvested by parallel chunks`);
    }
}
const caxxFiles = readdirSync(caxxDir).filter((n) => n.endsWith(".caxx"));
const caxxBytes = caxxFiles.reduce(
    (sum, name) => sum + statSync(join(caxxDir, name)).size, 0);
const caxxless = catalog.filter((e) => !e.caxx || e.caxx.length === 0);
console.log(
    `caxx prebuild: ${catalog.length - caxxless.length}/${catalog.length} `
    + `entries seeded, ${caxxFiles.length} snapshot files, `
    + `${caxxBytes} bytes, in `
    + `${((Date.now() - prebuildStarted) / 1000).toFixed(1)}s `
    + `(curated compile; AmigaDOS harvested in the sweep)`);
for (const entry of caxxless) {
    console.log(`  no snapshot for ${entry.id} `
        + `(libraries parse at Run time)`);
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
