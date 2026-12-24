import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { Worker } from "node:worker_threads";
import { compareRuns, formatComparison } from "./compare.ts";
import { withStore } from "./store.ts";

test("compareRuns computes per-success cost and tokens and formatComparison handles 2 and 3+ groups", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-cmp-"));
  try {
    withStore(dir, (db) => {
      db.prepare("INSERT INTO runs (id, suite, status, created, pid, spec) VALUES ('r1', 's', 'done', 1, 1, '{}')").run();
      const insert = db.prepare("INSERT INTO trials (id, run, task, sha, config, provider, model, rep, status, duration_ms, turns, input, output, cache_read, cache_write, cost, tool_calls, tool_errors, checks) VALUES (?, 'r1', ?, 'sha', ?, 'p', 'm', ?, ?, ?, 2, ?, ?, 0, 0, ?, 1, 0, '[]')");
      // Config a: 1/2 passed, total cost 1.50, total tokens 3000 -> 1.50/pass, 3000 tokens/pass
      insert.run("t1", "k1", "a", 1, "passed", 1000, 1000, 500, 0.5);
      insert.run("t2", "k2", "a", 1, "failed", 2000, 1000, 500, 1.0);
      insert.run("t3", "k3", "a", 1, "budget", 5000, 9999, 0, 9.9);
      // Config b: 2/2 passed, total cost 0.80, total tokens 1600 -> 0.40/pass, 800 tokens/pass
      insert.run("t4", "k1", "b", 1, "passed", 1000, 500, 300, 0.4);
      insert.run("t5", "k2", "b", 1, "passed", 1000, 500, 300, 0.4);
      // Config c: 0/1 passed -> costPerSuccess / tokensPerSuccess omitted
      insert.run("t6", "k1", "c", 1, "failed", 1500, 400, 100, 0.3);

      const two = compareRuns(db, ["r1"]).filter((group) => group.config !== "c");
      assert.equal(two[0]!.costPerSuccess, 1.5);
      assert.equal(two[0]!.tokensPerSuccess, 3000);
      assert.equal(two[1]!.costPerSuccess, 0.4);
      assert.equal(two[1]!.tokensPerSuccess, 800);
      const partial = formatComparison([{ ...two[0]!, scores: { constructor: { mean: 8, n: 1 } } }, two[1]!]);
      assert.match(partial, /constructor: -/);
      assert.doesNotMatch(partial, /NaN/);
      const formattedTwo = formatComparison(two);
      assert.match(formattedTwo, /\$1\.50\/pass · 3(\.0)?k tokens\/pass/);
      assert.match(formattedTwo, /Delta, b vs a:/);
      assert.match(formattedTwo, /cost\/pass -73\.3%/);

      const all = compareRuns(db, ["r1"]);
      assert.equal(all.length, 3);
      assert.equal(all[2]!.costPerSuccess, undefined);
      assert.equal(all[2]!.tokensPerSuccess, undefined);
      const formattedAll = formatComparison(all);
      assert.match(formattedAll, /Deltas vs r1 a:/);
      assert.match(formattedAll, /\nb:\n  pass \+50pp/);
      assert.match(formattedAll, /\nc:\n  pass -50pp/);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("opening the store waits for another process's write lock", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-lock-"));
  try {
    const holder = new Worker(`const { DatabaseSync } = require("node:sqlite"); const db = new DatabaseSync(require("node:worker_threads").workerData);
      db.exec("BEGIN EXCLUSIVE"); require("node:worker_threads").parentPort.postMessage("held"); setTimeout(() => { db.exec("COMMIT"); db.close(); }, 300);`, { eval: true, workerData: join(dir, "evals.sqlite") });
    await new Promise((resolve) => holder.once("message", resolve));
    withStore(dir, () => {});
    await new Promise((resolve) => holder.once("exit", resolve));
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a trial its time or turn limit stopped lowers the pass rate when its task has checks", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-cmp-limit-"));
  try {
    withStore(dir, (db) => {
      db.prepare("INSERT INTO runs (id, suite, status, created, pid, spec) VALUES ('r', 's', 'done', 1, 1, '{}')").run();
      const insert = db.prepare("INSERT INTO trials (id, run, task, sha, config, provider, model, rep, status, duration_ms, turns, input, output, cache_read, cache_write, cost, tool_calls, tool_errors, checks) VALUES (?, 'r', 'k', 'sha', 'a', 'p', 'm', 1, ?, 1, 1, 1, 1, 0, 0, 0, 0, 0, ?)");
      const checks = '[{"command":"true","code":0}]';
      for (const [id, status, ran] of [["1", "passed", checks], ["2", "timeout", checks], ["3", "turn_limit", checks], ["4", "timeout", "[]"], ["5", "error", checks]] as const) insert.run(id, status, ran);
      const [group] = compareRuns(db, ["r"]);
      assert.deepEqual([group!.passed, group!.graded, group!.errors], [1, 3, 4]);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("a trial its config's own cap stopped counts against that config", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-cmp-cap-"));
  try {
    withStore(dir, (db) => {
      db.prepare("INSERT INTO runs (id, suite, status, created, pid, spec) VALUES ('r', 's', 'done', 1, 1, '{}')").run();
      const insert = db.prepare("INSERT INTO trials (id, run, task, sha, config, provider, model, rep, status, duration_ms, turns, input, output, cache_read, cache_write, cost, tool_calls, tool_errors, checks) VALUES (?, 'r', 'k', 'sha', 'a', 'p', 'm', 1, ?, 1, 1, 1, 1, 0, 0, 1, 0, 0, ?)");
      const checks = '[{"command":"true","code":0}]';
      for (const [id, status] of [["1", "passed"], ["2", "config_budget"], ["3", "config_budget"], ["4", "config_budget"], ["5", "config_budget"], ["6", "budget"]] as const) insert.run(id, status, checks);
      const [group] = compareRuns(db, ["r"]);
      assert.deepEqual([group!.trials, group!.passed, group!.graded, group!.errors, group!.costPerSuccess], [5, 1, 5, 4, 5]);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("compareRuns aggregates and formats §7 swarm metrics when present", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-cmp-s7-"));
  try {
    withStore(dir, (db) => {
      db.prepare("INSERT INTO runs (id, suite, status, created, pid, spec) VALUES ('r2', 's', 'done', 1, 1, '{}')").run();
      const insert = db.prepare("INSERT INTO trials (id, run, task, sha, config, provider, model, rep, status, duration_ms, turns, input, output, cache_read, cache_write, cost, tool_calls, tool_errors, checks, mode, metrics) VALUES (?, 'r2', ?, 'sha', ?, 'p', 'm', ?, ?, ?, 2, 100, 100, 0, 0, 0.5, 1, 0, '[]', ?, ?)");
      insert.run("t1", "k1", "d-swarm", 1, "passed", 2000, "swarm", JSON.stringify({ falseCompletion: false, timeToVerifiedMs: 2000, fixRounds: 1, usefulHandoffs: 3, duplicateWork: 0, idleMs: 1200 }));
      insert.run("t2", "k2", "d-swarm", 1, "failed", 4000, "swarm", JSON.stringify({ falseCompletion: true, fixRounds: 3, usefulHandoffs: 1, duplicateWork: 2, idleMs: 800 }));
      insert.run("t3", "k3", "d-swarm", 1, "passed", 1000, "swarm", "{not-json");
      const [group] = compareRuns(db, ["r2"]);
      assert.equal(group!.mode, "swarm");
      assert.equal(group!.falseCompletions, 1);
      assert.equal(group!.falseCompletionRate, 0.5);
      assert.equal(group!.timeToVerifiedMs, 2000);
      assert.equal(group!.meanFixRounds, 2);
      assert.equal(group!.meanUsefulHandoffs, 2);
      assert.equal(group!.meanDuplicateWork, 1);
      assert.equal(group!.meanIdleMs, 1000);
      const formatted = formatComparison([group!]);
      assert.match(formatted, /r2 · d-swarm \(p\/m · swarm\)/);
      assert.match(formatted, /metrics: false-done 1 \(50%\) · verified 2\.0s · fix 2\.0 · handoffs 2\.0 · dup 1\.0 · idle 1\.0s/);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test("compareRuns sums judgeCostUsd over scored trials and formatComparison prints + judge $X when positive", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-cmp-judge-"));
  try {
    withStore(dir, (db) => {
      db.prepare("INSERT INTO runs (id, suite, status, created, pid, spec) VALUES ('r3', 's', 'done', 1, 1, '{}')").run();
      const insertTrial = db.prepare("INSERT INTO trials (id, run, task, sha, config, provider, model, rep, status, duration_ms, turns, input, output, cache_read, cache_write, cost, tool_calls, tool_errors, checks) VALUES (?, 'r3', ?, 'sha', ?, 'p', 'm', 1, 'passed', 1000, 2, 100, 100, 0, 0, 0.5, 1, 0, '[]')");
      const insertScore = db.prepare("INSERT INTO scores (id, created, target, scorer, judge, score, rationale, findings, cost) VALUES (?, 1, ?, 'quality', 'j', 8, 'ok', '[]', ?)");
      insertTrial.run("t1", "k1", "paid");
      insertTrial.run("t2", "k2", "paid");
      insertTrial.run("t3", "k3", "free");
      insertTrial.run("t4", "k4", "unscored");
      insertScore.run("s1", "trial:t1", 0.25);
      insertScore.run("s2", "trial:t2", 0.50);
      insertScore.run("s3", "trial:t3", 0);
      // Cancelled trial score must be excluded from judgeCostUsd.
      insertTrial.run("t5", "k5", "paid");
      db.prepare("UPDATE trials SET status = 'cancelled' WHERE id = 't5'").run();
      insertScore.run("s4", "trial:t5", 9.99);

      const groups = compareRuns(db, ["r3"]);
      const paid = groups.find((g) => g.config === "paid")!;
      const free = groups.find((g) => g.config === "free")!;
      const unscored = groups.find((g) => g.config === "unscored")!;
      assert.equal(paid.judgeCostUsd, 0.75);
      assert.equal(free.judgeCostUsd, 0);
      assert.equal(unscored.judgeCostUsd, undefined);

      const text = formatComparison(groups);
      const block = (config: string) => text.split("\n\n").find((part) => part.startsWith(`r3 · ${config} (`))!;
      assert.match(block("paid"), /\$0\.50\/trial \+ judge \$0\.75 ·/);
      assert.doesNotMatch(block("free"), /\+ judge/);
      assert.doesNotMatch(block("unscored"), /\+ judge/);
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
