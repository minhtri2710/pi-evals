import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { mkdtemp, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fauxAssistantMessage, fauxToolCall } from "@earendil-works/pi-ai";
import { activeRuns, cancelRun, preflight, reapRuns, resolveExtensions, runBenchmark } from "./bench.ts";
import { compareRuns, formatComparison } from "./compare.ts";
import type { Scorer } from "./definitions.ts";
import { withStore } from "./store.ts";
import { limits, setup, suite, task, vm, writes } from "./bench-fixture.ts";

test("each trial runs in its own clone at the pinned commit; checks, usage, cleanup and comparison", vm, async () => {
  const s = await setup();
  try {
    s.faux.setResponses([writes(), fauxAssistantMessage("done"), fauxAssistantMessage("did nothing")]);
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first)]), []);
    assert.equal(outcome.status, "done", outcome.error);
    assert.deepEqual(outcome.trials.map((trial) => [trial.config, trial.status]), [["a", "passed"], ["b", "failed"]]);
    assert.equal(outcome.trials[1]!.checks[0]!.code, 1, "config b wrote nothing");
    assert.equal(outcome.trials[0]!.checks[1]!.code, 0, "the clone is at the pinned commit, not HEAD");
    assert.equal(Number(outcome.spentUsd.toFixed(4)), 0.03);
    assert.deepEqual(s.reported.map((item) => item.model), ["faux/a", "faux/b"], "trial usage is reported once per trial");
    assert.deepEqual(await readdir(s.work), [], "clones and agent dirs are removed");
    assert.equal(execFileSync("git", ["status", "--porcelain"], { cwd: s.repo, encoding: "utf8" }), "", "the source repository is untouched");
    withStore(s.data, (db) => {
      const groups = compareRuns(db, [outcome.id]);
      assert.deepEqual(groups.map((group) => [group.config, group.passed, group.graded]), [["a", 1, 1], ["b", 0, 1]]);
      assert.match(formatComparison(groups), /pass -100pp/);
      assert.equal((db.prepare("SELECT status FROM runs WHERE id = ?").get(outcome.id) as any).status, "done");
    });
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("the budget stops a run at the response that reaches it, and later trials do not start", vm, async () => {
  const s = await setup(0.4);
  try {
    s.faux.setResponses([writes(), writes(), writes(), fauxAssistantMessage("never")]);
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first)], { limits: { ...limits, maxCostUsd: 1 } }), []);
    assert.equal(outcome.status, "budget");
    assert.equal(outcome.trials.length, 1);
    assert.equal(outcome.trials[0]!.status, "budget");
    assert.equal(Number(outcome.spentUsd.toFixed(2)), 1.2, "three responses: the third reaches the budget and the trial stops");
    withStore(s.data, (db) => assert.deepEqual(compareRuns(db, [outcome.id]), [], "a budget-stopped trial is not counted as a failure"));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("each request's output is capped to what the budget has left, and one the budget cannot cover is not sent", vm, async () => {
  const s = await setup();
  try {
    s.faux.setResponses(Array.from({ length: 10 }, writes));
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first)], { configs: [{ name: "m", model: "faux/metered", thinking: "off" }], limits: { ...limits, maxCostUsd: 0.5, maxTurns: 20 } }), []);
    assert.equal(outcome.status, "budget", outcome.error);
    assert.match(outcome.trials[0]!.error!, /leaves no room for an answer/);
    assert.ok(s.caps.length >= 1 && s.caps.every((cap) => cap < 16384), `every request was capped below the model's 16384: ${s.caps}`);
    assert.equal(s.faux.state.callCount, s.caps.length, "the refused request never reached the provider");
    assert.ok(outcome.spentUsd <= 0.5, `spent $${outcome.spentUsd} of $0.5 although every response used its whole cap`);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a judge request the budget cannot cover is not sent and stops later trials", async (t) => {
  const { Sandbox } = await import("@minhtri2710/pi-durable-shared/sandbox");
  t.mock.method(Sandbox.prototype, "run", async () => ({ code: 0, output: "", timedOut: false }));
  const s = await setup(0.01);
  try {
    s.faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage('{"score": 8, "rationale": "ok", "findings": []}')]);
    const scorer: Scorer = { name: "q", description: "d", rubric: "r".repeat(20_000), judge: "faux/metered" };
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first, { checks: [] })], { limits: { ...limits, maxCostUsd: 0.5 } }), [scorer]);
    assert.equal(outcome.status, "budget");
    assert.deepEqual(outcome.trials.map((trial) => trial.status), ["done"]);
    assert.equal(s.faux.state.callCount, 1, "only the trial's request was sent");
    assert.equal(Number(outcome.spentUsd.toFixed(2)), 0.01);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("solo bash removes spilled output", async (t) => {
  const { Sandbox } = await import("@minhtri2710/pi-durable-shared/sandbox");
  t.mock.method(Sandbox.prototype, "run", async (_cmd: string, options: any) => {
    if (_cmd === "large") options.onData?.(Buffer.alloc(100_000, 65));
    return { code: 0, output: "", timedOut: false };
  });
  const s = await setup();
  let spill: string | undefined;
  try {
    s.faux.setResponses([fauxAssistantMessage([fauxToolCall("bash", { command: "large" })], { stopReason: "toolUse" }), (context: any) => {
      spill = /Full output: (.+)]$/.exec(context.messages.at(-1).content[0].text)?.[1];
      return fauxAssistantMessage("done");
    }]);
    const result = await runBenchmark(s.deps, suite([task(s.repo, s.first, { tools: ["bash"], checks: [] })], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] }), []);
    assert.equal(result.status, "done", result.error);
    assert.equal(result.trials[0]?.status, "done", result.trials[0]?.error);
    assert.ok(spill, "the tool reports its spill path");
    assert.equal(existsSync(spill), false);
  } finally {
    if (spill) await rm(spill, { force: true });
    await rm(s.root, { recursive: true, force: true });
  }
});

test("the last judge can spend the remaining budget without stopping any work", async (t) => {
  const { Sandbox } = await import("@minhtri2710/pi-durable-shared/sandbox");
  t.mock.method(Sandbox.prototype, "run", async () => ({ code: 0, output: "", timedOut: false }));
  const s = await setup(0.01);
  try {
    s.faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage('{"score": 8, "rationale": "ok", "findings": []}')]);
    const scorer: Scorer = { name: "q", description: "d", rubric: "r", judge: "faux/judge" };
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first, { checks: [] })], { configs: [{ name: "a", model: "faux/a", thinking: "off" }], limits: { ...limits, maxCostUsd: 0.02 } }), [scorer]);
    assert.equal(outcome.spentUsd, 0.02);
    assert.equal(outcome.status, "done");
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("the turn limit stops a trial that keeps calling tools", vm, async () => {
  const s = await setup();
  try {
    s.faux.setResponses([writes(), writes(), writes(), writes()]);
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first)], { configs: [{ name: "a", model: "faux/a", thinking: "off" }], limits: { ...limits, maxTurns: 2 } }), []);
    assert.equal(outcome.trials[0]!.status, "turn_limit");
    assert.equal(s.faux.getPendingResponseCount(), 2);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("cancelling aborts the trial in flight and its setup command, and stores the run as cancelled", vm, async () => {
  const s = await setup();
  try {
    const run = runBenchmark(s.deps, suite([task(s.repo, s.first, { setup: ["touch started && sleep 30"] })]), []);
    const started = async () => (await readdir(s.work)).some((dir) => existsSync(join(s.work, dir, "repo", "started")));
    // Waits for setup itself, however long the microVM takes to boot, and stops only if the run ends without it.
    let ended = false;
    void run.finally(() => { ended = true; });
    while (!ended && !(await started())) await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(await started(), "setup is running");
    const cancelled = Date.now();
    assert.equal(cancelRun(activeRuns()[0]!), true);
    const outcome = await run;
    assert.ok(Date.now() - cancelled < 5000, "the sleep was killed");
    assert.equal(outcome.status, "cancelled");
    assert.deepEqual(outcome.trials.map((trial) => trial.status), ["cancelled"]);
    assert.deepEqual(activeRuns(), []);
    assert.deepEqual(await readdir(s.work), []);
    withStore(s.data, (db) => assert.equal((db.prepare("SELECT status FROM runs WHERE id = ?").get(outcome.id) as any).status, "cancelled"));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("setup, the agent's bash and the checks run sandboxed: no writes outside the clone or to its .git, no home secrets, credentials or host loopback; network for setup and for checks only when allowed", vm, async () => {
  const s = await setup();
  const server = createServer((socket) => socket.end("hello")).listen(0, "127.0.0.1");
  await new Promise((resolve) => server.once("listening", resolve));
  const port = (server.address() as { port: number }).port;
  const key = join(s.root, "home", ".ssh", "id_ed25519"), outside = join(s.root, "escaped.txt");
  await mkdir(join(s.root, "home", ".ssh"), { recursive: true });
  await writeFile(key, "PRIVATE KEY");
  process.env.FAKE_API_KEY = "sk-secret";
  const connect = `node -e 'require("net").connect(${port}, "127.0.0.1").on("data", () => process.exit(0)).on("error", () => process.exit(7)); setTimeout(() => process.exit(8), 3000)'`;
  const fetch = "curl -sSf -o /dev/null --max-time 15 https://registry.npmjs.org/-/ping";
  const setupCommands = [`test ! -e ${key} && test -z "$FAKE_API_KEY" && ${fetch} && echo dep > dep.txt`];
  try {
    const attempts = [`echo x > ${outside}`, `cat ${key}`, 'echo "key=$FAKE_API_KEY"', "git config core.fsmonitor 'touch /tmp/pwned'", connect, "node -e 'require(\"fs\").writeFileSync(\"out.txt\", \"x\")' && git status --short", fetch];
    s.faux.setResponses([
      fauxAssistantMessage(attempts.map((command) => fauxToolCall("bash", { command })), { stopReason: "toolUse" }),
      (context: any) => {
        const results = context.messages.filter((m: any) => m.role === "toolResult");
        assert.deepEqual(results.map((m: any) => m.isError), [true, true, false, true, true, false, true], JSON.stringify(results.map((m: any) => m.content)));
        const text = JSON.stringify(results.map((m: any) => m.content));
        assert.doesNotMatch(text, /PRIVATE KEY|sk-secret/);
        assert.match(text, /\?\? out\.txt/);
        return fauxAssistantMessage("done");
      },
    ]);
    const checks = ["test -f out.txt && test -f dep.txt && git status --short", `echo x > ${outside}`, `cat ${key}`, 'test -z "$FAKE_API_KEY"', connect, fetch];
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first, { tools: ["bash"], setup: setupCommands, checks })], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] }), []);
    assert.equal(outcome.trials[0]!.status, "failed", outcome.trials[0]!.error);
    assert.deepEqual(outcome.trials[0]!.checks.map((check) => check.code === 0), [true, false, false, true, false, false], JSON.stringify(outcome.trials[0]!.checks));
    assert.equal(existsSync(outside), false);
    s.faux.setResponses([fauxAssistantMessage("nothing")]);
    const allowed = await runBenchmark(s.deps, suite([task(s.repo, s.first, { tools: ["read"], checks: [fetch, `! ${connect}`], network: true })], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] }), []);
    assert.equal(allowed.trials[0]!.status, "passed", `a task with network: true lets its checks reach public HTTPS, never the host's loopback: ${JSON.stringify(allowed.trials[0]!.checks)}`);
  } finally { server.close(); delete process.env.FAKE_API_KEY; await rm(s.root, { recursive: true, force: true }); }
});

test("host git runs nothing a repository nested in the trial's tree configures, and counts its files as ordinary ones", vm, async () => {
  const s = await setup();
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: s.repo, encoding: "utf8" }).trim();
  const marker = join(s.root, "ran-on-host");
  // git enters a submodule entry's directory when the repository there is at the recorded commit, so host and guest make the same one.
  const same = "export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@t GIT_AUTHOR_DATE=2020-01-01T00:00:00Z GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@t GIT_COMMITTER_DATE=2020-01-01T00:00:00Z";
  const make = (dir: string) => `${same} && git init -q ${dir} && echo x > ${dir}/f && git -C ${dir} add f && git -C ${dir} -c commit.gpgsign=false -c core.hooksPath=/dev/null commit -qm 'chore: x'`;
  try {
    execFileSync("sh", ["-c", make("made")], { cwd: s.root });
    const recorded = execFileSync("git", ["-C", join(s.root, "made"), "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    git("update-index", "--add", "--cacheinfo", `160000,${recorded},sub`);
    git("commit", "-qm", "chore: a submodule entry");
    const nest = `${make("sub")} && test "$(git -C sub rev-parse HEAD)" = ${recorded} && git -C sub config core.fsmonitor 'touch ${marker}' && git init -q lib && echo g > lib/g && echo h > lib/h`;
    s.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("bash", { command: nest })], { stopReason: "toolUse" }),
      (context: any) => {
        assert.equal(context.messages.at(-1).isError, false, JSON.stringify(context.messages.at(-1).content));
        return fauxAssistantMessage("done");
      },
    ]);
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, git("rev-parse", "HEAD"), { tools: ["bash"], checks: [] })], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] }), []);
    assert.equal(existsSync(marker), false, "the nested repository's command ran on the host");
    assert.equal(outcome.trials[0]!.status, "done", outcome.trials[0]!.error);
    withStore(s.data, (db) => assert.equal((db.prepare("SELECT diff_stat FROM trials").get() as any).diff_stat, "2 files changed, 2 insertions(+)"));
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("where commands cannot be confined a run is refused before anything runs or is spent", async () => {
  const s = await setup();
  const runner = process.env.GONDOLIN_KRUN_RUNNER;
  const marker = join(s.root, "ran.txt");
  process.env.GONDOLIN_KRUN_RUNNER = "/nonexistent/gondolin-krun-runner";
  try {
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first, { setup: [`touch ${marker}`], checks: [`touch ${marker}`] })]), []);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error!, /trials cannot run: .*refused, not run unconfined/);
    assert.equal(existsSync(marker), false);
    assert.equal(s.faux.state.callCount, 0);
  } finally { if (runner === undefined) delete process.env.GONDOLIN_KRUN_RUNNER; else process.env.GONDOLIN_KRUN_RUNNER = runner; await rm(s.root, { recursive: true, force: true }); }
});

test("preflight refuses an unknown model, a missing commit and a scorer without a judge before anything is spent", async () => {
  const s = await setup();
  try {
    const scorer: Scorer = { name: "q", description: "d", rubric: "r" };
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, "f".repeat(40))], { configs: [{ name: "x", model: "nope/x", thinking: "off" }] }), [scorer]);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error!, /nope\/x is not known/);
    assert.match(outcome.error!, /has no commit/);
    assert.match(outcome.error!, /scorer q has no judge/);
    assert.equal(s.faux.state.callCount, 0);
    assert.equal(outcome.trials.length, 0);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("scorers judge each trial; judge spend counts toward the budget and is reported", vm, async () => {
  const s = await setup(0.01);
  try {
    s.faux.setResponses([writes(), fauxAssistantMessage("done"), (context: any) => {
      const prompt = JSON.stringify(context.messages);
      assert.match(prompt, /test -f out\.txt -> exit 0/, "the judge sees the harness's check results");
      return fauxAssistantMessage('{"score": 8, "rationale": "ok", "findings": ["wrote the file"]}');
    }]);
    const scorer: Scorer = { name: "q", description: "d", rubric: "Did it write out.txt?", judge: "faux/judge" };
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first)], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] }), [scorer]);
    assert.equal(Number(outcome.spentUsd.toFixed(2)), 0.03);
    assert.deepEqual(s.reported.map((item) => item.model), ["faux/a", "faux/judge"]);
    withStore(s.data, (db) => {
      const [group] = compareRuns(db, [outcome.id]);
      assert.deepEqual(group!.scores, { q: { mean: 8, n: 1 } });
    });
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a model error Pi retried with success does not fail the trial", vm, async () => {
  const s = await setup();
  try {
    s.faux.setResponses([writes(), fauxAssistantMessage([], { stopReason: "error", errorMessage: "529 overloaded_error: Overloaded" }), fauxAssistantMessage("done")]);
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first)], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] }), []);
    assert.deepEqual(outcome.trials.map((trial) => [trial.status, trial.error]), [["passed", undefined]]);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a progress listener that throws does not end the run", vm, async () => {
  const s = await setup();
  try {
    s.faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("done")]);
    const outcome = await runBenchmark({ ...s.deps, onProgress: () => { throw new Error("stale"); } }, suite([task(s.repo, s.first, { checks: [] })]), []);
    assert.deepEqual([outcome.status, outcome.error, outcome.trials.length], ["done", undefined, 2]);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a judge answer that is no verdict still counts toward the budget and is reported", vm, async () => {
  const s = await setup(0.01);
  try {
    s.faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage("I would say seven.")]);
    const scorer: Scorer = { name: "q", description: "d", rubric: "r", judge: "faux/judge" };
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first, { checks: [] })], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] }), [scorer]);
    assert.equal(Number(outcome.spentUsd.toFixed(2)), 0.02);
    assert.deepEqual(s.reported.map((item) => item.model), ["faux/a", "faux/judge"]);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("a running row whose pid now belongs to a later process is interrupted; one of a live process stays", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-reap-")), other = spawn("sleep", ["30"]);
  try {
    // Pid 1 stands for a process started at boot, whose start macOS's ps gives as 1970.
    withStore(dir, (db) => { for (const [id, created, pid] of [["before boot", 1, 1], ["old", Date.now() - 120_000, other.pid!], ["live", Date.now(), other.pid!]] as const) db.prepare("INSERT INTO runs (id, suite, status, created, pid, spec) VALUES (?, 's', 'running', ?, ?, '{}')").run(id, created, pid); });
    reapRuns(dir);
    assert.deepEqual(withStore(dir, (db) => db.prepare("SELECT id, status FROM runs ORDER BY created").all().map((row) => [row.id, row.status])), [["before boot", "interrupted"], ["old", "interrupted"], ["live", "running"]]);
  } finally { other.kill(); await rm(dir, { recursive: true, force: true }); }
});

test("one benchmark runs at a time in a process", async () => {
  const s = await setup();
  try {
    // The first progress line is the run's first act once it is active, so waiting on it cannot miss the run or race it.
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const first = runBenchmark({ ...s.deps, onProgress: started }, suite([task(s.repo, s.first, { setup: ["sleep 30"] })]), []);
    await running;
    await assert.rejects(runBenchmark(s.deps, suite([task(s.repo, s.first)]), []), /already running/);
    cancelRun(activeRuns()[0]!);
    await first;
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("per-config maxCostUsd and maxTokens stop only that trial and let later configs finish", vm, async () => {
  const s = await setup(0.2);
  try {
    s.faux.setResponses([writes(), writes(), fauxAssistantMessage("done b")]);
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first, { checks: [] })], {
      configs: [{ name: "capped", model: "faux/a", thinking: "off", maxCostUsd: 0.35 }, { name: "free", model: "faux/b", thinking: "off" }],
      limits: { ...limits, maxCostUsd: 5 },
    }), []);
    assert.equal(outcome.status, "done");
    assert.deepEqual(outcome.trials.map((t) => [t.config, t.status]), [["capped", "config_budget"], ["free", "done"]]);
    assert.match(outcome.trials[0]!.error!, /budget: .*remaining \$0\.0000|cost budget \$0\.35 reached/);
    assert.equal(s.reported.length, 2, "usage is reported even for a config-capped trial");
  } finally { await rm(s.root, { recursive: true, force: true }); }
  const t = await setup(0.01);
  try {
    const tokenTurn = () => {
      const msg = writes();
      return { ...msg, usage: { input: 600, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 700, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 } } };
    };
    t.faux.setResponses([tokenTurn(), tokenTurn(), fauxAssistantMessage("done b")]);
    const outcome = await runBenchmark(t.deps, suite([task(t.repo, t.first, { checks: [] })], {
      configs: [{ name: "tok", model: "faux/a", thinking: "off", maxTokens: 500 }, { name: "ok", model: "faux/b", thinking: "off" }],
      limits: { ...limits, maxCostUsd: 5 },
    }), []);
    assert.equal(outcome.status, "done");
    assert.deepEqual(outcome.trials.map((tr) => [tr.config, tr.status]), [["tok", "config_budget"], ["ok", "done"]]);
    assert.match(outcome.trials[0]!.error!, /token budget 500 reached/);
  } finally { await rm(t.root, { recursive: true, force: true }); }
});

test("a response that reaches both the suite budget and the config cap stops the run", vm, async () => {
  const s = await setup(0.4);
  try {
    s.faux.setResponses([writes(), writes()]);
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first, { checks: [] })], {
      configs: [{ name: "capped", model: "faux/a", thinking: "off", maxTokens: 1 }, { name: "free", model: "faux/b", thinking: "off" }],
      limits: { ...limits, maxCostUsd: 0.4 },
    }), []);
    assert.equal(outcome.status, "budget", outcome.error);
    assert.deepEqual(outcome.trials.map((tr) => tr.status), ["budget"]);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("deps.report runs in finally when usage > 0 even if an error occurred during session.prompt", vm, async () => {
  const s = await setup(0.05);
  try {
    s.faux.setResponses([writes(), async () => { throw new Error("provider boom"); }]);
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first, { checks: [] })], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] }), []);
    assert.equal(outcome.trials[0]!.status, "error");
    assert.equal(s.reported.length, 1);
    assert.equal(s.reported[0]!.model, "faux/a");
    assert.ok(s.reported[0]!.cost > 0);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("preflight refuses an extension that is in no package of its own, which would show the sandbox the directory around it", async () => {
  const s = await setup();
  try {
    const bare = join(s.root, "bare.ts");
    await writeFile(bare, "export default () => {};\n");
    const home = process.env.HOME;
    process.env.HOME = s.root;
    try { await assert.rejects(preflight(s.runtime, suite([task(s.repo, s.first)], { configs: [{ name: "sw", model: "faux/a", thinking: "off", mode: "swarm", extensions: [bare] }] }), []), /config sw: .*bare\.ts is in no package of its own/); }
    finally { process.env.HOME = home; }
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("preflight validates verifierModel and extension paths for non-solo modes", async () => {
  const s = await setup();
  try {
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first)], {
      configs: [{ name: "v", model: "faux/a", thinking: "off", mode: "swarm_verified", extensions: [join(s.root, "missing-ext.ts")], verifierModel: "nope/v" }],
    }), []);
    assert.equal(outcome.status, "failed");
    assert.match(outcome.error!, /verifier of config v model nope\/v is not known/);
    assert.match(outcome.error!, /extension .*missing-ext\.ts does not exist/);
    assert.equal(s.faux.state.callCount, 0);
  } finally { await rm(s.root, { recursive: true, force: true }); }
});

test("resolveExtensions prefers explicit config, then env, then Pi-installed packages, then sibling fallback", async () => {
  const root = await mkdtemp(join(tmpdir(), "evals-resolve-"));
  try {
    const emptyDir = join(root, "empty");
    const agentDir = join(root, "agent");
    const installedPkg = join(root, "installed-swarm");
    const siblingRoot = join(root, "siblings");
    const siblingTeamwork = join(siblingRoot, "pi-teamwork");
    await Promise.all([mkdir(emptyDir), mkdir(agentDir), mkdir(installedPkg), mkdir(siblingTeamwork, { recursive: true })]);
    const installedEntry = join(installedPkg, "index.ts");
    const siblingEntry = join(siblingTeamwork, "index.ts");
    await writeFile(join(installedPkg, "package.json"), JSON.stringify({ name: "pi-swarm", pi: { extensions: ["./index.ts"] } }));
    await writeFile(installedEntry, "export default () => {};\n");
    await writeFile(siblingEntry, "export default () => {};\n");
    await writeFile(join(agentDir, "settings.json"), JSON.stringify({ packages: [installedPkg] }));

    assert.deepEqual(await resolveExtensions({ name: "s", model: "faux/a", thinking: "off", mode: "solo" }, { agentDir, siblingRoot }), []);
    assert.deepEqual(await resolveExtensions({ name: "x", model: "faux/a", thinking: "off", mode: "swarm", extensions: ["/custom/ext.ts"] }, { env: { PI_EVALS_SWARM_EXTENSION: "/env/ext.ts" }, agentDir, siblingRoot }), ["/custom/ext.ts"]);
    assert.deepEqual(await resolveExtensions({ name: "e", model: "faux/a", thinking: "off", mode: "teamwork" }, { env: { PI_EVALS_TEAMWORK_EXTENSION: "/env/teamwork.ts" }, agentDir, siblingRoot }), ["/env/teamwork.ts"]);
    assert.deepEqual(await resolveExtensions({ name: "p", model: "faux/a", thinking: "off", mode: "swarm" }, { env: {}, agentDir, siblingRoot }), [installedEntry]);
    assert.deepEqual(await resolveExtensions({ name: "f", model: "faux/a", thinking: "off", mode: "teamwork" }, { env: {}, agentDir: emptyDir, siblingRoot }), [siblingEntry]);
    assert.deepEqual(await resolveExtensions({ name: "m", model: "faux/a", thinking: "off", mode: "swarm" }, { env: {}, agentDir: emptyDir, siblingRoot: emptyDir }), []);
  } finally { await rm(root, { recursive: true, force: true }); }
});

test("preflight reports a clear error when auto-discovered extension is missing everywhere", async () => {
  const s = await setup();
  const emptyDir = await mkdtemp(join(tmpdir(), "evals-empty-"));
  const runner = process.env.GONDOLIN_KRUN_RUNNER;
  const prevSwarmEnv = process.env.PI_EVALS_SWARM_EXTENSION;
  process.env.GONDOLIN_KRUN_RUNNER = "/nonexistent/gondolin-krun-runner";
  delete process.env.PI_EVALS_SWARM_EXTENSION;
  try {
    await assert.rejects(
      preflight(s.runtime, suite([task(s.repo, s.first)], { configs: [{ name: "sw", model: "faux/a", thinking: "off", mode: "swarm" }] }), [], undefined, { agentDir: emptyDir, siblingRoot: emptyDir }),
      /could not locate pi-swarm; install it in Pi, set config\.extensions, or set PI_EVALS_SWARM_EXTENSION/,
    );
    await assert.rejects(
      preflight(s.runtime, suite([task(s.repo, s.first)], { configs: [{ name: "empty", model: "faux/a", thinking: "off", mode: "swarm", extensions: [] }] }), [], undefined, { agentDir: emptyDir, siblingRoot: emptyDir }),
      /mode swarm requires at least one extension/,
    );
  } finally {
    if (runner === undefined) delete process.env.GONDOLIN_KRUN_RUNNER; else process.env.GONDOLIN_KRUN_RUNNER = runner;
    if (prevSwarmEnv === undefined) delete process.env.PI_EVALS_SWARM_EXTENSION; else process.env.PI_EVALS_SWARM_EXTENSION = prevSwarmEnv;
    await rm(emptyDir, { recursive: true, force: true });
    await rm(s.root, { recursive: true, force: true });
  }
});

test("guest mounts require a package and exclude the Pi agent config directory", async (t) => {
  const { packageMount } = await import("./guest-session.ts");
  const { realpath } = await import("node:fs/promises");
  const root = await realpath(await mkdtemp(join(tmpdir(), "evals-mount-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const agent = join(root, "agent");
  await mkdir(agent);
  const entry = join(agent, "swarm.ts");
  await writeFile(entry, "export default () => {};");
  await writeFile(join(agent, "auth.json"), "{}");
  assert.throws(() => packageMount(entry, "/extension"), /no package of its own/);
  const env = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agent;
  t.after(() => { if (env === undefined) delete process.env.PI_CODING_AGENT_DIR; else process.env.PI_CODING_AGENT_DIR = env; });
  await writeFile(join(agent, "package.json"), "{}");
  assert.throws(() => packageMount(entry, "/extension"), /sandbox would see/);
  for (const base of ["node_modules", "git"]) {
    const pkg = join(agent, base, "extension");
    await mkdir(pkg, { recursive: true });
    await writeFile(join(pkg, "package.json"), '{"name":"extension"}');
    await writeFile(join(pkg, "index.ts"), "export default () => {};");
    assert.deepEqual(Object.values(packageMount(join(pkg, "index.ts"), "/extension").mounts), [base === "git" ? pkg : join(agent, base)]);
  }
});

test("preflight rejects trial and judge models whose adapters omit the output cap", async (t) => {
  const { Sandbox } = await import("@minhtri2710/pi-durable-shared/sandbox");
  t.mock.method(Sandbox.prototype, "run", async () => ({ code: 0, output: "git", timedOut: false }));
  const s = await setup();
  t.after(() => rm(s.root, { recursive: true, force: true }));
  const model = { ...s.faux.models[0]!, provider: "openai", api: "openai-responses", baseUrl: "https://api.openai.com/v1" };
  const judgeModel = { ...model, id: "judge", api: "openai-codex-responses", compat: { supportsMaxOutputTokens: false } };
  t.mock.method(s.runtime, "getModel", (_provider: string, id: string) => id === "judge" ? judgeModel : model);
  t.mock.method(s.runtime, "checkAuth", async () => ({ type: "api_key" }));
  t.mock.method(s.runtime, "getAuth", async () => ({ auth: { apiKey: "fake-chatgpt-token" } }));
  const spec = suite([task(s.repo, s.first)], { configs: [{ name: "chat", model: "openai/a", thinking: "off" }] });
  const scorers = [{ name: "q", description: "d", rubric: "r", judge: "openai/judge" }];
  await assert.rejects(preflight(s.runtime, spec, scorers), /config chat model openai\/a.*output cap[\s\S]*judge of q model openai\/judge.*output cap/);
});

test("cancelling during the final judge call keeps the trial and cancels the run", async (t) => {
  const { Sandbox } = await import("@minhtri2710/pi-durable-shared/sandbox");
  t.mock.method(Sandbox.prototype, "run", async () => ({ code: 0, output: "", timedOut: false }));
  const s = await setup();
  t.after(() => rm(s.root, { recursive: true, force: true }));
  const stop = new AbortController();
  t.mock.method(s.runtime, "complete", async () => { stop.abort(); throw new Error("judge aborted"); });
  s.faux.setResponses([fauxAssistantMessage("done")]);
  const spec = suite([task(s.repo, s.first, { checks: [] })], { configs: [{ name: "a", model: "faux/a", thinking: "off" }] });
  const scorer: Scorer = { name: "q", description: "d", rubric: "r", judge: "faux/judge" };
  const outcome = await runBenchmark(s.deps, spec, [scorer], stop.signal);
  assert.equal(outcome.status, "cancelled");
  assert.deepEqual(outcome.trials.map((trial) => trial.status), ["done"]);
  withStore(s.data, (db) => assert.equal(db.prepare("SELECT status FROM runs WHERE id = ?").get(outcome.id)?.status, "cancelled"));
});
