// VCS target checks: compile the banner example through the
// embedding API, assemble the 4 KB ROM with dasm, and verify
// the subset diagnostics. Run with the test-environment cache:
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/check_vcs.ts
// Stella rendering is checked separately (screenshot harness);
// this script proves compile + ROM shape + subset errors.
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const read = (path: string) => Deno.readTextFileSync(root + path);
const files: Record<string, string> = {};
for (const name of ["core", "runtime", "vcs"]) {
    files[`/lib/${name}.cazz`] = read(`lib/${name}.cazz`);
}
files["/main.cazz"] = read("examples/178_VCS_hello.cazz");

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};

const { asm } = await compileCazzillo({
    files, entry: "/main.cazz", target: "vcs", logLevel: "quiet",
});
check("banner kernel in asm", asm.includes("STA $0D") && asm.includes("ORG $FFFA"));
// The banner macro is declarative Cazzillo, not a built-up asm
// string: no buffer concatenation, no escaped quotes in the
// library source, and the kernel pokes compile to literal
// LDA #value / STA $0D with the repeat counted in X.
const vcsLib = read("lib/vcs.cazz");
check("banner source has no asm string building",
    !vcsLib.includes("buffer") && !vcsLib.includes('\\"'));
check("banner row counted in X", asm.includes("small counted loop, index in X"));
check("poke known address is LDA/STA",
    asm.includes("poke byte through accumulator to known address $0D"));
const dir = Deno.makeTempDirSync();
Deno.writeTextFileSync(dir + "/hello.asm", asm);
const dasm = Deno.env.get("DASM") ?? "dasm";
const out = await new Deno.Command(dasm, {
    args: [dir + "/hello.asm", "-f3", "-o" + dir + "/hello.bin"],
    stdout: "piped", stderr: "piped",
}).output();
check("dasm assembles ROM", out.success,
    new TextDecoder().decode(out.stderr).trim());
const rom = Deno.readFileSync(dir + "/hello.bin");
check("ROM is 4096 bytes", rom.length === 4096, `(${rom.length})`);
const vector = rom[4092] | (rom[4093] << 8);
check("reset vector is $F000", vector === 0xf000,
    `($${vector.toString(16)})`);

for (const [name, source] of [
    ["print rejected", 'include "lib/vcs.cazz"\nprint 42\n'],
    ["Long rejected", "'x 70000 !l\n"],
    ["array rejected", "'a array 4 Byte\n"],
    ["banner too long", 'include "lib/vcs.cazz"\nbanner "CAZZILLOCAZZILLO"\n'],
] as const) {
    let rejected = false;
    try {
        await compileCazzillo({
            files: { ...files, "/main.cazz": source },
            entry: "/main.cazz", target: "vcs", logLevel: "quiet",
        });
    } catch {
        rejected = true;
    }
    check(name, rejected);
}

if (failures > 0) {
    console.log(`${failures} VCS check(s) failed`);
    Deno.exit(1);
}
console.log("all VCS checks passed");
