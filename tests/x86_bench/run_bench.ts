// x86 stage-5 benchmark harness (docs/x86-plan.md):
// identical data and algorithm on both sides, no inline
// asm anywhere, checksum output compared as the
// equivalence proof. Cazzillo for linux (as + ld, static,
// no libc) against gcc -O2 (and -O3 as a declared
// reference). Timing: repeated native runs, median and
// min reported; process start is included on both sides.
//   . ~/workspace/cazzillo-test-env/setup.sh
//   deno run --allow-all tests/x86_bench/run_bench.ts [runs]
import { compileCazzillo } from "../../cazz.ts";

const root = new URL("../..", import.meta.url).pathname;
const benchDir = root + "tests/x86_bench/";
const runs = Number(Deno.args[0] ?? "9");
const names = ["sieve", "crc16", "sort", "matmul", "calls"];

const libFiles: Record<string, string> = {};
for (const entry of Deno.readDirSync(root + "lib")) {
    if (entry.isFile && entry.name.endsWith(".cazz")) {
        libFiles[`/lib/${entry.name}`] =
            Deno.readTextFileSync(root + "lib/" + entry.name);
    }
}

const decoder = new TextDecoder();
const dir = Deno.makeTempDirSync();

async function run(cmd: string, args: string[]) {
    const start = performance.now();
    const out = await new Deno.Command(cmd, {
        args, stdout: "piped", stderr: "piped",
    }).output();
    const ms = performance.now() - start;
    return {
        ms,
        code: out.code,
        stdout: decoder.decode(out.stdout).trim(),
        stderr: decoder.decode(out.stderr),
    };
}

function median(values: number[]): number {
    const sorted = [...values].sort((a, b) => a - b);
    return sorted[Math.floor(sorted.length / 2)];
}

async function timeBinary(path: string) {
    const times: number[] = [];
    let stdout = "";
    for (let i = 0; i < runs; i++) {
        const result = await run(path, []);
        if (result.code !== 0) {
            throw new Error(`${path} exit ${result.code}: ${result.stderr}`);
        }
        stdout = result.stdout;
        times.push(result.ms);
    }
    return {
        stdout,
        median: median(times),
        min: Math.min(...times),
        max: Math.max(...times),
        size: Deno.statSync(path).size,
    };
}

console.log(`runs per binary: ${runs}`);
for (const name of names) {
    const source = Deno.readTextFileSync(benchDir + name + ".cazz");
    const { asm } = await compileCazzillo({
        files: { ...libFiles, "/main.cazz": source },
        entry: "/main.cazz",
        target: "linux",
        logLevel: "quiet",
    });
    const asmPath = `${dir}/${name}.asm`;
    const objPath = `${dir}/${name}.o`;
    const cazzPath = `${dir}/${name}-cazz`;
    Deno.writeTextFileSync(asmPath, asm);
    let step = await run("as", ["-o", objPath, asmPath]);
    if (step.code !== 0) throw new Error(`as ${name}: ${step.stderr}`);
    step = await run("ld", ["-o", cazzPath, objPath]);
    if (step.code !== 0) throw new Error(`ld ${name}: ${step.stderr}`);

    const results: Record<string, Awaited<ReturnType<typeof timeBinary>>> = {};
    results["cazzillo"] = await timeBinary(cazzPath);
    for (const opt of ["-O2", "-O3"]) {
        const cPath = `${dir}/${name}-gcc${opt}`;
        step = await run("gcc", [opt, "-o", cPath, benchDir + name + ".c"]);
        if (step.code !== 0) throw new Error(`gcc ${name}: ${step.stderr}`);
        results["gcc" + opt] = await timeBinary(cPath);
    }

    const checksums = new Set(Object.values(results).map((r) => r.stdout));
    const ratio = results["cazzillo"].median / results["gcc-O2"].median;
    console.log(
        `${name}: checksum ${results["cazzillo"].stdout} ` +
        `${checksums.size === 1 ? "MATCH" : "MISMATCH " + [...checksums].join("/")}`,
    );
    for (const [label, r] of Object.entries(results)) {
        console.log(
            `  ${label.padEnd(9)} median ${r.median.toFixed(1)} ms ` +
            `min ${r.min.toFixed(1)} max ${r.max.toFixed(1)} size ${r.size}`,
        );
    }
    console.log(`  ratio cazzillo/gcc-O2 ${ratio.toFixed(2)}x`);
}
