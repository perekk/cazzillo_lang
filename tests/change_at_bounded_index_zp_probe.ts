// Change through an at-selected inner array at a
// non-literal index proven inside the known length
// (i band 1, i % 2, an either of bounded branches)
// records its element write under every inner array
// the index can reach, instead of poisoning every
// array: a small change joins both inners' binders,
// a big change widens both. An index nobody bounds
// (a bare parameter, a Byte parameter whose seeded
// maximum still reads zero before the fixpoint, a
// mask wider than the length) can read past the end
// and proves nothing. The same bounded join serves
// a foreach over the at-selected inner array.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/change_at_bounded_index_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-changeatbounded-" });
async function runCli(args: string[]) {
    const p = new Deno.Command("deno", { args: ["run", "--allow-all", "cazz.ts", ...args], cwd: root, stdout: "piped", stderr: "piped" });
    const out = await p.output();
    return { success: out.success, stdout: new TextDecoder().decode(out.stdout), stderr: new TextDecoder().decode(out.stderr) };
}
let failures = 0;
function check(name: string, ok: boolean, detail = "") {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -- ${detail}`}`);
    if (!ok) failures++;
}
async function program(name: string, source: string, expected: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, source);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes(expected), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const wide = (asm: string) =>
    (asm.match(/64-bit three-way compare/g) ?? []).length;
const body = (setup: string, iterable: string) => `include "lib/c64.cazz"
${setup}
'acc 0
foreach ${iterable} '_' 'v' [
  if v < 10000000000 !2l [ acc: acc + 1 ]
  if v > 1500000000 !2l [ acc: acc + 10 ] ]
prin acc prin " DONE"
`;
const rows = `'inner array [1000000000 !2l 2000000000 !2l]
'other array [1100000000 !2l 2100000000 !2l]
'rows array [inner other]`;
const fn = (index: string, value: string, type = "Number") =>
    `${rows}\n'f :['i ${type} change [rows at ${index}] 0 ${value}]\nf 1`;
const bandSmallInner = await program("band-small-inner",
    body(fn("[i band 1]", "1200000000 !2l"), "inner"), "12 DONE");
check("small change at band index joins inner binder",
    wide(bandSmallInner) === 1, `wide compares: ${wide(bandSmallInner)}`);
const bandSmallOther = await program("band-small-other",
    body(fn("[i band 1]", "1200000000 !2l"), "other"), "12 DONE");
check("small change at band index joins other binder",
    wide(bandSmallOther) === 1, `wide compares: ${wide(bandSmallOther)}`);
const bandBigInner = await program("band-big-inner",
    body(fn("[i band 1]", "20000000000 !2l"), "inner"), "12 DONE");
check("big change at band index widens inner binder",
    wide(bandBigInner) === 2, `wide compares: ${wide(bandBigInner)}`);
const modSmall = await program("mod-small-inner",
    body(fn("[i % 2]", "1200000000 !2l"), "inner"), "12 DONE");
check("small change at mod index joins inner binder",
    wide(modSmall) === 1, `wide compares: ${wide(modSmall)}`);
const eitherSmall = await program("either-small-inner",
    body(fn("[either i < 5 [0] [1]]", "1200000000 !2l"), "inner"),
    "12 DONE");
check("small change at either index joins inner binder",
    wide(eitherSmall) === 1, `wide compares: ${wide(eitherSmall)}`);
const unproven = await program("unproven-inner",
    body(fn("i", "1200000000 !2l"), "inner"), "12 DONE");
// The only call site passes 1, so the whole-program
// parameter interval proves the index inside the
// length in the second deferred pass
// (change_at_interval_index probe).
check("change at call-site-proven index joins inner binder",
    wide(unproven) === 1, `wide compares: ${wide(unproven)}`);
const byteParam = await program("byte-param-inner",
    body(fn("i", "1200000000 !2l", "Byte"), "inner"), "12 DONE");
check("change at call-site-proven Byte index joins inner binder",
    wide(byteParam) === 1, `wide compares: ${wide(byteParam)}`);
const wideMask = await program("wide-mask-inner",
    body(fn("[i band 3]", "1200000000 !2l"), "inner"), "12 DONE");
// The mask alone is wider than the length, but the
// parameter interval [1,1] bounds the band result.
check("change at mask over proven index joins inner binder",
    wide(wideMask) === 1, `wide compares: ${wide(wideMask)}`);
const readSide = await program("foreach-at-band",
    body(`${rows}\n'i 1`, "[rows at [i band 1]]"), "12 DONE");
check("foreach over at band index joins both inners",
    wide(readSide) === 1, `wide compares: ${wide(readSide)}`);
console.log(failures === 0 ? "CHANGE AT BOUNDED INDEX ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures !== 0) Deno.exit(1);
