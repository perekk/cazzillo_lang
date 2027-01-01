// .caxx library cache: the serialized form of a parsed
// library prefix (grouped definitions, expansion-scope
// template, DCE/clone plans, alias registry, counters --
// see the snapshot assembly in parser.ts) and the store
// that hands it back between compilations.
//
// This module is the leaf half: a graph serializer that
// preserves object identity (tokens, contexts, specs and
// signatures reference each other in cycles, and identity
// is semantics -- the expansion-scope trie keys on
// definition token identity), a synchronous SHA-256 for
// source invalidation, and an in-process + on-disk store.
// It imports nothing from the compiler; parser.ts builds
// and restores the snapshot graph.
//
// Format: one JSON header line (magic, format version,
// compiler version + compiler source hash, target, Number
// width, dependency paths with their source hashes), then
// one JSON graph line. The graph encoding interns strings
// and object key sets; every object/array/Map/Set/
// Int32Array is a numbered node and references are
// ["@", id], strings ["#", internIndex]. Fields the
// parser declares derived are pruned by the caller's
// prune callback (spec.reference, token parent/sibling
// links, block txt that repeats the whole subtree).
//
// A cache file is never trusted: the header must match
// the current compiler, target and dependency hashes
// exactly, and any read/parse/shape failure is a miss,
// never a compile error. Writes are atomic (temp file +
// rename) so parallel probe/pool workers sharing one
// cache directory only ever read a complete file.

// Format 4: snapshot graphs carry expansion-scope
// checkpoint records (templated trie nodes with their
// build counter state), so a restore reproduces the
// template-sharing -- and therefore the hygiene/gensym
// numbering -- of an uncached compilation.
export const CAXX_FORMAT = 4;

export type CaxxHeader = {
    magic: "caxx";
    format: number;
    compilerVersion: string;
    compilerHash: string;
    target: string;
    amigaDos: boolean;
    numberWidth: number;
    runtime: boolean;
    // "prefix": parsed library prefix. "program": whole
    // parsed program (entry body included), keyed by the
    // entry file and validated against the transitive
    // include closure in deps. "file": one link of the
    // leading-include chain -- the grouped state up to
    // and including entry, with leadingIncludes naming
    // the whole chain up to that file, so the snapshot
    // is reusable independently as the prefix of any
    // program whose chain ends at that file.
    kind: "prefix" | "program" | "file";
    entry: string;
    options: string;
    leadingIncludes: string[];
    deps: Array<[string, string]>; // [absolute path, source sha256]
};

export const caxxStats = {
    hits: 0,       // snapshot loaded (in-process or disk)
    diskHits: 0,
    builds: 0,     // snapshot built and stored
    fallbacks: 0,  // cache attempt abandoned, whole parse
    bypasses: 0,   // cache not applicable / disabled
    loadMs: 0,
    buildMs: 0,
    programHits: 0,
    programBuilds: 0,
    fileHits: 0,   // chain links loaded
    fileBuilds: 0, // chain links built and stored
};

function caxxDebug(message: string) {
    try {
        if (typeof Deno !== "undefined"
            && Deno.env.get("CAZZ_CAXX_DEBUG") === "1") {
            console.error(`[caxx] ${message}`);
        }
    } catch { /* env permission: stay silent */ }
}
export { caxxDebug };

export function caxxEnvDisabled(): boolean {
    try {
        return typeof Deno !== "undefined"
            && Deno.env.get("CAZZ_CAXX") === "0";
    } catch {
        return false;
    }
}

function caxxEnvDisk(): boolean | undefined {
    try {
        if (typeof Deno === "undefined") return undefined;
        const value = Deno.env.get("CAZZ_CAXX_DISK");
        if (value === "1") return true;
        if (value === "0") return false;
    } catch { /* fall through */ }
    return undefined;
}

// ---------------------------------------------------------------------------
// SHA-256, synchronous and dependency-free. The parse
// pipeline is synchronous and the studio bundle has no
// node:crypto, so invalidation hashes are computed here.
// Verified against the standard test vectors in
// tests/caxx_probe.ts.
// ---------------------------------------------------------------------------

const SHA256_K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export function sha256Hex(text: string): string {
    const bytes = new TextEncoder().encode(text);
    const bitLength = bytes.length * 8;
    const paddedLength = ((bytes.length + 9 + 63) >> 6) << 6;
    const padded = new Uint8Array(paddedLength);
    padded.set(bytes);
    padded[bytes.length] = 0x80;
    const view = new DataView(padded.buffer);
    view.setUint32(paddedLength - 4, bitLength >>> 0);
    view.setUint32(paddedLength - 8, Math.floor(bitLength / 0x100000000));

    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const w = new Uint32Array(64);
    const rotr = (x: number, n: number) => (x >>> n) | (x << (32 - n));
    for (let block = 0; block < paddedLength; block += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(block + i * 4);
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) | 0;
            const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const temp2 = (s0 + maj) | 0;
            h = g; g = f; f = e; e = (d + temp1) | 0;
            d = c; c = b; b = a; a = (temp1 + temp2) | 0;
        }
        h0 = (h0 + a) | 0; h1 = (h1 + b) | 0; h2 = (h2 + c) | 0; h3 = (h3 + d) | 0;
        h4 = (h4 + e) | 0; h5 = (h5 + f) | 0; h6 = (h6 + g) | 0; h7 = (h7 + h) | 0;
    }
    return [h0, h1, h2, h3, h4, h5, h6, h7]
        .map(h => (h >>> 0).toString(16).padStart(8, "0")).join("");
}

// Hash of the compiler sources that decide what a
// snapshot contains. CAZZILLO_VERSION alone is not
// enough: it is bumped by hand, and a parser change
// without a bump must still invalidate every .caxx on
// disk. Read once per process; undefined when the
// sources are not readable (studio bundle), in which
// case only the in-process cache is used and the
// version + format carry the invalidation.
//
// A host that bundles the compiler (the Studio) cannot
// read the sources back, so its build stamps the bundle
// with a hash of the compiler sources it was built
// from and passes it per compilation
// (compileCazzillo caxxCompilerHash): seeded snapshots
// prebuilt by that same build then validate against
// exactly the compiler that produced them, and a stale
// snapshot file served next to a newer bundle is a
// miss, never a hit. The override is set on every
// compileCazzillo call, so it cannot leak from one
// host compilation into the next.
let compilerHashCache: string | undefined | null = null;
let compilerHashOverride: string | undefined;
export function caxxSetCompilerHashOverride(hash: string | undefined) {
    compilerHashOverride = hash;
}
export function caxxCompilerHash(): string | undefined {
    if (compilerHashOverride !== undefined) return compilerHashOverride;
    if (compilerHashCache !== null) return compilerHashCache ?? undefined;
    try {
        if (typeof Deno === "undefined") {
            compilerHashCache = undefined;
            return undefined;
        }
        const here = new URL(".", import.meta.url).pathname;
        const parts: string[] = [];
        for (const name of ["ast.ts", "parser.ts", "vocabulary.ts", "sim.ts", "caxx.ts"]) {
            parts.push(name, Deno.readTextFileSync(here + name));
        }
        parts.push("cazz.ts", Deno.readTextFileSync(here + "../cazz.ts"));
        compilerHashCache = sha256Hex(parts.join("\0"));
    } catch {
        compilerHashCache = undefined;
    }
    return compilerHashCache ?? undefined;
}

// ---------------------------------------------------------------------------
// Graph serializer. The prune callback decides, per
// (object, key, value), whether a field is dropped
// (return undefined to drop, anything else replaces the
// value). Identity is preserved for every object, array,
// Map, Set and Int32Array; functions, symbols, bigints
// and class instances are a hard error, so a snapshot
// that cannot round-trip fails the cache build and the
// compilation falls back to a whole parse instead of
// silently losing state.
// ---------------------------------------------------------------------------

export type CaxxPrune = (
    object: Record<string, unknown>,
    key: string,
    value: unknown,
) => unknown;

const CAXX_MAX_NODES = 5000000;
export const CAXX_PREFIX_MAX_NODES = 400000;

export function caxxSerialize(
    root: unknown,
    prune: CaxxPrune,
    maxNodes: number = CAXX_MAX_NODES,
): string {
    const ids = new Map<object, number>();
    const nodes: unknown[] = [];
    const strings: string[] = [];
    const stringIds = new Map<string, number>();
    const keySets: number[][] = [];
    const keySetIds = new Map<string, number>();
    const intern = (text: string): number => {
        let id = stringIds.get(text);
        if (id === undefined) {
            id = strings.length;
            stringIds.set(text, id);
            strings.push(text);
        }
        return id;
    };
    const encode = (value: unknown): unknown => {
        if (value === null || typeof value === "number"
            || typeof value === "boolean") return value;
        if (typeof value === "string") return ["#", intern(value)];
        if (typeof value !== "object") {
            throw new Error(`caxx: cannot serialize ${typeof value}`);
        }
        let id = ids.get(value);
        if (id === undefined) {
            if (nodes.length >= maxNodes) {
                throw new Error(`caxx: snapshot graph too large (${nodes.length} nodes)`);
            }
            id = nodes.length;
            ids.set(value, id);
            nodes.push(null);
            fill(value, id);
        }
        return ["@", id];
    };
    const fill = (value: object, id: number) => {
        if (Array.isArray(value)) {
            nodes[id] = ["a", ...value.map(encode)];
            return;
        }
        if (value instanceof Map) {
            nodes[id] = ["m",
                ...[...value].map(([k, v]) => [encode(k), encode(v)])];
            return;
        }
        if (value instanceof Set) {
            nodes[id] = ["s", ...[...value].map(encode)];
            return;
        }
        if (value instanceof Int32Array) {
            nodes[id] = ["i", ...value];
            return;
        }
        const proto = Object.getPrototypeOf(value);
        if (proto !== Object.prototype && proto !== null) {
            throw new Error(
                `caxx: cannot serialize ${(value as object).constructor?.name}`);
        }
        const record = value as Record<string, unknown>;
        const keys: string[] = [];
        const values: unknown[] = [];
        for (const key of Object.keys(record)) {
            const original = record[key];
            if (original === undefined) continue;
            const pruned = prune(record, key, original);
            if (pruned === undefined) continue;
            keys.push(key);
            values.push(encode(pruned));
        }
        const keySetKey = keys.join("\0");
        let keySet = keySetIds.get(keySetKey);
        if (keySet === undefined) {
            keySet = keySets.length;
            keySetIds.set(keySetKey, keySet);
            keySets.push(keys.map(intern));
        }
        nodes[id] = [keySet, ...values];
    };
    const rootEncoded = encode(root);
    return JSON.stringify({ strings, keySets, nodes, root: rootEncoded });
}

export function caxxDeserialize(text: string): unknown {
    const parsed = JSON.parse(text) as {
        strings: string[];
        keySets: number[][];
        nodes: unknown[][];
        root: unknown;
    };
    const { strings, keySets, nodes } = parsed;
    if (!Array.isArray(strings) || !Array.isArray(keySets)
        || !Array.isArray(nodes) || nodes.length > CAXX_MAX_NODES) {
        throw new Error("caxx: malformed graph");
    }
    const shells: unknown[] = nodes.map(node => {
        if (!Array.isArray(node)) throw new Error("caxx: malformed node");
        switch (node[0]) {
            case "a": return [];
            case "m": return new Map();
            case "s": return new Set();
            case "i": return new Int32Array(node.slice(1) as number[]);
            default: return {};
        }
    });
    const decode = (value: unknown): unknown => {
        if (value === null || typeof value !== "object") return value;
        const tagged = value as unknown[];
        if (tagged[0] === "#") return strings[tagged[1] as number];
        if (tagged[0] === "@") return shells[tagged[1] as number];
        throw new Error("caxx: malformed value");
    };
    nodes.forEach((node, id) => {
        const shell = shells[id];
        if (node[0] === "a") {
            const array = shell as unknown[];
            for (let i = 1; i < node.length; i++) array.push(decode(node[i]));
        } else if (node[0] === "m") {
            const map = shell as Map<unknown, unknown>;
            for (let i = 1; i < node.length; i++) {
                const pair = node[i] as unknown[];
                map.set(decode(pair[0]), decode(pair[1]));
            }
        } else if (node[0] === "s") {
            const set = shell as Set<unknown>;
            for (let i = 1; i < node.length; i++) set.add(decode(node[i]));
        } else if (node[0] === "i") {
            // Int32Array shell already holds the values.
        } else {
            const keys = keySets[node[0] as number];
            if (keys === undefined) throw new Error("caxx: malformed key set");
            const record = shell as Record<string, unknown>;
            for (let i = 0; i < keys.length; i++) {
                record[strings[keys[i]]] = decode(node[i + 1]);
            }
        }
    });
    return decode(parsed.root);
}

// ---------------------------------------------------------------------------
// Store: in-process (serialized text, deserialized fresh
// on every hit so a case can never mutate the cached
// copy) plus an on-disk .caxx directory. The in-process
// store is byte-capped; the disk store is the one that
// makes the fixed library cost disappear across probe
// processes and gate runs.
// ---------------------------------------------------------------------------

const inProcess = new Map<string, string>();
let inProcessBytes = 0;
const IN_PROCESS_CAP = 64 * 1024 * 1024;

export function caxxStoreKey(header: Omit<CaxxHeader, "deps">): string {
    return [
        header.compilerVersion, header.compilerHash, header.target,
        header.amigaDos ? "amiga-dos" : "", header.numberWidth,
        header.runtime ? "runtime" : "",
        header.kind, header.entry, header.options,
        ...header.leadingIncludes,
    ].join("\0");
}

export function caxxInProcessGet(key: string): string | undefined {
    const text = inProcess.get(key);
    if (text !== undefined) {
        // Refresh LRU position.
        inProcess.delete(key);
        inProcess.set(key, text);
    }
    return text;
}

export function caxxInProcessSet(key: string, text: string) {
    const previous = inProcess.get(key);
    if (previous !== undefined) inProcessBytes -= previous.length;
    inProcess.delete(key);
    inProcess.set(key, text);
    inProcessBytes += text.length;
    while (inProcessBytes > IN_PROCESS_CAP && inProcess.size > 1) {
        const oldest = inProcess.keys().next().value as string;
        inProcessBytes -= inProcess.get(oldest)!.length;
        inProcess.delete(oldest);
    }
}

// Seed the in-process store with snapshot texts built
// elsewhere (the Studio build precompiles the library
// snapshots and ships them next to the page, so a fresh
// worker's first compilation is a hit instead of a
// library parse + serialize). Seeding trusts nothing:
// the store key is recomputed from the snapshot's own
// header, a malformed text is skipped, and the usual
// header validation (compiler version + hash, target,
// options, dependency source hashes) still decides hit
// or miss at load time. Returns how many were stored.
export function caxxSeedSnapshots(texts: string[]): number {
    let seeded = 0;
    for (const text of texts) {
        if (typeof text !== "string") continue;
        const parsed = caxxParseHeader(text);
        if (parsed === undefined) continue;
        caxxInProcessSet(caxxStoreKey(parsed.header), text);
        seeded++;
    }
    return seeded;
}

// Every snapshot text currently in the in-process
// store, for a host that wants to persist or ship them
// (the Studio build harvesting what its catalog
// compilations built). Order is LRU order, oldest
// first; callers dedupe by header if they merge
// exports from several processes.
export function caxxExportSnapshots(): string[] {
    return [...inProcess.values()];
}

export function caxxDiskEnabled(option: boolean | undefined): boolean {
    const env = caxxEnvDisk();
    if (env !== undefined) return env && typeof Deno !== "undefined";
    if (option !== undefined) return option && typeof Deno !== "undefined";
    return typeof Deno !== "undefined";
}

function caxxCacheDir(): string | undefined {
    try {
        const fromEnv = Deno.env.get("CAZZ_CAXX_DIR");
        if (fromEnv) return fromEnv;
        return Deno.cwd() + "/.caxx";
    } catch {
        return undefined;
    }
}

export function caxxDiskPath(
    header: Omit<CaxxHeader, "deps">,
): string | undefined {
    const dir = caxxCacheDir();
    if (dir === undefined) return undefined;
    const base = (header.kind === "program" || header.kind === "file"
        ? header.entry.split("/").at(-1)!.replace(/\.cazz$/, "")
        : header.leadingIncludes.length > 0
        ? header.leadingIncludes[0].split("/").at(-1)!
            .replace(/\.cazz$/, "")
        : "runtime") + (header.kind === "program" ? "-program" : "");
    const tag = sha256Hex(caxxStoreKey(header)).slice(0, 16);
    const target = header.target.replace(/[^A-Za-z0-9_.-]/g, "-");
    return `${dir}/${base}-${target}-${tag}.caxx`;
}

export function caxxDiskRead(path: string): string | undefined {
    try {
        const stat = Deno.statSync(path);
        if (!stat.isFile || stat.size > 64 * 1024 * 1024) return undefined;
        return Deno.readTextFileSync(path);
    } catch {
        return undefined;
    }
}

export function caxxDiskWrite(path: string, text: string) {
    try {
        const dir = path.slice(0, path.lastIndexOf("/"));
        Deno.mkdirSync(dir, { recursive: true });
        const temp = `${path}.tmp-${Deno.pid}-${
            Math.random().toString(36).slice(2, 10)}`;
        Deno.writeTextFileSync(temp, text);
        Deno.renameSync(temp, path);
    } catch (e) {
        caxxDebug(`disk write failed for ${path}: ${(e as Error).message}`);
    }
}

export function caxxParseHeader(text: string): {
    header: CaxxHeader;
    graph: string;
} | undefined {
    const newline = text.indexOf("\n");
    if (newline < 0) return undefined;
    try {
        const header = JSON.parse(text.slice(0, newline)) as CaxxHeader;
        if (header.magic !== "caxx" || header.format !== CAXX_FORMAT
            || !Array.isArray(header.deps)
            || (header.kind !== "prefix" && header.kind !== "program"
                && header.kind !== "file")
            || !Array.isArray(header.leadingIncludes)) {
            return undefined;
        }
        return { header, graph: text.slice(newline + 1) };
    } catch {
        return undefined;
    }
}
