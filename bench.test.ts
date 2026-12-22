import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { type AssistantMessage, calculateCost, createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { createExtensionRuntime, ModelRuntime, type ResourceLoader } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { activeRuns, cancelRun, preflight, resolveExtensions, runBenchmark } from "./bench.ts";
import { compareRuns, formatComparison } from "./compare.ts";
import type { Scorer, Suite, Task } from "./definitions.ts";
import { withStore } from "./store.ts";
/** Boots a Gondolin microVM, which cannot nest: skipped only inside the sandbox's guest, marked by the variable only it sets. */
const vm = { skip: process.env.PI_SANDBOX_GUEST === "1" && "boots a Gondolin microVM, which cannot nest inside the sandbox guest; runs on the host" };

/**
 * A faux provider whose every response costs `cost` dollars, so budgets can be tested, and a "metered" model ($100 per
 * million tokens) that bills the estimated input and its whole output cap, the most a request may cost, recording each cap.
 */
async function setup(cost = 0.01) {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "a", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, { id: "b", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, { id: "judge", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, { id: "metered", cost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 } }] });
  const caps: number[] = [];
  const priced = (model: any, context: any, options: any, message: AssistantMessage): AssistantMessage => {
    if (model.id !== "metered") return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: cost } } };
    caps.push(options.maxTokens);
    const usage = { input: estimateContextTokens(context).tokens, output: options.maxTokens, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    calculateCost(model, usage);
    return { ...message, usage };
  };
  const streamSimple: typeof faux.provider.streamSimple = (model, context, options) => {
    const inner = faux.provider.streamSimple(model, context, options), outer = createAssistantMessageEventStream();
    void (async () => { for await (const event of inner) outer.push(event.type === "done" ? { ...event, message: priced(model, context, options, event.message) } : event.type === "error" ? { ...event, error: priced(model, context, options, event.error) } : event); })();
    return outer;
  };
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(createProvider({ id: "faux", auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } }, models: faux.models, api: { stream: streamSimple, streamSimple } }));
  const root = await mkdtemp(join(tmpdir(), "evals-bench-"));
  const repo = join(root, "repo"), data = join(root, "evals"), work = join(root, "work");
  await mkdir(repo); await mkdir(work);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  git("add", "."); git("commit", "-qm", "one");
  const first = git("rev-parse", "HEAD");
  await writeFile(join(repo, "a.txt"), "two\n");
  git("commit", "-qam", "two");
  const reported: { model: string; cost: number }[] = [];
  return { faux, caps, runtime, root, repo, data, work, first, reported, deps: { dataDir: data, runtime, workRoot: work, report: (provider: string, model: string, usage: any) => reported.push({ model: `${provider}/${model}`, cost: usage.cost.total }) } };
}
const limits = { maxCostUsd: 10, maxTurns: 10, trialMinutes: 1, checkMinutes: 1, allowUnpriced: false, allowHostWorkers: true };
const task = (repo: string, commit: string, extra: Partial<Task> = {}): Task => ({ name: "t1", repo, commit, prompt: "make out.txt", setup: [], checks: ["test -f out.txt", "grep -qx one a.txt"], tools: ["read", "write"], network: false, ...extra });
const suite = (tasks: Task[], extra: Partial<Suite> = {}): Suite => ({ name: "s", description: "", tasks, configs: [{ name: "a", model: "faux/a", thinking: "off" }, { name: "b", model: "faux/b", thinking: "off" }], repetitions: 1, scorers: [], limits, ...extra });
const writes = () => fauxAssistantMessage([fauxToolCall("write", { path: "out.txt", content: "x" })], { stopReason: "toolUse" });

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

test("a judge request the budget cannot cover is not sent", vm, async () => {
  const s = await setup(0.01);
  try {
    s.faux.setResponses([fauxAssistantMessage("done"), fauxAssistantMessage('{"score": 8, "rationale": "ok", "findings": []}')]);
    const scorer: Scorer = { name: "q", description: "d", rubric: "r".repeat(20_000), judge: "faux/metered" };
    const outcome = await runBenchmark(s.deps, suite([task(s.repo, s.first)], { configs: [{ name: "a", model: "faux/a", thinking: "off" }], limits: { ...limits, maxCostUsd: 0.5 } }), [scorer]);
    assert.equal(s.faux.state.callCount, 1, "only the trial's request was sent");
    assert.equal(Number(outcome.spentUsd.toFixed(2)), 0.01);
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
    for (let i = 0; i < 500 && !(await started()); i++) await new Promise((resolve) => setTimeout(resolve, 20));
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
    assert.deepEqual(outcome.trials.map((t) => [t.config, t.status]), [["capped", "budget"], ["free", "done"]]);
    assert.match(outcome.trials[0]!.error!, /budget: .*remaining \$0\.0000|cost budget \$0\.35 reached/);
    assert.equal(s.reported.length, 2, "usage is reported even for budget-stopped trial");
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
    assert.deepEqual(outcome.trials.map((tr) => [tr.config, tr.status]), [["tok", "budget"], ["ok", "done"]]);
    assert.match(outcome.trials[0]!.error!, /token budget 500 reached/);
  } finally { await rm(t.root, { recursive: true, force: true }); }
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

test("preflight refuses teamwork and swarm configs, whose workers are not sandboxed, unless the suite allows them", async () => {
  const s = await setup();
  try {
    const check = (allowHostWorkers: boolean) => preflight(s.runtime, suite([task(s.repo, "0".repeat(40))], { configs: [{ name: "sw", model: "faux/a", thinking: "off", mode: "swarm", extensions: [join(s.repo, "a.txt")] }], limits: { ...limits, allowHostWorkers } }), []).then(() => "", (error) => String(error));
    assert.match(await check(false), /config sw: the workers of mode swarm run on this computer without a sandbox \(set limits\.allowHostWorkers: true/);
    assert.doesNotMatch(await check(true), /without a sandbox/);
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

test("non-solo mode loads extension tools via loadResourceLoader, collects worker metrics/usage without double-counting, and stores mode/metrics", vm, async () => {
  const s = await setup(0.01);
  try {
    let sawAppendPrompt = false;
    const extLoader = (): ResourceLoader => {
      const extRuntime = createExtensionRuntime();
      const toolDef = {
        name: "swarm_stub",
        label: "swarm_stub",
        description: "stub swarm tool",
        parameters: Type.Object({}),
        execute: async (_id: string, _params: unknown, _signal: unknown, _onUpdate: unknown, ctx: any) => {
          const sessionDir = ctx.sessionManager.getSessionDir();
          const sessionId = ctx.sessionManager.getSessionId();
          const hash = createHash("sha256").update(sessionId).digest("hex").slice(0, 24);
          // A worker's own request, which reaches the model through the session's registry, as durable workers do.
          await ctx.modelRegistry.streamSimple(ctx.modelRegistry.find("faux", "b"), { messages: [{ role: "user", content: "work", timestamp: 0 }] }).result();
          // Write a worker usage entry and a durable swarm board SQLite file.
          await writeFile(join(sessionDir, "worker-usage.jsonl"), JSON.stringify({
            type: "usage",
            id: "wu1",
            timestamp: "2026-01-01T00:00:01Z",
            kind: "swarm",
            usage: { input: 200, output: 100, cacheRead: 0, cacheWrite: 0, totalTokens: 300, cost: { total: 0.25 } },
          }) + "\n");
          const db = new DatabaseSync(join(sessionDir, `pi-swarm-${hash}.sqlite`));
          db.exec("CREATE TABLE documents (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, retired_at INTEGER); CREATE TABLE document_revisions (document_id INTEGER NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL, version INTEGER NOT NULL, content TEXT NOT NULL);");
          db.prepare("INSERT INTO documents VALUES (1, 'swarm.state', NULL)").run();
          db.prepare("INSERT INTO document_revisions VALUES (1, 1, 'base', 1, ?)").run(JSON.stringify({
            workers: [{ name: "w1", owns: ["a.txt"] }],
            messages: [
              { seq: 1, workerId: "w1", text: "@w2 please check", mentions: ["w2"], timestamp: "2026-01-01T00:00:00.000Z" },
              { seq: 2, workerId: "w2", text: "@w1 [fix] done", mentions: ["w1"], timestamp: "2026-01-01T00:00:02.000Z" },
            ],
          }));
          db.close();
          return { content: [{ type: "text" as const, text: "swarm ok" }], details: {} };
        },
      };
      return {
        getExtensions: () => ({
          extensions: [{
            path: "/stub/swarm.ts",
            resolvedPath: "/stub/swarm.ts",
            sourceInfo: { path: "/stub/swarm.ts", source: "local", scope: "user", origin: "top-level" },
            handlers: new Map(),
            tools: new Map([["swarm_stub", { definition: toolDef, sourceInfo: { path: "/stub/swarm.ts", source: "local", scope: "user", origin: "top-level" } }]]),
            messageRenderers: new Map(),
            commands: new Map(),
            flags: new Map(),
            shortcuts: new Map(),
          }],
          errors: [],
          runtime: extRuntime,
        }),
        getSkills: () => ({ skills: [], diagnostics: [] }),
        getPrompts: () => ({ prompts: [], diagnostics: [] }),
        getThemes: () => ({ themes: [], diagnostics: [] }),
        getAgentsFiles: () => ({ agentsFiles: [] }),
        getSystemPrompt: () => undefined,
        getSystemPromptSource: () => undefined,
        getAppendSystemPrompt: () => { sawAppendPrompt = true; return ["swarm mode"]; },
        getAppendSystemPromptSources: () => [],
        extendResources: () => {},
        reload: async () => {},
      } as unknown as ResourceLoader;
    };

    s.faux.setResponses([
      fauxAssistantMessage([fauxToolCall("swarm_stub", {})], { stopReason: "toolUse" }),
      fauxAssistantMessage("worker answer"),
      writes(),
      fauxAssistantMessage("done"),
    ]);
    const outcome = await runBenchmark(
      { ...s.deps, loadResourceLoader: extLoader },
      suite([task(s.repo, s.first)], {
        configs: [{ name: "d-swarm", model: "faux/a", thinking: "off", mode: "swarm" }],
      }),
      [],
    );
    assert.equal(outcome.status, "done", outcome.error);
    assert.equal(sawAppendPrompt, true);
    assert.equal(outcome.trials[0]!.status, "passed");
    // 3 coordinator turns and 1 worker request at $0.01, counted as they are made; the session file's record adds nothing.
    assert.equal(Number(outcome.spentUsd.toFixed(4)), 0.04);
    assert.equal(Number(outcome.trials[0]!.costUsd.toFixed(4)), 0.04);
    assert.deepEqual(s.reported.map((item) => [item.model, Number(item.cost.toFixed(4))]), [["faux/a", 0.03], ["faux/b", 0.01]]);
    assert.equal(outcome.trials[0]!.mode, "swarm");
    assert.equal(outcome.trials[0]!.metrics?.workerTokens, 300);
    assert.equal(outcome.trials[0]!.metrics?.workerCostUsd, 0.25);
    assert.equal(outcome.trials[0]!.metrics?.fixRounds, 1);
    assert.equal(outcome.trials[0]!.metrics?.usefulHandoffs, 1);
    assert.equal(outcome.trials[0]!.metrics?.idleMs, 2000);
    assert.equal(outcome.trials[0]!.metrics?.falseCompletion, false);
    assert.ok(typeof outcome.trials[0]!.metrics?.timeToVerifiedMs === "number");
    withStore(s.data, (db) => {
      const [group] = compareRuns(db, [outcome.id]);
      assert.equal(group!.mode, "swarm");
      assert.equal(group!.meanFixRounds, 1);
      assert.equal(group!.meanUsefulHandoffs, 1);
      assert.equal(group!.meanIdleMs, 2000);
      assert.match(formatComparison([group!]), /metrics: false-done 0 \(0%\).*fix 1\.0 · handoffs 1\.0.*idle 2\.0s/);
    });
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
