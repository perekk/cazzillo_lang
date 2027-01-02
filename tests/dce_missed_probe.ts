// Missed-DCE probe (Ottavio, 2027-01-02): two
// reference-counting shapes kept dead definitions in
// the binary. A struct field name after the path
// slash is a literal component, never a variable, but
// countReferences counted it as a reference to a
// same-named definition (the mouse-x accessor survived
// on the Retro struct's mouse-x field, font-* likewise
// in native). And references inside a macro or
// macro-helper body executed at compile time, while
// the macro expanded, but counted as runtime
// references (gfx-spr-char survived on the spr macro's
// compile-time helper). On the final program neither
// keeps a runtime definition alive; inside a macro
// expansion the simulator still executes those bodies,
// so there the counting is unchanged.
//
// Run: deno run --allow-all tests/dce_missed_probe.ts

import { compileCazzillo } from "../cazz.ts";

let failures = 0;
function check(name: string, condition: boolean, detail = "") {
    if (condition) {
        console.log(`ok ${name}`);
    } else {
        failures++;
        console.log(`FAIL ${name}${detail ? `: ${detail}` : ""}`);
    }
}

const libFiles: Record<string, string> = {};
for await (const entry of Deno.readDir(new URL("../lib", import.meta.url))) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`/lib/${entry.name}`] = await Deno.readTextFile(
            new URL(`../lib/${entry.name}`, import.meta.url));
    }
}
async function compileAsm(source: string, target?: "linux"): Promise<string> {
    const result = await compileCazzillo({
        files: { ...libFiles, "/main.cazz": source },
        entry: "/main.cazz",
        logLevel: "quiet",
        target,
    });
    return result.asm;
}

const HEAD = `include "lib/std.cazz"\n`;

// Field read and field write with a same-named dead
// function: the function must go, asm identical to
// the program without it.
const fieldBase = `${HEAD}struct Punto [ 'x Number 'y Number ]\n'p new Punto [ 'x 3 'y 4 ]\np/x: p/x + 1\nprint p/x\n`;
const fieldWith = await compileAsm(`${fieldBase}'x :[ 99 ]\n`);
const fieldWithout = await compileAsm(fieldBase);
check("same-named field keeps no dead function",
    fieldWith === fieldWithout);

// The spr macro's compile-time helper chain
// (gfx-spr-text calling gfx-spr-char), the mouse-x/y
// accessors kept by same-named struct fields, and the
// bilinear smooth present: none is used by this
// program, so none may reach the asm. present-smooth
// is referenced only by its own definition here.
const loresAsm = await compileAsm(
    `${HEAD}include "lib/linux.cazz"\ninclude "lib/os.cazz"\ninclude "lib/file.cazz"\ninclude "lib/x11.cazz"\ninclude "lib/lores.cazz"\nspr ball [ "....######...." "..##########.." ".############." "##############" "##############" ".############." "..##########.." "....######...." ]\nopen-lores-window "probe" 320 200\nwait-blank\nclose-window\nprint 1\n`,
    "linux");
check("macro helper chain keeps no dead helper",
    !loresAsm.includes("'gfx-spr-char'"));
check("same-named struct fields keep no mouse accessors",
    !loresAsm.includes("'mouse-x' ()") && !loresAsm.includes("'mouse-y' ()"));
check("unused smooth present is eliminated",
    !loresAsm.includes("'retro-smooth-row'"));

if (failures > 0) {
    console.log(`${failures} failure(s)`);
    Deno.exit(1);
}
console.log("all missed-DCE checks passed");
