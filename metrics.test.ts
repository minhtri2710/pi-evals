import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { collectSessionMetrics, computeTrialMetrics } from "./metrics.ts";
import { withStore } from "./store.ts";

test("store migrates v5 -> v7 in place, preserving runs, trials, scores, facts and sessions idempotently", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-mig-"));
  try {
    const dbPath = join(dir, "evals.sqlite");
    const legacy = new DatabaseSync(dbPath);
    legacy.exec(`
      CREATE TABLE sessions (path TEXT PRIMARY KEY, id TEXT, cwd TEXT, created INTEGER, size INTEGER NOT NULL, mtime INTEGER NOT NULL, workers TEXT NOT NULL, resume TEXT);
      CREATE TABLE facts (path TEXT NOT NULL REFERENCES sessions(path) ON DELETE CASCADE, key TEXT NOT NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, source TEXT, provider TEXT, model TEXT, input INTEGER, output INTEGER, cache_read INTEGER, cache_write INTEGER, cost REAL, tool TEXT, error INTEGER, layer TEXT, outcome TEXT, duration REAL, worker TEXT, skill TEXT, reference TEXT, target TEXT, command TEXT);
      CREATE TABLE runs (id TEXT PRIMARY KEY, suite TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, ended INTEGER, pid INTEGER NOT NULL, spec TEXT NOT NULL, error TEXT);
      CREATE TABLE trials (id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE, task TEXT NOT NULL, sha TEXT NOT NULL, config TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, rep INTEGER NOT NULL, status TEXT NOT NULL, stop TEXT, duration_ms INTEGER NOT NULL, turns INTEGER NOT NULL, input INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL NOT NULL, tool_calls INTEGER NOT NULL, tool_errors INTEGER NOT NULL, checks TEXT NOT NULL, diff_stat TEXT, error TEXT);
      CREATE TABLE scores (id TEXT PRIMARY KEY, created INTEGER NOT NULL, target TEXT NOT NULL, scorer TEXT NOT NULL, judge TEXT NOT NULL, score REAL NOT NULL, rationale TEXT NOT NULL, findings TEXT NOT NULL, cost REAL NOT NULL);
      INSERT INTO sessions VALUES ('/s.jsonl', 'sid', '/cwd', 1, 10, 10, '[]', NULL);
      INSERT INTO facts (path, key, at, kind, input) VALUES ('/s.jsonl', 'k1', 1, 'usage', 42);
      INSERT INTO facts (path, key, at, kind, command) VALUES ('/s.jsonl', 'k2', 1, 'command', 'privateword');
      INSERT INTO runs VALUES ('r-old', 'suite', 'done', 1, 2, 1, '{}', NULL);
      INSERT INTO trials VALUES ('t-old', 'r-old', 'task', 'sha', 'solo', 'p', 'm', 1, 'passed', 'stop', 1200, 3, 100, 50, 0, 0, 0.25, 2, 0, '[]', '1 file changed', NULL);
      INSERT INTO scores VALUES ('sc-old', 1, 'trial:t-old', 'q', 'p/j', 9, 'good', '[]', 0.05);
      PRAGMA user_version = 5;
    `);
    legacy.close();

    withStore(dir, (db) => {
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 7);
      const cols = new Set((db.prepare("PRAGMA table_info(trials)").all() as { name: string }[]).map((col) => col.name));
      assert.ok(cols.has("mode"));
      assert.ok(cols.has("metrics"));
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM runs").get()?.n, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM trials").get()?.n, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM scores").get()?.n, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM sessions").get()?.n, 1);
      assert.equal(db.prepare("SELECT COUNT(*) AS n FROM facts").get()?.n, 1);
      assert.equal(db.prepare("SELECT size FROM sessions").get()?.size, -1);
      const trial = db.prepare("SELECT id, status, mode, metrics FROM trials WHERE id = 't-old'").get() as any;
      assert.deepEqual({ ...trial }, { id: "t-old", status: "passed", mode: null, metrics: null });
    });

    // Reopening at v7 stays idempotent.
    withStore(dir, (db) => {
      assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 7);
      assert.equal(db.prepare("SELECT id FROM trials WHERE id = 't-old'").get()?.id, "t-old");
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("computeTrialMetrics flags false completions and timeToVerifiedMs accurately", () => {
  assert.deepEqual(
    computeTrialMetrics({ status: "failed", durationMs: 5000, lastStop: "stop" }),
    { falseCompletion: true },
  );
  assert.deepEqual(
    computeTrialMetrics({ status: "failed", durationMs: 5000, lastStop: "stop", error: "boom" }),
    { falseCompletion: false },
  );
  assert.deepEqual(
    computeTrialMetrics({ status: "failed", durationMs: 5000, lastStop: "toolUse" }),
    { falseCompletion: false },
  );
  assert.deepEqual(
    computeTrialMetrics({
      status: "passed",
      durationMs: 4200,
      lastStop: "stop",
      session: { workerTokens: 1200, workerCostUsd: 0.12, fixRounds: 1, usefulHandoffs: 2, duplicateWork: 0, idleMs: 300 },
    }),
    { falseCompletion: false, timeToVerifiedMs: 4200, workerTokens: 1200, workerCostUsd: 0.12, fixRounds: 1, usefulHandoffs: 2, duplicateWork: 0, idleMs: 300 },
  );
});

test("collectSessionMetrics parses deduplicated JSONL usage and durable swarm/teamwork SQLite docs safely", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-metrics-"));
  try {
    // Missing directory returns zeroed usage safely.
    const empty = await collectSessionMetrics(join(dir, "missing"));
    assert.equal(empty.workerTokens, 0);
    assert.equal(empty.workerCostUsd, 0);
    assert.equal(empty.fixRounds, undefined);

    await mkdir(dir, { recursive: true });
    // Coordinator message usage is ignored; only appended `usage` entries count, deduplicated by id|timestamp|usage.
    const jsonl = [
      JSON.stringify({ type: "message", id: "m1", timestamp: "2026-01-01T00:00:00Z", message: { role: "assistant", usage: { input: 9999, output: 9999, cost: { total: 9.99 } } } }),
      JSON.stringify({ type: "usage", id: "u1", timestamp: "2026-01-01T00:00:01Z", kind: "swarm", usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: { total: 0.03 } } }),
      JSON.stringify({ type: "usage", id: "u1", timestamp: "2026-01-01T00:00:01Z", kind: "swarm", usage: { input: 100, output: 50, cacheRead: 20, cacheWrite: 10, totalTokens: 180, cost: { total: 0.03 } } }),
      JSON.stringify({ type: "usage", id: "u2", timestamp: "2026-01-01T00:00:02Z", kind: "cache_warm", usage: { input: 40, output: 10, cost: { total: 0.01 } } }),
      "{broken json",
    ].join("\n") + "\n";
    await writeFile(join(dir, "session.jsonl"), jsonl);
    await writeFile(join(dir, "corrupt.sqlite"), "not a sqlite database");

    const swarmDb = new DatabaseSync(join(dir, "pi-swarm-0123456789abcdef01234567.sqlite"));
    swarmDb.exec(`
      CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, retired_at INTEGER);
      CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL);
      CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, record TEXT NOT NULL);
    `);
    const baseDoc = {
      workers: [
        { name: "builder-1", owns: ["src/a.ts", "src/shared/"] },
        { name: "builder-2", owns: ["src/shared/util.ts"] },
      ],
      messages: [
        { seq: 1, workerId: "coordinator", text: "@builder-1 fix auth", mentions: ["builder-1"], timestamp: "2026-01-01T00:00:00.000Z", requestId: "brief:1" },
        { seq: 2, workerId: "builder-1", text: "@verifier please check src/a.ts", mentions: ["verifier"], timestamp: "2026-01-01T00:00:01.000Z" },
      ],
    };
    const deltaOps = [
      ["s", ["__proto__", "polluted"], true],
      ["p", ["messages"], 2, 0, [
        { seq: 3, workerId: "verifier", text: "@builder-1 VERDICT: REVISE missing null check", mentions: ["builder-1"], timestamp: "2026-01-01T00:00:03.000Z" },
        { seq: 4, workerId: "builder-1", text: "@verifier [fix] added null check", mentions: ["verifier"], timestamp: "2026-01-01T00:00:06.000Z" },
        { seq: 5, workerId: "builder-2", text: "@verifier [fix] added null check", mentions: ["verifier"], timestamp: "2026-01-01T00:00:06.500Z" },
        { seq: 6, workerId: "builder-3", kind: "brief", text: "@builder-1 [fix] assigned brief without requestId", mentions: ["builder-1"], timestamp: "2026-01-01T00:00:07.000Z" },
        { seq: 7, workerId: "verifier", kind: "review", verdict: "fail", text: "@builder-1 missing edge case test", mentions: ["builder-1"], timestamp: "2026-01-01T00:00:08.000Z" },
        { seq: 8, workerId: "builder-1", kind: "result", text: "@verifier added edge case test", mentions: ["verifier"], timestamp: "2026-01-01T00:00:09.000Z" },
      ]],
    ];
    swarmDb.prepare("INSERT INTO documents VALUES (1, 'swarm.state', NULL)").run();
    swarmDb.prepare("INSERT INTO document_revisions VALUES (1, 1, 'base', 1, ?)").run(JSON.stringify(baseDoc));
    swarmDb.prepare("INSERT INTO document_revisions VALUES (1, 2, 'delta', 1, ?)").run(JSON.stringify(deltaOps));
    // Two identical failing bash calls -> 1 duplicate work.
    const addEntry = swarmDb.prepare("INSERT INTO entries VALUES (?, ?, ?)");
    addEntry.run(1, 1, JSON.stringify({ kind: "pi.assistant", conversationId: 1, model: [{ content: [{ type: "toolCall", id: "c1", name: "bash", arguments: { command: "npm test" } }] }] }));
    addEntry.run(2, 1, JSON.stringify({ kind: "pi.tool-result", conversationId: 1, model: [{ toolCallId: "c1", isError: true }] }));
    addEntry.run(3, 1, JSON.stringify({ kind: "pi.assistant", conversationId: 1, model: [{ content: [{ type: "toolCall", id: "c2", name: "bash", arguments: { command: "npm test" } }] }] }));
    addEntry.run(4, 1, JSON.stringify({ kind: "pi.tool-result", conversationId: 1, model: [{ toolCallId: "c2", isError: false, details: { exitCode: 1 } }] }));
    swarmDb.close();

    const twDb = new DatabaseSync(join(dir, "pi-teamwork-0123456789abcdef01234567.sqlite"));
    twDb.exec(`
      CREATE TABLE entries (id INTEGER PRIMARY KEY, conversation_id INTEGER, record TEXT NOT NULL);
      CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, retired_at INTEGER);
      CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL);
    `);
    twDb.prepare("INSERT INTO documents VALUES (1, 'teamwork.gates.rounds', NULL)").run();
    twDb.prepare("INSERT INTO document_revisions VALUES (1, 1, 'base', 1, ?)").run(JSON.stringify({ rounds: 0 }));
    twDb.prepare("INSERT INTO documents VALUES (2, 'teamwork.gates.fixes', NULL)").run();
    twDb.prepare("INSERT INTO document_revisions VALUES (2, 1, 'base', 1, ?)").run(JSON.stringify({ fixes: 0 }));
    const entry = twDb.prepare("INSERT INTO entries VALUES (?, 1, ?)");
    for (const [i, content] of [
      "[teamwork gate] A reviewer asked for changes (round 1 of 2):\nplease fix",
      "[teamwork gate] A reviewer asked for changes (round 2 of 2):\ntry again",
      "[teamwork gate] `npm test` failed after your changes (exit 1, fix 1 of 2). Fix the cause, then answer again.",
    ].entries()) entry.run(i + 1, JSON.stringify({ kind: "pi.user", conversationId: 1, model: [{ role: "user", content }] }));
    entry.run(4, JSON.stringify({ kind: "teamwork.gate.note", conversationId: 1, data: { text: "TESTS FAILING: the answer stands" } }));
    twDb.close();

    const collected = await collectSessionMetrics(dir);
    assert.equal(({} as any).polluted, undefined, "prototype pollution op was ignored");
    assert.equal(collected.workerTokens, 230);
    assert.equal(collected.workerInput, 140);
    assert.equal(collected.workerOutput, 60);
    assert.equal(collected.workerCacheRead, 20);
    assert.equal(collected.workerCacheWrite, 10);
    assert.equal(Number(collected.workerCostUsd.toFixed(4)), 0.04);
    // Swarm: seq 3 REVISE -> seq 4 [fix] counts once, seq 5 [fix] counts once, seq 6 kind:"brief" ignored,
    // seq 7 kind:"review"+verdict:"fail" -> seq 8 worker reply counts once => 3; teamwork gates: 2 + 1 => 6 total.
    assert.equal(collected.fixRounds, 6);
    // Peer handoffs: seq 2 (builder-1 -> verifier, seq 3), seq 3 (verifier -> builder-1, seq 4),
    // seq 4 (builder-1 -> verifier, seq 7), seq 5 (builder-2 -> verifier, seq 7), seq 7 (verifier -> builder-1, seq 8); seq 6 brief ignored.
    assert.equal(collected.usefulHandoffs, 5);
    // Duplicate work: 1 owns overlap (src/shared/ vs src/shared/util.ts) + 1 repeated post body + 1 repeated failing bash call.
    assert.equal(collected.duplicateWork, 3);
    // Timestamp gaps: 0 -> 1000 -> 3000 -> 6000 -> 6500 -> 7000 -> 8000 -> 9000 = 9000 ms.
    assert.equal(collected.idleMs, 9000);
  } finally { await rm(dir, { recursive: true, force: true }); }
});
