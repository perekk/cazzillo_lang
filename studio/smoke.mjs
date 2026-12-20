// Headless smoke test for the built studio (dist/).
//
// Runs the exact compiler-worker bundle the page ships, under Node
// with a minimal `self` shim, compiles the startup demo (plasma)
// over the built virtual filesystem, assembles the result with the
// same browser dasm package the page uses, and checks the .prg.
// Used locally and as the GitHub Pages deploy gate: if the compiler
// or the bundle is broken, this fails and nothing new is published.
//
// Usage: npm run build && node smoke.mjs

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import dasmModule from "dasm";

// The dasm package is CommonJS with an __esModule default; under
// Node ESM the callable sits at .default.default, while esbuild
// unwraps it for the browser bundle.
const dasm = typeof dasmModule === "function" ? dasmModule : dasmModule.default;

const studioDir = dirname(fileURLToPath(import.meta.url));
const distDir = join(studioDir, "dist");
const vfs = JSON.parse(readFileSync(join(distDir, "vfs.json"), "utf8"));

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
    console.error(`smoke: suspicious .prg: ${result.data.length} bytes, load address $${loadAddress.toString(16)}`);
    process.exit(1);
}
const { createHash } = await import("node:crypto");
const md5 = createHash("md5").update(result.data).digest("hex");
console.log(`smoke: dasm -> prg ok (${result.data.length} bytes, load address $0801, md5 ${md5})`);
console.log(`smoke: compiler ${vfs.branch} @ ${vfs.commit}`);
