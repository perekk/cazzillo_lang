// Prebuild .caxx library snapshots for curated catalog
// entries, run by build.mjs in parallel child processes
// (one chunk of entries each, like the AmigaDOS sweep).
//
// Each entry is compiled through the shipped
// compiler-worker bundle with exactly the options the
// page's Run sends for it (target, allow-selfmod from
// the entry, VIC-20 RAM layout from the entry or the
// page default, Sharp ROM A03, compact off) plus
// exportCaxx, and the snapshots selected by
// caxx-select.mjs are written into dist/caxx/. The page
// fetches them when the entry is loaded and seeds the
// fresh worker, so the first Run hits the prebuilt
// library snapshot instead of re-parsing the libraries
// (~30 s for a graphics demo in the browser).
//
// Usage: node prebuild-caxx.mjs <entries.json> <caxx-dir>
// entries.json: [{ id, kind, target, amigaMode?,
//   allowSelfmod?, vic20Ram?, includeProgram?, source }]
// Prints one JSON line per entry:
//   { id, ok, caxx: ["caxx/<name>", ...], ms, error? }
// A curated entry that fails to compile is reported
// ok:false and build.mjs fails the build on it (the
// smoke gate would reject it anyway, later and with
// less context).

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectCaxxSnapshots, writeCaxxSnapshots } from "./caxx-select.mjs";

const studioDir = dirname(fileURLToPath(import.meta.url));
const repoDir = join(studioDir, "..");
const [entriesPath, caxxDir] = process.argv.slice(2);
const entries = JSON.parse(readFileSync(entriesPath, "utf8"));

const files = {};
for (const name of readdirSync(join(repoDir, "lib"))
    .filter((n) => n.endsWith(".cazz")).sort()) {
    files["/lib/" + name] = readFileSync(join(repoDir, "lib", name), "utf8");
}

let reply = null;
globalThis.self = {
    postMessage: (message) => {
        if (message.type !== "progress") reply = message;
    },
};
await import(join(studioDir, "dist", "compiler-worker.js"));

for (const entry of entries) {
    reply = null;
    const started = Date.now();
    try {
        await self.onmessage({
            data: {
                files: { ...files, "/main.cazz": entry.source },
                entry: "/main.cazz",
                allowSelfmod: entry.allowSelfmod === true,
                target: entry.target,
                // The page always sends the VIC-20 layout
                // select's value (entry-declared or the
                // 16k page default); it is part of the
                // snapshot options key even for other
                // targets, so mirror it exactly.
                vic20Ram: entry.vic20Ram ?? "16k",
                sharpRom: "A03",
                compact: false,
                amigaDos: entry.amigaMode === "dos",
                dosCommand: "cazzillo",
                dosArgs: entry.dosArgs ?? "",
                exportCaxx: true,
            },
        });
    } catch (e) {
        console.log(JSON.stringify({
            id: entry.id, ok: false,
            error: String(e && e.message ? e.message : e),
        }));
        continue;
    }
    if (!reply || !reply.ok) {
        console.log(JSON.stringify({
            id: entry.id, ok: false,
            error: (reply && reply.message) || "compile failed",
        }));
        continue;
    }
    const selected = selectCaxxSnapshots(reply.caxxSnapshots, {
        source: entry.source,
        target: entry.target,
        amigaDos: entry.amigaMode === "dos",
        includeProgram: entry.includeProgram === true,
    });
    console.log(JSON.stringify({
        id: entry.id, ok: true,
        caxx: writeCaxxSnapshots(caxxDir, selected),
        ms: Date.now() - started,
    }));
}
