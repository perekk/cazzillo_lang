// Gate resume checkpoint (tests/gate.ts --resume).
//
// A full gate run that dies halfway (OOM, contention,
// timeout) used to restart from section one. With
// --resume, every section that finishes GREEN is recorded
// in a local, uncommitted checkpoint file; a relaunch
// with the same tree and the same semantic options skips
// the recorded sections and says so in the summary
// (skipped-resume, never presented as re-run).
//
// Safety key: git HEAD + a hash of the working tree
// (staged+unstaged diff against HEAD, plus the contents
// of untracked non-ignored files) + the semantic gate
// options (level, --only, --no-probes, --update,
// --allow-result-change). --jobs is deliberately NOT in
// the key: it changes memory pressure, not semantics,
// and retrying with fewer jobs after an OOM is the main
// use case. Any tree or option change invalidates the
// whole checkpoint. A section interrupted mid-run is
// simply absent from the file, so it re-runs. The
// unified register section is recorded only after it
// returns green, i.e. after registration completed; a
// check-mode green never satisfies an --update run
// because --update is part of the key.
//
// The checkpoint file itself and PROGRESS.md (worker
// progress log) are excluded from the tree hash: writing
// either must not invalidate the run they describe.
//
// Per-entry checkpoint (2026-12-31): inside the heavy
// sections, every single entry that finishes GREEN is
// recorded immediately, not just the whole section, so
// dying near the end of the unified pass (667 entries)
// does not re-pay the entries already verified. Unified
// entries carry their full Entry payload (asm/report
// hashes, diagnostics, sim output: exactly what register
// mode writes to the golden file) plus the execution
// cases verified from that compilation, so a resumed
// register run can write the golden file from resumed +
// fresh entries without recompiling the resumed ones,
// and registration still happens once, atomically, only
// when every entry is present. Probe entries are one
// per probe file. An entry is recorded only when green
// (execution passed and, in check mode, no golden
// difference; in update mode, no registration blocker):
// red or interrupted entries are absent and re-run.
//
// Writes are write-then-rename per entry, no fsync: the
// failure mode is the gate process dying (OOM kill,
// timeout), not the machine, and rename is atomic
// against process death. Measured cost of rewriting the
// whole file per entry is in the Fabio report; the file
// stays a few hundred KB at corpus scale.

export interface GateOptionsKey {
    level: string;
    only: string | null;
    skipProbes: boolean;
    update: boolean;
    allowResultChange: boolean;
}

export interface CheckpointSection {
    name: string;
    seconds: number;
    finishedAt: string;
}

export interface CheckpointEntry {
    section: string;
    id: string;
    seconds: number;
    finishedAt: string;
    // Section-specific result needed to resume without
    // re-running: unified entries store their Entry plus
    // verified execution cases; probes store nothing.
    payload?: unknown;
}

export interface GateCheckpoint {
    version: 2;
    key: string;
    head: string;
    options: GateOptionsKey;
    sections: CheckpointSection[];
    entries: CheckpointEntry[];
}

export const CHECKPOINT_FILE = ".gate-checkpoint.json";
const HASH_EXCLUDE = new Set([CHECKPOINT_FILE, "PROGRESS.md"]);

async function sha256Hex(data: Uint8Array | string): Promise<string> {
    const bytes = typeof data === "string" ? new TextEncoder().encode(data) : data;
    const digest = await crypto.subtle.digest("SHA-256", bytes as BufferSource);
    return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function git(repoRoot: string, args: string[]): Promise<Uint8Array> {
    const out = await new Deno.Command("git", {
        args, cwd: repoRoot, stdout: "piped", stderr: "piped",
    }).output();
    if (!out.success) {
        throw new Error(`git ${args.join(" ")} failed: ${new TextDecoder().decode(out.stderr)}`);
    }
    return out.stdout;
}

/** HEAD + working-tree hash. Exported for the probe. */
export async function treeKey(repoRoot: string): Promise<{ head: string; tree: string }> {
    const head = new TextDecoder().decode(await git(repoRoot, ["rev-parse", "HEAD"])).trim();
    const diff = await git(repoRoot, ["diff", "HEAD", "--binary"]);
    const untracked = new TextDecoder()
        .decode(await git(repoRoot, ["ls-files", "--others", "--exclude-standard", "-z"]))
        .split("\0").filter((p) => p !== "" && !HASH_EXCLUDE.has(p)).sort();
    const parts: string[] = [head, await sha256Hex(diff)];
    for (const path of untracked) {
        let contentHash: string;
        try {
            contentHash = await sha256Hex(await Deno.readFile(`${repoRoot}/${path}`));
        } catch {
            contentHash = "unreadable";
        }
        parts.push(`${path}:${contentHash}`);
    }
    return { head, tree: await sha256Hex(parts.join("\n")) };
}

export async function checkpointKey(
    repoRoot: string,
    options: GateOptionsKey,
): Promise<{ key: string; head: string }> {
    const { head, tree } = await treeKey(repoRoot);
    const key = await sha256Hex(JSON.stringify({ tree, options }));
    return { key, head };
}

export async function loadCheckpoint(repoRoot: string): Promise<GateCheckpoint | null> {
    try {
        const parsed = JSON.parse(await Deno.readTextFile(`${repoRoot}/${CHECKPOINT_FILE}`));
        if ((parsed?.version !== 1 && parsed?.version !== 2) ||
            typeof parsed.key !== "string" ||
            !Array.isArray(parsed.sections)) return null;
        // v1 checkpoints (section-level only) migrate in
        // memory; the next save writes v2.
        if (!Array.isArray(parsed.entries)) parsed.entries = [];
        parsed.version = 2;
        return parsed as GateCheckpoint;
    } catch {
        return null;
    }
}

export async function saveCheckpoint(repoRoot: string, cp: GateCheckpoint): Promise<void> {
    // Write-then-rename: an OOM kill mid-write must not
    // leave a torn checkpoint behind.
    const tmp = `${repoRoot}/${CHECKPOINT_FILE}.tmp`;
    // Compact: this file is rewritten per entry and can
    // hold the whole corpus payload; nobody diffs it.
    await Deno.writeTextFile(tmp, JSON.stringify(cp) + "\n");
    await Deno.rename(tmp, `${repoRoot}/${CHECKPOINT_FILE}`);
}

export async function clearCheckpoint(repoRoot: string): Promise<void> {
    try {
        await Deno.remove(`${repoRoot}/${CHECKPOINT_FILE}`);
    } catch { /* absent is fine */ }
}

// Serialized checkpoint writer shared by the gate (in
// process) and, through the file, the probes subprocess.
// Every record merges what is on disk first: the probes
// subprocess records its own entries while the gate holds
// an in-memory copy, and neither may clobber the other.
// Saves are chained so parallel compile/exec completions
// never interleave a write-rename pair.
export class CheckpointStore {
    private chain: Promise<void> = Promise.resolve();
    saveSeconds = 0;
    saves = 0;

    constructor(
        private repoRoot: string,
        readonly checkpoint: GateCheckpoint,
        readonly resumeSkip: boolean,
    ) {}

    entry(section: string, id: string): CheckpointEntry | undefined {
        if (!this.resumeSkip) return undefined;
        return this.checkpoint.entries.find((e) => e.section === section && e.id === id);
    }

    entriesFor(section: string): CheckpointEntry[] {
        return this.resumeSkip
            ? this.checkpoint.entries.filter((e) => e.section === section)
            : [];
    }

    sectionRecorded(name: string): CheckpointSection | undefined {
        return this.resumeSkip
            ? this.checkpoint.sections.find((s) => s.name === name)
            : undefined;
    }

    private enqueue(fn: () => Promise<void>): Promise<void> {
        this.chain = this.chain.then(fn, fn);
        return this.chain;
    }

    private async persist(): Promise<void> {
        const started = performance.now();
        await saveCheckpoint(this.repoRoot, this.checkpoint);
        this.saveSeconds += (performance.now() - started) / 1000;
        this.saves++;
    }

    // Merge records a subprocess (probes) wrote to the
    // file while this process held its in-memory copy.
    // The gate calls this after a subprocess section, so
    // its next save cannot clobber the subprocess entries.
    reloadFromDisk(): Promise<void> {
        return this.enqueue(async () => {
            const disk = await loadCheckpoint(this.repoRoot);
            if (!disk || disk.key !== this.checkpoint.key) return;
            for (const s of disk.sections) {
                if (!this.checkpoint.sections.some((x) => x.name === s.name)) {
                    this.checkpoint.sections.push(s);
                }
            }
            for (const e of disk.entries) {
                if (!this.checkpoint.entries.some(
                    (x) => x.section === e.section && x.id === e.id)) {
                    this.checkpoint.entries.push(e);
                }
            }
        });
    }

    recordSection(name: string, seconds: number): Promise<void> {
        return this.enqueue(async () => {
            if (!this.checkpoint.sections.some((s) => s.name === name)) {
                this.checkpoint.sections.push(
                    { name, seconds, finishedAt: new Date().toISOString() });
            }
            await this.persist();
        });
    }

    recordEntry(
        section: string, id: string, seconds: number, payload?: unknown,
    ): Promise<void> {
        return this.enqueue(async () => {
            if (!this.checkpoint.entries.some(
                (e) => e.section === section && e.id === id)) {
                this.checkpoint.entries.push({
                    section, id, seconds,
                    finishedAt: new Date().toISOString(), payload,
                });
            }
            await this.persist();
        });
    }

    /** Wait for every queued record to hit disk. */
    flush(): Promise<void> {
        return this.chain;
    }
}
