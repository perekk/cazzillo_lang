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
// Usage: node sweep-amiga-dos.mjs <file.cazz> [...]
// Prints one JSON line per file: { file, ok, error? }.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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

for (const file of process.argv.slice(2)) {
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
                dosCommand: "cazzillo",
                dosArgs: "",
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
        console.log(JSON.stringify({ file, ok: true }));
    } else {
        console.log(JSON.stringify({
            file, ok: false,
            error: (reply && reply.message) || "compile failed",
        }));
    }
}
