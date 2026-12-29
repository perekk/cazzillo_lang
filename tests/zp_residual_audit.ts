// Residual classic-fallback audit over examples/core +
// examples/c64 (C64 zp): aggregate --zp-fallback-report
// categories and sites. Read-only; prints counts then
// non-lib sites. Usage:
//   deno run --allow-all tests/zp_residual_audit.ts [jobs]
import { CompilePool, readLibFiles } from "./compile_pool.ts";
const root = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const jobs = Number(Deno.args[0] ?? 3);
const pool = new CompilePool(jobs, await readLibFiles(root));
const cats = new Map<string, number>();
const sites: string[] = [];
let ok = 0, err = 0;
const tasks: Promise<void>[] = [];
for (const dir of ["core", "c64"]) {
    const names: string[] = [];
    for await (const e of Deno.readDir(`${root}/examples/${dir}`)) {
        if (e.name.endsWith(".cazz")) names.push(e.name);
    }
    names.sort();
    for (const name of names) {
        const source = await Deno.readTextFile(`${root}/examples/${dir}/${name}`);
        tasks.push(pool.compile({
            entry: "main.cazz", source, target: "c64",
            zpFallbackReport: true, timeoutSeconds: 120,
        }).then((r) => {
            if (!r.ok) { err++; sites.push(`${dir}/${name} ERROR`); return; }
            ok++;
            for (const line of (r.zpFallbackReport ?? "").split("\n")) {
                const m = line.match(/^  ([a-z0-9-]+): (\d+)$/);
                if (m) cats.set(m[1], (cats.get(m[1]) ?? 0) + Number(m[2]));
                else if (line.includes(".cazz:")) sites.push(`${dir}/${name} ${line}`);
            }
        }));
    }
}
await Promise.all(tasks);
pool.close();
console.log(`ok=${ok} err=${err}`);
let total = 0;
for (const [k, v] of [...cats.entries()].sort((a, b) => b[1] - a[1])) {
    console.log(`${k}: ${v}`); total += v;
}
console.log(`total: ${total}`);
for (const s of sites.sort()) console.log(s);
