// Struct field zp+offset probe: hot struct slots in the
// zero-page pool, field load/store straight through
// (slot),Y, direct assignment into the destination slot,
// direct right operand in plus/minus, aliasing through a
// second struct variable, array element fields, a struct
// parameter, pair/struct/Long fields, and a field past
// the indirect-index range (offset 260, TOS fold kept).
// Simulator semantics and C64 zp compile must agree, with
// zero classic fallback.
//
// Run: deno run --allow-all tests/struct_field_zp_probe.ts

const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-struct-field-" });
const sourcePath = `${dir}/structprobe.cazz`;
const bigFields = Array.from({ length: 130 }, (_, i) => `'f${i} Number`).join(" ");
Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Inner ['v Number]
struct Ent ['pos Number 'life Byte 'score Long 'name String 'inner Inner]
'ent new Ent ['pos 1234 'life 7 !< 'score 99 !l 'name "ciao" 'inner new Inner ['v 55]]
'alias ent
alias -> pos: alias -> pos + 1
prin ent -> pos prin " "
prin ent -> life !n + ent -> pos prin " "
prin ent -> pos - ent -> life !n prin " "
'accL ent -> score
prin accL prin " "
's ent -> name
prin s prin " "
'in ent -> inner
prin in -> v prin " "
prin ent -> inner -> v prin " "
ent: new Ent ['pos 10 'life 1 !< 'score 2 !l 'name "x" 'inner new Inner ['v 3]]
prin alias -> pos prin " " prin ent -> pos prin " "
struct Mob ['pos Number 'life Number]
'mobs array 4 Mob
loop 'k' 4 '[ change mobs k new Mob ['pos 100 + k 'life 200 + k] ]
prin [mobs at 2] -> pos + [mobs at 2] -> life prin " "
'bump :['e Ent 'by Number e -> pos: e -> pos + by e -> pos]
prin bump ent 5 prin " " prin ent -> pos prin " "
'accN 0
loop 'i' 100 '[ accN: ent -> pos + i ent -> life: ent -> life + 1 !< ]
prin accN prin " " prin ent -> life !n prin " "
struct Big [${bigFields} 'target Number]
'big new Big ['target 4321]
prin big -> target prin " "
big -> target: big -> target + 1
prin big -> target prin " DONE"
`);

async function runCli(args: string[]) {
    const p = new Deno.Command("deno", {
        args: ["run", "--allow-all", "cazz.ts", ...args],
        cwd: root, stdout: "piped", stderr: "piped",
    });
    const out = await p.output();
    return {
        success: out.success,
        stdout: new TextDecoder().decode(out.stdout),
        stderr: new TextDecoder().decode(out.stderr),
    };
}

let failures = 0;
function check(name: string, ok: boolean, detail = "") {
    console.log(`${ok ? "ok  " : "FAIL"} ${name}${ok ? "" : ` -- ${detail}`}`);
    if (!ok) failures++;
}

const sim = await runCli(["sim", sourcePath, "--quiet"]);
check("sim succeeds", sim.success, sim.stderr);
check("sim output",
    sim.stdout.trim() === "1235 1242 1228 99 ciao 55 55 1235 10 304 15 15 114 101 4321 4322 DONE",
    JSON.stringify(sim.stdout.trim()));

const zp = await runCli(["c64", "compile", sourcePath,
    "--quiet", "--zp-fallback-report"]);
check("zp compile succeeds", zp.success, zp.stderr);
check("zp zero classic fallback",
    (zp.stdout + zp.stderr).includes(
        "zp fallback report: 0 emitted fallback occurrence(s), 0 site(s)"),
    zp.stdout + zp.stderr);
const asm = Deno.readTextFileSync(`${dir}/structprobe.asm`);
check("asm zp slot field forms",
    asm.includes("through zp slot")
        && (asm.includes("plus struct field at offset")
            || asm.includes("plus LICM/CSE struct field"))
        && asm.includes("from a struct field straight into its slot")
        && asm.includes("at offset 260 through TOS"));

if (failures > 0) {
    console.log(`${failures} struct field zp case(s) failed`);
    Deno.exit(1);
}
console.log("struct field zp probe: all cases ok");
