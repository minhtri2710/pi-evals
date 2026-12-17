import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, appendFile, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { indexSessions, sessionStats, summary, toolStats } from "./analytics.ts";
import { withStore, withStoreAsync } from "./store.ts";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const usage = (input: number, output: number, cost: number) => ({ input, output, cacheRead: 0, cacheWrite: 0, totalTokens: input + output, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: cost } });
const header = (id: string, cwd: string, extra: object = {}) => ({ type: "session", version: 3, id, timestamp: at(0), cwd, ...extra });
const lines = (...entries: object[]) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";

/** A session: a user turn, an assistant turn with usage, a failed tool result, a teamwork worker usage entry, and a compaction with usage. */
const base = [
  { type: "message", id: "u1", parentId: null, timestamp: at(1), message: { role: "user", content: "secret prompt text", timestamp: 1 } },
  { type: "message", id: "a1", parentId: "u1", timestamp: at(2), message: { role: "assistant", content: [{ type: "text", text: "secret reply" }], provider: "p", model: "m", usage: usage(100, 10, 0.5), stopReason: "toolUse", timestamp: 2 } },
  { type: "message", id: "t1", parentId: "a1", timestamp: at(3), message: { role: "toolResult", toolCallId: "c", toolName: "bash", content: [{ type: "text", text: "secret output" }], isError: true, timestamp: 3 } },
  { type: "usage", id: "w1", parentId: "t1", timestamp: at(4), kind: "teamwork", provider: "p", model: "worker", usage: usage(50, 5, 0.25) },
  { type: "compaction", id: "c1", parentId: "w1", timestamp: at(5), summary: "s", firstKeptEntryId: "c1", tokensBefore: 1, usage: usage(20, 2, 0.1) },
];

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "evals-an-")), sessions = join(root, "sessions"), data = join(root, "evals");
  await mkdir(join(sessions, "--a--"), { recursive: true });
  await mkdir(join(sessions, "--b--"), { recursive: true });
  return { root, sessions, data, index: () => withStoreAsync(data, (db) => indexSessions(db, sessions)) };
}

test("usage covers assistant, appendUsage, tool and summary usage; a fork's copied entries count once", async () => {
  const f = await fixture();
  try {
    // A fork: the same entries with their identity, plus one new assistant turn.
    const extra = { type: "message", id: "a2", parentId: "c1", timestamp: at(6), message: { role: "assistant", content: [], provider: "p", model: "m", usage: usage(7, 3, 0.05), stopReason: "stop", timestamp: 6 } };
    // Written first, so indexed first, though created later: ownership follows creation, not index order.
    await writeFile(join(f.sessions, "--a--", "0.jsonl"), lines({ ...header("s2", "/work/b", { parentSession: "x" }), timestamp: at(10) }, ...base, extra));
    await writeFile(join(f.sessions, "--b--", "1.jsonl"), lines(header("s1", "/work/a"), ...base));
    assert.deepEqual(await f.index(), { files: 2, indexed: 2, removed: 0 });
    withStore(f.data, (db) => {
      const s = summary(db, {});
      assert.equal(s.sessions, 2);
      assert.equal(s.totals.input, 100 + 50 + 20 + 7);
      assert.equal(Number(s.totals.cost.toFixed(6)), 0.9);
      assert.deepEqual(s.bySource.map((row) => row.name).sort(), ["compaction", "main", "teamwork"]);
      assert.equal(s.bySource.find((row) => row.name === "main")!.cost.toFixed(2), "0.55");
      assert.deepEqual(s.tools, { calls: 1, errors: 1 });
      assert.deepEqual(toolStats(db, {}), [{ tool: "bash", calls: 1, errors: 1, layer: "direct", group: "", ok: 0, nonzero: 0, cancelled: 0, missing: 0, unknown: 0, timed: 0, p50: null, p95: null }]);
      const forked = sessionStats(db, { project: "/work/b" }, 10);
      assert.equal(forked.length, 1);
      assert.equal(forked[0]!.cost, 0.05, "the fork shows only what it added");
      const stored = JSON.stringify(db.prepare("SELECT * FROM facts").all());
      assert.doesNotMatch(stored, /secret/, "no message text, tool arguments or output is stored");
    });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("period and project filters, incremental reindex, and removal of a deleted file", async () => {
  const f = await fixture();
  try {
    const file = join(f.sessions, "--a--", "1.jsonl");
    await writeFile(file, lines(header("s1", "/work/a"), ...base));
    await f.index();
    assert.deepEqual(await f.index(), { files: 1, indexed: 0, removed: 0 }, "an unchanged file is skipped");
    await appendFile(file, lines({ type: "message", id: "a9", parentId: "c1", timestamp: at(60), message: { role: "assistant", content: [], provider: "q", model: "n", usage: usage(1, 1, 1), stopReason: "stop", timestamp: 60 } }));
    assert.equal((await f.index()).indexed, 1, "an appended file is indexed again");
    withStore(f.data, (db) => {
      assert.equal(summary(db, {}).totals.cost.toFixed(2), "1.85", "a reindexed file is not counted twice");
      assert.equal(summary(db, { sinceMs: T0 + 30 * 60_000 }).totals.cost, 1);
      assert.equal(summary(db, { project: "/work/zzz" }).sessions, 0);
      assert.equal(summary(db, { project: "100%_" }).sessions, 0, "LIKE wildcards in a project filter are literal");
    });
    await unlink(file);
    assert.deepEqual(await f.index(), { files: 0, indexed: 0, removed: 1 });
    withStore(f.data, (db) => assert.equal(summary(db, {}).totals.count, 0));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("malformed lines are skipped and a cancelled pass keeps what it finished", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.sessions, "--a--", "1.jsonl"), JSON.stringify(header("s1", "/w")) + "\n{not json\n" + lines(...base));
    await writeFile(join(f.sessions, "--b--", "2.jsonl"), lines(header("s2", "/w"), ...base));
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(withStoreAsync(f.data, (db) => indexSessions(db, f.sessions, controller.signal)));
    assert.equal((await f.index()).indexed, 2);
    withStore(f.data, (db) => assert.equal(summary(db, {}).totals.cost.toFixed(2), "0.85"));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
