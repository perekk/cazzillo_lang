// Parameter-of-parameter chain under variable guards:
// a stamped field read joins setup's parameter, setup
// stores it into the global lim, and only then is the
// bound of run's while v < lim proven, stamping the
// read passed to leaf. That second stamp needs a third
// fixpoint round before leaf's parameter join sees it
// and leaf's wider test prunes. With an unproven outer
// bound nothing stamps and all three compares stay.
// Simulator and C64 zp agree, zero fallback.
// Run: deno run --allow-all tests/guard_param_chain_zp_probe.ts
const root = new URL("..", import.meta.url).pathname;
const dir = Deno.makeTempDirSync({ prefix: "cazzillo-guardchain-" });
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
async function program(name: string, boundArg: string) {
    const sourcePath = `${dir}/${name}.cazz`;
    Deno.writeTextFileSync(sourcePath, `include "lib/c64.cazz"
struct Ent ['big Long]
'lim 0 !l
'leaf :['v Long 'acc 0
  if v < 100000 !l [ acc: acc + 1 ]
  acc]
'run :['v Long 'acc 0
  while v < lim [
    acc: acc + leaf v
    v: v + 10000 !l ]
  acc]
'setup :['p Long lim: p 0]
'check :['e Ent 'bound Long 'acc 0
  e -> big: acc * 1000 !l
  while e -> big < bound [
    acc: acc + setup e -> big
    e -> big: e -> big + 10000 !l ]
  acc]
'ent new Ent ['big 0 !l]
'flag [peek 49152] = 0 !<
prin check ent ${boundArg} prin " " prin run either flag [0 !l] [4000000000 !l] prin " DONE"
`);
    const sim = await runCli(["sim", sourcePath, "--quiet"]);
    check(`${name} sim succeeds`, sim.success, sim.stderr);
    check(`${name} sim result`, sim.stdout.includes("0 4 DONE"), sim.stdout);
    const zp = await runCli(["c64", "compile", sourcePath, "--quiet", "--zp-fallback-report"]);
    check(`${name} zp compile succeeds`, zp.success, zp.stderr);
    check(`${name} zp zero classic fallback`,
        (zp.stdout + zp.stderr).includes("zp fallback report: 0 emitted"), zp.stdout + zp.stderr);
    return Deno.readTextFileSync(sourcePath.replace(/\.cazz$/, ".asm"));
}
const wide = (asm: string) =>
    (asm.match(/32-bit subtraction compare/g) ?? []).length;
const proven = await program("proven", "50000 !l");
check("guard chain stamp reaches leaf parameter",
    wide(proven) === 2, `wide compares: ${wide(proven)}`);
const unproven = await program("unproven",
    "either flag [50000 !l] [4000000000 !l]");
check("unproven outer bound stamps nothing in chain",
    wide(unproven) === 3, `wide compares: ${wide(unproven)}`);
console.log(failures === 0 ? "GUARD PARAM CHAIN ZP PROBE ALL OK" : `${failures} FAILURES`);
if (failures) Deno.exit(1);
