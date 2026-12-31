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

export interface GateCheckpoint {
    version: 1;
    key: string;
    head: string;
    options: GateOptionsKey;
    sections: CheckpointSection[];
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
        if (parsed?.version !== 1 || typeof parsed.key !== "string" ||
            !Array.isArray(parsed.sections)) return null;
        return parsed as GateCheckpoint;
    } catch {
        return null;
    }
}

export async function saveCheckpoint(repoRoot: string, cp: GateCheckpoint): Promise<void> {
    // Write-then-rename: an OOM kill mid-write must not
    // leave a torn checkpoint behind.
    const tmp = `${repoRoot}/${CHECKPOINT_FILE}.tmp`;
    await Deno.writeTextFile(tmp, JSON.stringify(cp, null, 2) + "\n");
    await Deno.rename(tmp, `${repoRoot}/${CHECKPOINT_FILE}`);
}

export async function clearCheckpoint(repoRoot: string): Promise<void> {
    try {
        await Deno.remove(`${repoRoot}/${CHECKPOINT_FILE}`);
    } catch { /* absent is fine */ }
}
