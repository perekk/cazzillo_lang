// Compact slice 2: allocation that is fully
// overwritten pays no zero-fill, the SYSMSG_3 copy
// chunks only past 255 bytes, change bounds trap
// through one SBC chain, fixed counters count down
// with ADM, and the wide slot moves loop in compact
// mode. Byte wins only, same display either mode
// (check_sharp runs the programs; this probe pins
// the shapes and the size relations).
//
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/sharp_compact2_probe.ts
import { compileCazzillo } from "../cazz.ts";

const root = new URL("..", import.meta.url).pathname;
const files: Record<string, string> = {};
for (const name of ["core", "std", "runtime", "sharp"]) {
    files[`/lib/${name}.cazz`] = Deno.readTextFileSync(
        root + `lib/${name}.cazz`);
}

let failures = 0;
const check = (name: string, ok: boolean, detail = "") => {
    console.log(`${ok ? "ok" : "FAIL"} ${name}${detail ? " " + detail : ""}`);
    if (!ok) failures++;
};

async function compileSharp(source: string, compact: boolean) {
    return await compileCazzillo({
        files: { ...files, "/main.cazz": source },
        entry: "/main.cazz", target: "sharp", sharpRam: 10000,
        sharpRom: "A03", compact, logLevel: "quiet",
    });
}

// STRJOIN overwrites every allocated byte: bump
// allocation, no DELU zero-fill in the image, and
// the copy is the SYSMSG_3 chunk loop.
{
    const src = `include "lib/std.cazz"\n's "ab"\n't "cd"\nprin s . t\n`;
    const c = await compileSharp(src, true);
    const s = await compileSharp(src, false);
    // Slice 3 inlines the single-site bump routine
    // at its call site, so no RT_ALLOC_BUMP label
    // remains; the bump core's heap store is the
    // shape that stays.
    check("strjoin compact bump, no DELU",
        c.asm.includes("STA RT_HEAP")
        && !c.asm.includes("$D3C4")
        && !/^RT_ALLOC:/m.test(c.asm));
    check("strjoin compact SYSMSG_3 copy",
        c.asm.includes("SJP $D049"));
    check("strjoin compact smaller than speed",
        (c.sharpBytes ?? 0) < (s.sharpBytes ?? 0),
        `(compact ${c.sharpBytes}, speed ${s.sharpBytes})`);
}

// A join past the ROM one-byte count still builds
// (the chunk loop), in both modes.
{
    const long = "a".repeat(300);
    const src = `include "lib/std.cazz"\n's "${long}"\n't "${long}"\n'u s . t\nprin u\n`;
    const c = await compileSharp(src, true);
    check("strjoin 300+300 compact builds with chunk loop",
        c.asm.includes("RT_COPY_full:"));
}

// ALLOC and ALLOC_BUMP together: one bump core.
{
    const src = `include "lib/std.cazz"\n'arr array 10 Byte\n's "ab"\n't "cd"\nchange arr 3 200 !<\nprin arr at 3 prin " " prin s . t\n`;
    const c = await compileSharp(src, true);
    // One STA RT_HEAP is the entry heap init, the
    // other is the single bump core.
    const bumps = c.asm.match(/STA RT_HEAP\n/g)?.length ?? 0;
    check("alloc+bump share one bump core",
        c.asm.includes("SJP RT_BUMP_CORE") && bumps === 2,
        `(heap stores ${bumps})`);
    check("alloc+bump keeps DELU zero-fill for array-new",
        c.asm.includes("SJP $D3C4"));
}

// Change bounds: the SBC trap form, no CPA pair.
{
    const src = `include "lib/std.cazz"\n'arr array 4 Number\nchange arr 2 1234\nprin arr at 2\n`;
    const c = await compileSharp(src, true);
    check("change bounds SBC trap",
        c.asm.includes("SBC RT_TMP+1")
        && c.asm.includes("RT_CW_ok:"));
}

// Fixed 16-step counters count down with ADM.
{
    const src = `include "lib/sharp.cazz"\n'x peek 28748\n'y peek 28749\nprin x * y\n`;
    const c = await compileSharp(src, true);
    check("mul16 down-count",
        c.asm.includes("ADM RT_COUNT+1,#$FF")
        && !c.asm.includes("CPA #$10"));
}

// Wide slot moves loop in compact, unroll in speed.
{
    const src = `include "lib/std.cazz"\n'u 18446744073709551615 !2l\nu: u + 1 !2l\nprin u\n`;
    const c = await compileSharp(src, true);
    const s = await compileSharp(src, false);
    check("poptowide8 compact loops",
        c.asm.includes("RT_PTW8_loop:")
        && !s.asm.includes("RT_PTW8_loop:"));
    check("wide compact smaller than speed",
        (c.sharpBytes ?? 0) < (s.sharpBytes ?? 0),
        `(compact ${c.sharpBytes}, speed ${s.sharpBytes})`);
}

// !str allocations are overwritten too: no DELU.
{
    const src = `include "lib/std.cazz"\n'x 12345\nprin x !str\n`;
    const c = await compileSharp(src, true);
    const s = await compileSharp(src, false);
    check("num2str compact bump, no DELU, not larger",
        !c.asm.includes("$D3C4")
        && (c.sharpBytes ?? 0) <= (s.sharpBytes ?? 0),
        `(compact ${c.sharpBytes}, speed ${s.sharpBytes})`);
}

console.log(failures === 0 ? "ALL OK" : `${failures} FAILURES`);
if (failures > 0) Deno.exit(1);
