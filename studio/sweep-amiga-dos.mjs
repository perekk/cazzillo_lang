// AmigaDOS catalog sweep, run by build.mjs in parallel
// child processes (one chunk of examples/ each).
//
// The Studio AmigaDOS example list is true by
// construction: build.mjs compiles every examples/*.cazz
// in AmigaDOS mode through the shipped compiler-worker
// bundle -- compile, HUNK assembly and DOS ADF wrap, the
// exact Run pipeline -- and only the programs that pass
// enter the catalog. The refusals, with their named
// reasons, are recorded in examples.json and the build
// log instead of being silently dropped.
//
// The same compilations also harvest prebuilt .caxx
// library snapshots (exportCaxx): the selected ones
// (caxx-select.mjs; the program snapshot only for the
// promoted DOS demo 185) are written into the caxx
// directory build.mjs passes, and their dist-relative
// paths ride the JSON line, so an AmigaDOS Run in the
// page seeds its worker instead of re-parsing the
// libraries.
//
// Usage: node sweep-amiga-dos.mjs [--caxx-dir=<dir>]
//        <file.cazz> [...]
// Prints one JSON line per file:
//   { file, ok, caxx?: ["caxx/<name>", ...], error? }.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { selectCaxxSnapshots, writeCaxxSnapshots } from "./caxx-select.mjs";

const studioDir = dirname(fileURLToPath(import.meta.url));
const repoDir = join(studioDir, "..");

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

const args = process.argv.slice(2);
const caxxDirArg = args.find((a) => a.startsWith("--caxx-dir="));
const caxxDir = caxxDirArg ? caxxDirArg.slice("--caxx-dir=".length) : null;
for (const file of args.filter((a) => !a.startsWith("--caxx-dir="))) {
    reply = null;
    try {
        await self.onmessage({
            data: {
                files: {
                    ...files,
                    "/main.cazz": readFileSync(
                        join(repoDir, "examples", file), "utf8"),
                },
                entry: "/main.cazz",
                zpRegisters: false,
                target: "amiga",
                amigaDos: true,
                // The page always sends the VIC-20 layout
                // select's value (16k default); it is
                // part of the snapshot options key even
                // for the Amiga target, so mirror it.
                vic20Ram: "16k",
                sharpRom: "A03",
                compact: false,
                allowSelfmod: false,
                dosCommand: "cazzillo",
                dosArgs: "",
                exportCaxx: caxxDir !== null,
            },
        });
    } catch (e) {
        console.log(JSON.stringify({
            file, ok: false,
            error: String(e && e.message ? e.message : e),
        }));
        continue;
    }
    if (reply && reply.ok && reply.hunk && reply.adf) {
        let caxx = [];
        if (caxxDir !== null) {
            const selected = selectCaxxSnapshots(reply.caxxSnapshots, {
                source: readFileSync(join(repoDir, "examples", file), "utf8"),
                target: "amiga",
                amigaDos: true,
                includeProgram: false,
            });
            caxx = writeCaxxSnapshots(caxxDir, selected);
        }
        console.log(JSON.stringify({ file, ok: true, caxx }));
    } else {
        console.log(JSON.stringify({
            file, ok: false,
            error: (reply && reply.message) || "compile failed",
        }));
    }
}
