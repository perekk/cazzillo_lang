// Build the studio into dist/ (gitignored).
//
// What the future GitHub Actions deployment will do on every push to
// the compiler channel branch, this script does locally: bundle the
// compiler straight from ../cazz.ts, snapshot lib/*.cazz and the demo
// example into a virtual-filesystem JSON, and stamp the page with the
// compiler commit it was built from. If the compiler is broken, this
// build (and its smoke checks) fails and nothing new is published.

import { build } from "esbuild";
import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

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
});
await build({ ...common, entryPoints: [join(studioDir, "src/compiler-worker.js")], outfile: join(distDir, "compiler-worker.js") });

cpSync(join(studioDir, "index.html"), join(distDir, "index.html"));
cpSync(join(studioDir, "emulator.html"), join(distDir, "emulator.html"));

// Virtual filesystem snapshot: the system libraries the compiler's
// include directives resolve against, plus the demo shown at startup.
const files = {};
for (const name of readdirSync(join(repoDir, "lib")).filter((n) => n.endsWith(".cazz")).sort()) {
    files["/lib/" + name] = readFileSync(join(repoDir, "lib", name), "utf8");
}
const git = (args) => execFileSync("git", args, { cwd: repoDir, encoding: "utf8" }).trim();
// In CI the checkout is a detached HEAD, so prefer the Actions
// environment for the branch/commit stamp shown on the page.
const vfs = {
    files,
    example: readFileSync(join(repoDir, "examples/66_C64_demo.cazz"), "utf8"),
    commit: process.env.GITHUB_SHA ? process.env.GITHUB_SHA.slice(0, 7) : git(["rev-parse", "--short", "HEAD"]),
    branch: process.env.GITHUB_REF_NAME || git(["rev-parse", "--abbrev-ref", "HEAD"]),
};
writeFileSync(join(distDir, "vfs.json"), JSON.stringify(vfs));

for (const name of readdirSync(distDir).sort()) {
    console.log(name, statSync(join(distDir, name)).size, "bytes");
}
console.log("compiler:", vfs.branch, "@", vfs.commit);
