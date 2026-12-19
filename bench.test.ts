import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createServer } from "node:net";
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { type AssistantMessage, calculateCost, createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { activeRuns, cancelRun, runBenchmark } from "./bench.ts";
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
const limits = { maxCostUsd: 10, maxTurns: 10, trialMinutes: 1, checkMinutes: 1, allowUnpriced: false };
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
    const first = runBenchmark(s.deps, suite([task(s.repo, s.first, { setup: ["sleep 30"] })]), []);
    for (let i = 0; i < 100 && !activeRuns().length; i++) await new Promise((resolve) => setTimeout(resolve, 20));
    await assert.rejects(runBenchmark(s.deps, suite([task(s.repo, s.first)]), []), /already running/);
    cancelRun(activeRuns()[0]!);
    await first;
  } finally { await rm(s.root, { recursive: true, force: true }); }
});
