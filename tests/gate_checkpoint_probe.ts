// Probe for tests/gate_checkpoint.ts: key stability,
// invalidation on tree/option change, save/load/clear,
// and the exclusions (checkpoint file, PROGRESS.md).
// Runs in a throwaway git repo; no gate sections run.

import {
    checkpointKey, CheckpointStore, clearCheckpoint, type GateOptionsKey,
    loadCheckpoint, saveCheckpoint,
} from "./gate_checkpoint.ts";

let failures = 0;
function check(name: string, cond: boolean) {
    console.log(`${cond ? "ok" : "FAIL"} ${name}`);
    if (!cond) failures++;
}

const root = await Deno.makeTempDir({ prefix: "gate-checkpoint-probe-" });
async function git(args: string[]) {
    const out = await new Deno.Command("git", {
        args, cwd: root, stdout: "piped", stderr: "piped",
        env: {
            GIT_AUTHOR_NAME: "probe", GIT_AUTHOR_EMAIL: "probe@probe",
            GIT_COMMITTER_NAME: "probe", GIT_COMMITTER_EMAIL: "probe@probe",
        },
    }).output();
    if (!out.success) throw new Error(new TextDecoder().decode(out.stderr));
}
await git(["init", "-q"]);
await Deno.writeTextFile(`${root}/a.txt`, "one\n");
await git(["add", "a.txt"]);
await git(["commit", "-qm", "init"]);

const opts: GateOptionsKey = {
    level: "frequent", only: null, skipProbes: false,
    update: false, allowResultChange: false,
};
const k1 = await checkpointKey(root, opts);
const k2 = await checkpointKey(root, opts);
check("key stable on unchanged tree", k1.key === k2.key && k1.head === k2.head);

// Excluded files must not move the key.
await Deno.writeTextFile(`${root}/PROGRESS.md`, "50%\n");
await Deno.writeTextFile(`${root}/.gate-checkpoint.json`, "{}\n");
check("PROGRESS.md/checkpoint excluded",
    (await checkpointKey(root, opts)).key === k1.key);

// Untracked relevant file invalidates.
await Deno.writeTextFile(`${root}/b.txt`, "new\n");
const k3 = await checkpointKey(root, opts);
check("untracked file invalidates", k3.key !== k1.key);
await Deno.remove(`${root}/b.txt`);
check("key restored after removal", (await checkpointKey(root, opts)).key === k1.key);

// Modified tracked file invalidates.
await Deno.writeTextFile(`${root}/a.txt`, "two\n");
check("modified tracked file invalidates",
    (await checkpointKey(root, opts)).key !== k1.key);
await git(["checkout", "--", "a.txt"]);

// Semantic options are in the key; --update green must
// never satisfy a check run or vice versa.
check("update option invalidates",
    (await checkpointKey(root, { ...opts, update: true })).key !== k1.key);
check("only option invalidates",
    (await checkpointKey(root, { ...opts, only: "x" })).key !== k1.key);
check("level option invalidates",
    (await checkpointKey(root, { ...opts, level: "all" })).key !== k1.key);

// Save/load round-trip and clear.
await saveCheckpoint(root, {
    version: 2, key: k1.key, head: k1.head, options: opts,
    sections: [{ name: "probes", seconds: 12.5, finishedAt: "2026-12-31T00:00:00Z" }],
    entries: [{
        section: "unified golden+VICE", id: "example:x:c64-zp", seconds: 1.5,
        finishedAt: "2026-12-31T00:00:00Z",
        payload: { entry: { id: "example:x:c64-zp", status: "ok" }, executedCases: ["x"] },
    }],
});
const loaded = await loadCheckpoint(root);
check("save/load round-trip",
    loaded?.key === k1.key && loaded.sections[0]?.name === "probes");
check("entry payload round-trip",
    (loaded?.entries[0]?.payload as { executedCases: string[] })?.executedCases[0] === "x");
await clearCheckpoint(root);
check("clear removes checkpoint", await loadCheckpoint(root) === null);

// v1 section-only checkpoint migrates to v2 with no entries.
await Deno.writeTextFile(`${root}/.gate-checkpoint.json`, JSON.stringify({
    version: 1, key: k1.key, head: k1.head, options: opts,
    sections: [{ name: "x86", seconds: 3, finishedAt: "2026-12-31T00:00:00Z" }],
}));
const migrated = await loadCheckpoint(root);
check("v1 checkpoint migrates",
    migrated?.version === 2 && migrated.entries.length === 0 &&
    migrated.sections[0]?.name === "x86");
await clearCheckpoint(root);

// Store: parallel entry records serialize, resume lookup
// only under resumeSkip, subprocess records merge on reload.
{
    const cp = {
        version: 2 as const, key: k1.key, head: k1.head, options: opts,
        sections: [], entries: [],
    };
    const store = new CheckpointStore(root, cp, true);
    await Promise.all(Array.from({ length: 20 }, (_, i) =>
        store.recordEntry("unified golden+VICE", `example:e${i}:c64-zp`, 0.1,
            { entry: { id: `example:e${i}:c64-zp` }, executedCases: [] })));
    await store.flush();
    const onDisk = await loadCheckpoint(root);
    check("parallel entry records all persist", onDisk?.entries.length === 20);
    check("resume lookup finds entry",
        store.entry("unified golden+VICE", "example:e7:c64-zp") !== undefined);
    const noResume = new CheckpointStore(root, cp, false);
    check("no lookup without resume",
        noResume.entry("unified golden+VICE", "example:e7:c64-zp") === undefined);
    // A second store (the probes subprocess) records, the
    // first merges on reload instead of clobbering.
    const sub = new CheckpointStore(root,
        (await loadCheckpoint(root))!, true);
    await sub.recordEntry("probes", "some_probe.ts", 2);
    await store.reloadFromDisk();
    check("subprocess entry merges on reload",
        store.entry("probes", "some_probe.ts") !== undefined &&
        store.checkpoint.entries.length === 21);
    await store.recordSection("probes", 5);
    check("merged entries survive next save",
        (await loadCheckpoint(root))?.entries.length === 21);
    await clearCheckpoint(root);
}

// Torn/corrupt checkpoint reads as absent, never throws.
await Deno.writeTextFile(`${root}/.gate-checkpoint.json`, "{torn");
check("corrupt checkpoint = absent", await loadCheckpoint(root) === null);

await Deno.remove(root, { recursive: true });
console.log(failures === 0 ? "gate_checkpoint_probe: ALL OK" :
    `gate_checkpoint_probe: ${failures} FAILURES`);
Deno.exit(failures === 0 ? 0 : 1);
