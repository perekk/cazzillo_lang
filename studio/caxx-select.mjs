// Which prebuilt .caxx snapshots the Studio build ships
// for one catalog entry, selected from everything a
// harvest compilation built or used (compiler-worker
// exportCaxx). Shared by sweep-amiga-dos.mjs (the
// AmigaDOS entries) and prebuild-caxx.mjs (the curated
// catalog); build.mjs owns the dist/caxx directory the
// selected texts are written into.
//
// The compiler's cache has three snapshot kinds (see
// src/caxx.ts): "program" (the whole parsed program),
// "file" (one link of the leading-include chain: the
// grouped library state up to that file) and "prefix"
// (the fallback library prefix). Shipping everything
// would be quadratic -- every chain link embeds the
// whole prefix up to its file, ~2 MB for the plasma
// demo's last link alone -- so per entry we ship:
//
//   - the longest "file" link: an edited demo still
//     hits it (the body is re-parsed, the libraries are
//     not), and it is the link a program with the same
//     includes needs;
//   - the "program" snapshot for the startup demo
//     only: the visitor's first Run is then a pure hit
//     (~1 s for plasma, measured). Every demo's program
//     snapshot would add ~47 MB raw to dist for the
//     ~1.5 s a chain hit already saves down to a body
//     parse, so the other entries ship the link only;
//   - a "prefix" snapshot only when the chain produced
//     no file link (the fallback path served the
//     compilation), so those entries are covered too.
//
// A harvest process compiles many entries in one worker
// module, so its export accumulates snapshots from
// earlier entries too. Selection therefore anchors on
// the entry's own program snapshot -- identified by
// the sha256 of the entry source in its dependency
// list, plus target and AmigaDOS mode -- and takes the
// longest file link (or the prefix) whose target,
// mode and options match that program snapshot and
// whose dependencies are a subset of the program's
// include closure. An entry with no program snapshot
// (cache fallback, or a snapshot too large to store)
// ships nothing and simply parses its libraries at Run
// time, as before; build.mjs logs it.
//
// Intermediate links still ship whenever they are the
// longest link of some other entry. Selection never
// decides correctness: every shipped snapshot's header
// (compiler version + source hash, target, options,
// dependency source hashes) is validated by the
// compiler at load time, and a mismatch is a miss.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export function caxxHeaderOf(text) {
    const newline = text.indexOf("\n");
    if (newline < 0) return null;
    try {
        const header = JSON.parse(text.slice(0, newline));
        return header.magic === "caxx" ? header : null;
    } catch {
        return null;
    }
}

export function sha256Hex(text) {
    return createHash("sha256").update(text, "utf8").digest("hex");
}

// Content-addressed file name: identical snapshots
// harvested by several entries/processes land on the
// same file, and the name changes exactly when the
// snapshot (hence compiler or libraries) changes, so
// browsers may cache it hard.
export function caxxFileName(text) {
    return createHash("sha256").update(text).digest("hex").slice(0, 16)
        + ".caxx";
}

// Select the snapshots to ship for one entry from a
// harvest export. `source` is the entry source as
// compiled at /main.cazz, `target`/`amigaDos` its Run
// options, `includeProgram` the demo rule above.
// Returns [{ name, text, header }], possibly empty.
export function selectCaxxSnapshots(texts, {
    source, target, amigaDos, includeProgram,
}) {
    const sourceHash = sha256Hex(source);
    const snapshots = [];
    for (const text of texts || []) {
        const header = caxxHeaderOf(text);
        if (header) snapshots.push({ text, header });
    }
    const program = snapshots.find(({ header }) =>
        header.kind === "program"
        && header.target.startsWith(target + "/")
        && header.amigaDos === amigaDos
        && header.deps.some(([path, hash]) =>
            path === "/main.cazz" && hash === sourceHash));
    if (!program) return [];
    const closure = new Map(program.header.deps);
    const anchored = ({ header }) =>
        header.target === program.header.target
        && header.amigaDos === program.header.amigaDos
        && header.deps.every(([path, hash]) =>
            closure.get(path) === hash);
    let longestFile = null;
    let prefix = null;
    for (const snapshot of snapshots) {
        const { header } = snapshot;
        if (!anchored(snapshot)) continue;
        if (header.kind === "file"
            && header.options === program.header.options) {
            if (!longestFile
                || header.leadingIncludes.length
                    > longestFile.header.leadingIncludes.length) {
                longestFile = snapshot;
            }
        } else if (header.kind === "prefix") {
            prefix = snapshot;
        }
    }
    const selected = [];
    if (longestFile) selected.push(longestFile);
    else if (prefix) selected.push(prefix);
    if (includeProgram) selected.push(program);
    return selected.map(({ text, header }) => ({
        name: caxxFileName(text), text, header,
    }));
}

// Write selected snapshots into the dist/caxx directory
// (created on demand), atomically, skipping files a
// parallel harvest process already wrote. Returns the
// dist-relative paths ("caxx/<name>") for the catalog.
export function writeCaxxSnapshots(dir, selected) {
    mkdirSync(dir, { recursive: true });
    const paths = [];
    for (const { name, text } of selected) {
        const path = join(dir, name);
        if (!existsSync(path)) {
            const temp = `${path}.tmp-${process.pid}-${
                Math.random().toString(36).slice(2, 10)}`;
            writeFileSync(temp, text);
            try {
                renameSync(temp, path);
            } catch {
                // A parallel process won the rename race;
                // the content-addressed file is identical.
            }
        }
        paths.push("caxx/" + name);
    }
    return paths;
}
