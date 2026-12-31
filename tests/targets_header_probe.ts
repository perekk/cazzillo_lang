// Library targets header probe: a leading
//   ; targets: [sharp]
// comment guards the include. Including a platform
// library for another target is a clear error at the
// include naming the library and both targets, instead
// of a backend complaint inside a naked body. No
// header means every target; the simulator is exempt
// (platform libraries carry sim bodies for it);
// amiga-dos is distinct from bare-metal amiga.
//
// Run: deno run --allow-all tests/targets_header_probe.ts
// Exit code is non-zero when a case stops behaving.

import "../cazz.ts"; // wires parser/vocabulary callbacks
import { S, resetCompilerState } from "../src/ast.ts";
import { createVocabulary } from "../src/vocabulary.ts";
import { tokenizeProgram } from "../src/parser.ts";

type Case = {
    name: string;
    target: string;
    amigaDos?: boolean;
    source: string;
    error?: string;
};

function probe(c: Case): { ok: boolean; error: string } {
    resetCompilerState();
    S.hostDiagnostics = [];
    S.compilerLogLevel = "quiet";
    S.vocabulary = createVocabulary();
    S.compileTarget = c.target;
    S.amigaDos = c.amigaDos ?? false;
    try {
        tokenizeProgram(c.source, "probe.cazz", S.vocabulary, c.target);
        return { ok: true, error: "" };
    } catch (e) {
        const diag = (S.hostDiagnostics ?? [])[0];
        return { ok: false, error: diag?.message ?? (e as Error).message };
    } finally {
        S.hostDiagnostics = null;
    }
}

const malformed = await Deno.makeTempFile({ suffix: ".cazz" });
await Deno.writeTextFile(malformed, "; targets: sharp\n'x 1\n");
const unknown = await Deno.makeTempFile({ suffix: ".cazz" });
await Deno.writeTextFile(unknown, "; targets: [c128]\n'x 1\n");
const mixed = await Deno.makeTempFile({ suffix: ".cazz" });
await Deno.writeTextFile(mixed, "; targets: [c64 !sharp]\n'x 1\n");

const cases: Case[] = [
    { name: "sharp-real on c64 refused", target: "c64", source: `include "lib/sharp-real.cazz"`, error: "lib/sharp-real.cazz is for target sharp, but the current target is c64" },
    { name: "sharp on sharp", target: "sharp", source: `include "lib/sharp.cazz"` },
    { name: "real shim nested on c64 refused", target: "c64", source: `include "lib/real.cazz"`, error: "lib/real.cazz is for target sharp, but the current target is c64" },
    { name: "c64 library on vic20 refused", target: "vic20", source: `include "lib/c64.cazz"`, error: "lib/c64.cazz is for target c64, but the current target is vic20" },
    { name: "vic20 library on vic20", target: "vic20", source: `include "lib/vic20.cazz"` },
    { name: "core and std on c64", target: "c64", source: `include "lib/std.cazz"` },
    { name: "core on linux", target: "linux", source: `include "lib/core.cazz"` },
    { name: "sharp library in simulator", target: "sim", source: `include "lib/sharp-real.cazz"` },
    { name: "decimal on sharp refused", target: "sharp", source: `include "lib/decimal.cazz"`, error: "lib/decimal.cazz is not for target sharp" },
    { name: "decimal on linux", target: "linux", source: `include "lib/decimal.cazz"` },
    { name: "decimal in simulator", target: "sim", source: `include "lib/decimal.cazz"` },
    { name: "amiga-dos library on bare amiga refused", target: "amiga", source: `include "lib/amiga-dos.cazz"`, error: "lib/amiga-dos.cazz is for target amiga-dos, but the current target is amiga" },
    { name: "amiga library in amiga-dos refused", target: "amiga", amigaDos: true, source: `include "lib/amiga.cazz"`, error: "lib/amiga.cazz is for target amiga, but the current target is amiga-dos" },
    { name: "amiga-dos library in amiga-dos", target: "amiga", amigaDos: true, source: `include "lib/amiga-dos.cazz"` },
    { name: "malformed header", target: "c64", source: `include "${malformed}"`, error: "malformed targets header" },
    { name: "unknown target in header", target: "c64", source: `include "${unknown}"`, error: "unknown target c128 in targets header" },
    { name: "mixed plain and negated refused", target: "c64", source: `include "${mixed}"`, error: "do not mix plain and negated" },
];

let failures = 0;
for (const c of cases) {
    const r = probe(c);
    const pass = c.error !== undefined
        ? !r.ok && r.error.includes(c.error)
        : r.ok;
    if (!pass) failures++;
    console.log(`${pass ? "ok" : "FAIL"} ${c.name}${pass ? "" : ` -- ok=${r.ok} error=${JSON.stringify(r.error)}`}`);
}
console.log(`${cases.length - failures}/${cases.length} targets header cases passed`);
if (failures > 0) Deno.exit(1);
