import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { ModelRegistry, ModelRuntime } from "@earendil-works/pi-coding-agent";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import extension, { evalsDir, periodFilter, sessionsRoot, storedSession } from "./index.ts";
import { visibleWidth } from "@earendil-works/pi-tui";
import { activeRuns } from "./bench.ts";
import { withStore } from "./store.ts";
/** Boots a Gondolin microVM, which cannot nest: skipped only inside the sandbox's guest, marked by the variable only it sets. */
const vm = { skip: process.env.PI_SANDBOX_GUEST === "1" && "boots a Gondolin microVM, which cannot nest inside the sandbox guest; runs on the host" };

const NOW = Date.parse("2026-12-14T00:00:00Z");
test("periodFilter reads 24h, 7d, 4w and all, and refuses anything else", () => {
  assert.equal(periodFilter("24h", undefined, NOW).sinceMs, NOW - 86_400_000);
  assert.equal(periodFilter(undefined, undefined, NOW).sinceMs, NOW - 30 * 86_400_000);
  assert.equal(periodFilter("4w", "repo", NOW).project, "repo");
  assert.equal(periodFilter("all", undefined, NOW).sinceMs, undefined);
  assert.throws(() => periodFilter("yesterday", undefined), /period must look like/);
});

/** Loads the extension against a temporary agent dir with a faux model registered in a real ModelRegistry. */
async function load(options: { hasUI: boolean; confirm?: boolean }) {
  const agentDir = await mkdtemp(join(tmpdir(), "evals-ext-"));
  process.env.PI_CODING_AGENT_DIR = agentDir;
  const faux = fauxProvider({ provider: "faux", models: [{ id: "m", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }] });
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(faux.provider);
  const registry = new ModelRegistry(runtime);
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, handlers: Record<string, any> = {}, usage: any[] = [], confirms: string[] = [], notes: string[] = [];
  const pi = { registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, on: (event: string, handler: any) => { handlers[event] = handler; }, appendUsage: (record: any) => usage.push(record), getSettings: () => ({}) } as any;
  extension(pi);
  const branch = [{ role: "user", content: "fix the bug" }, { role: "assistant", content: [{ type: "text", text: "fixed" }] }];
  const ctx = { hasUI: options.hasUI, cwd: agentDir, model: faux.getModel(), modelRegistry: registry, sessionManager: { getSessionId: () => "current", getSessionDir: () => "", getSessionFile: () => undefined as string | undefined, buildSessionProjection: () => ({ messages: branch }) }, ui: { confirm: async (title: string) => { confirms.push(title); return options.confirm ?? true; }, notify: (text: string) => notes.push(text), setStatus: () => {} } } as any;
  return { agentDir, faux, pi, tools, commands, handlers, usage, confirms, notes, ctx, done: () => rm(agentDir, { recursive: true, force: true }) };
}

test("all five tools share the deferred eval namespace; read-only ones say so", async () => {
  const e = await load({ hasUI: true });
  try {
    assert.deepEqual(Object.keys(e.tools).sort(), ["eval_benchmark", "eval_cancel", "eval_compare", "eval_read", "eval_score"]);
    for (const tool of Object.values(e.tools)) assert.deepEqual([tool.exposure, tool.namespace.name], ["deferred", "eval"]);
    assert.equal(e.tools.eval_read.annotations.readOnlyHint, true);
    assert.equal(e.tools.eval_compare.annotations.readOnlyHint, true);
    assert.equal(evalsDir(), join(e.agentDir, "evals"), "data lives under the agent dir");
  } finally { await e.done(); }
});

test("dashboard command scopes the snapshot and navigates layer, latency and skill detail at terminal widths", async () => {
  const e = await load({ hasUI: true });
  try {
    const sessions = join(e.agentDir, "sessions"), timestamp = "2026-12-02T00:00:00Z";
    await mkdir(sessions);
    const entries = [
      { type: "session", id: "s", cwd: "/Work/測試 project", timestamp },
      { type: "message", id: "a", timestamp, message: { role: "assistant", provider: "p", model: "m", content: [{ type: "toolCall", id: "c", name: "codemode" }], usage: { input: 10 } } },
      { type: "message", id: "b", timestamp, message: { role: "toolResult", toolCallId: "c", toolName: "codemode", isError: false, details: { calls: [{ id: "c/1", name: "read", status: "error", durationMs: 23 }] } } },
      { type: "custom_message", id: "d", timestamp, customType: "skill-autoload", details: { skill: "testing" } },
    ];
    await writeFile(join(sessions, "demo.jsonl"), entries.map(x => JSON.stringify(x)).join("\n") + "\n");
    e.ctx.mode = "tui";
    const notices: string[] = [];
    e.ctx.ui.notify = (msg: string) => notices.push(msg);
    let screen: any, closed = false;
    e.ctx.ui.custom = (factory: Function) => {
      screen = factory({ terminal: { rows: 24 }, requestRender() {} }, { fg: (_: string, s: string) => s, bg: (_: string, s: string) => s, bold: (s: string) => s }, { matches: (d: string, key: string) => key === "tui.select." + d }, () => { closed = true; });
    };
    const show = () => screen.render(100).join("\n");
    await e.commands.evals.handler("dashboard all 測試 project", e.ctx);
    assert.deepEqual(notices, []);
    assert.match(show(), /p\/m/);
    const tab = () => screen.handleInput("\t");
    tab(); tab();
    assert.match(show(), /nested · read/);
    assert.match(show(), /23\/23 ms/);
    screen.handleInput("down");
    assert.match(show(), /direct · codemode · 1 ok/);
    for (const width of [1, 12, 36, 79, 120]) assert.ok(screen.render(width).every((line: string) => visibleWidth(line) <= width));
    tab(); tab(); tab(); tab();
    assert.match(show(), /testing · autoload/);
    screen.handleInput("cancel");
    assert.equal(closed, true);
    await e.commands.evals.handler("dashboard all unmatched", e.ctx);
    assert.match(show(), /0 sessions/);
    assert.doesNotMatch(show(), /p\/m/);
  } finally { await e.done(); }
});

test("eval_score asks first, records the verdict and its usage; without a UI it refuses before any call", async () => {
  const e = await load({ hasUI: true });
  try {
    await mkdir(join(evalsDir(), "scorers"), { recursive: true });
    await writeFile(join(evalsDir(), "scorers", "correctness.md"), "---\ndescription: Did it work\n---\nScore whether the fix is verified.\n");
    e.faux.setResponses([fauxAssistantMessage('{"score": 6, "rationale": "claimed, not verified", "findings": ["no test run"]}')]);
    const result = await e.tools.eval_score.execute("t", { scorers: ["correctness"] }, undefined, undefined, e.ctx);
    assert.match(result.content[0].text, /correctness: 6\/10 · claimed, not verified\n {2}- no test run/);
    assert.equal(e.confirms.length, 1);
    assert.deepEqual(e.usage.map((record) => [record.kind, record.provider, record.model]), [["eval-judge", "faux", "m"]]);
    e.faux.setResponses([fauxAssistantMessage("I would say seven.")]);
    await assert.rejects(e.tools.eval_score.execute("t", { scorers: ["correctness"] }, undefined, undefined, e.ctx), /JSON object/);
    assert.equal(e.usage.length, 2, "an answer that is no verdict was still paid for");
    const read = await e.tools.eval_read.execute("t", { view: "scores", id: "session:current" }, undefined, undefined, e.ctx);
    assert.match(read.content[0].text, /session:current · correctness 6\/10 by faux\/m/);
    await assert.rejects(e.tools.eval_score.execute("t", { scorers: ["nope"] }, undefined, undefined, e.ctx), /no scorer nope/);
  } finally { await e.done(); }
  const headless = await load({ hasUI: false });
  try {
    await mkdir(join(evalsDir(), "scorers"), { recursive: true });
    await writeFile(join(evalsDir(), "scorers", "q.md"), "---\ndescription: d\n---\nr\n");
    await assert.rejects(headless.tools.eval_score.execute("t", { scorers: ["q"] }, undefined, undefined, headless.ctx), /approval/);
    assert.equal(headless.faux.state.callCount, 0);
  } finally { await headless.done(); }
});

test("a declined benchmark spends nothing; an approved one runs through the session's providers and reports usage", vm, async () => {
  const e = await load({ hasUI: true, confirm: false });
  const repo = join(e.agentDir, "repo");
  try {
    await mkdir(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q"); await writeFile(join(repo, "a"), "a"); git("add", "."); git("commit", "-qm", "init");
    const sha = git("rev-parse", "HEAD");
    await mkdir(join(evalsDir(), "suites", "s", "tasks"), { recursive: true });
    await writeFile(join(evalsDir(), "suites", "s", "suite.yaml"), "configs: [{ name: a, model: faux/m, thinking: off }]\nlimits: { maxCostUsd: 1 }\n");
    await writeFile(join(evalsDir(), "suites", "s", "tasks", "t.yaml"), `repo: ${repo}\ncommit: ${sha}\nprompt: write out\nchecks: [test -f out]\ntools: [write]\n`);
    await assert.rejects(e.tools.eval_benchmark.execute("t", { suite: "s" }, undefined, undefined, e.ctx), /declined/);
    assert.equal(e.faux.state.callCount, 0);
    e.ctx.ui.confirm = async () => true;
    e.faux.setResponses([fauxAssistantMessage([fauxToolCall("write", { path: "out", content: "x" })], { stopReason: "toolUse" }), fauxAssistantMessage("done")]);
    const result = await e.tools.eval_benchmark.execute("t", { suite: "s" }, undefined, undefined, e.ctx);
    assert.match(result.content[0].text, /· done · .* passed 1/);
    assert.deepEqual(e.usage.map((record) => record.kind), ["eval-benchmark"]);
    const runs = await e.tools.eval_read.execute("t", { view: "runs" }, undefined, undefined, e.ctx);
    assert.match(runs.content[0].text, /· s · done · 1 trials/);
    const suites = await e.tools.eval_read.execute("t", { view: "suites" }, undefined, undefined, e.ctx);
    assert.match(suites.content[0].text, /^s: 1 tasks × 1 configs × 1 reps · budget \$1/);
  } finally { await e.done(); }
});

test("a session file is read without being rewritten", async () => {
  const dir = await mkdtemp(join(tmpdir(), "evals-sess-"));
  try {
    const file = join(dir, "s.jsonl");
    const source = [JSON.stringify({ type: "session", version: 1, id: "old", timestamp: "2026-01-01T00:00:00Z", cwd: dir }), JSON.stringify({ type: "message", timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "hi", timestamp: 1 } })].join("\n") + "\n";
    await writeFile(file, source);
    const stored = await storedSession(file);
    assert.equal(stored.id, "old");
    assert.equal(stored.messages.length, 1, "a version 1 session is migrated in memory");
    assert.equal(execFileSync("cat", [file], { encoding: "utf8" }), source);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

/** A suite `s` of one trial whose model answers only when `release` is called or its request is aborted; `asked` resolves once it is asked. */
async function waitingSuite(e: Awaited<ReturnType<typeof load>>) {
  const repo = join(e.agentDir, "repo");
  await mkdir(repo);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q"); await writeFile(join(repo, "a"), "a"); git("add", "."); git("commit", "-qm", "init");
  await mkdir(join(evalsDir(), "suites", "s", "tasks"), { recursive: true });
  await writeFile(join(evalsDir(), "suites", "s", "suite.yaml"), "configs: [{ name: a, model: faux/m }]\nlimits: { maxCostUsd: 1 }\n");
  await writeFile(join(evalsDir(), "suites", "s", "tasks", "t.yaml"), `repo: ${repo}\ncommit: ${git("rev-parse", "HEAD")}\nprompt: p\n`);
  let release!: () => void, onAsked!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; }), asked = new Promise<void>((resolve) => { onAsked = resolve; });
  e.faux.setResponses([async (_context: any, options: any) => { onAsked(); options?.signal?.addEventListener("abort", release); await released; return fauxAssistantMessage("done"); }]);
  return { asked, release };
}
const until = async (what: () => boolean) => { while (!what()) await new Promise((resolve) => setTimeout(resolve, 20)); };

test("a benchmark a /reload outlived records its usage and result through the instance that replaced the old one", vm, async () => {
  const e = await load({ hasUI: true });
  try {
    const s = await waitingSuite(e);
    await e.commands.evals.handler("benchmark s", e.ctx);
    await s.asked;
    await e.handlers.session_shutdown({ reason: "reload" });
    const stale = () => { throw new Error("stale"); };
    e.pi.appendUsage = stale;
    const ui = e.ctx.ui;
    Object.defineProperty(e.ctx, "ui", { get: stale });
    s.release();
    await until(() => !activeRuns().length);
    const usage: any[] = [], notes: string[] = [];
    extension({ ...e.pi, appendUsage: (record: any) => usage.push(record) });
    await e.handlers.session_start({ reason: "reload" }, { sessionManager: e.ctx.sessionManager, ui: { ...ui, notify: (text: string) => notes.push(text) } });
    await until(() => notes.length > 0);
    assert.deepEqual(usage.map((record) => record.kind), ["eval-benchmark"]);
    assert.match(notes[0]!, /· done ·/);
  } finally { await e.done(); }
});

test("a /reload that turned the extension off cancels its benchmark after the grace; one that kept it does not", vm, async (t) => {
  for (const kept of [true, false]) {
    const e = await load({ hasUI: true });
    try {
      const model = await waitingSuite(e);
      await e.commands.evals.handler("benchmark s", e.ctx);
      await model.asked;
      t.mock.timers.enable({ apis: ["setTimeout"] });
      await e.handlers.session_shutdown({ reason: "reload" });
      if (kept) await e.handlers.session_start({ reason: "reload" }, e.ctx);
      t.mock.timers.tick(RELOAD_GRACE_MS);
      t.mock.timers.reset();
      // A cancel comes first, so the answer released here does not count.
      model.release();
      await until(() => !activeRuns().length);
      assert.equal(withStore(evalsDir(), (db) => db.prepare("SELECT status FROM runs").get()?.status), kept ? "done" : "cancelled");
    } finally { await e.done(); }
  }
});

test("/evals benchmark returns once the run is approved, so /evals cancel can stop it", vm, async () => {
  const e = await load({ hasUI: true });
  try {
    const s = await waitingSuite(e);
    await e.commands.evals.handler("benchmark s", e.ctx);
    await s.asked;
    await e.commands.evals.handler("cancel", e.ctx);
    await until(() => e.notes.length === 3);
    assert.match(e.notes[1]!, /^Cancelling run-/);
    assert.match(e.notes[2]!, /· cancelled ·/);
  } finally { await e.done(); }
});

test("session_shutdown cancels a running benchmark except on reload", vm, async () => {
  const e = await load({ hasUI: true });
  const repo = join(e.agentDir, "repo");
  try {
    await mkdir(repo);
    const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
    git("init", "-q"); await writeFile(join(repo, "a"), "a"); git("add", "."); git("commit", "-qm", "init");
    await mkdir(join(evalsDir(), "suites", "s", "tasks"), { recursive: true });
    await writeFile(join(evalsDir(), "suites", "s", "suite.yaml"), "configs: [{ name: a, model: faux/m }]\nlimits: { maxCostUsd: 1 }\n");
    await writeFile(join(evalsDir(), "suites", "s", "tasks", "t.yaml"), `repo: ${repo}\ncommit: ${git("rev-parse", "HEAD")}\nprompt: p\nsetup: [sleep 30]\n`);
    // The tool forwards the run's first progress line, its first act once it is active; preflight and approval come before it.
    let started!: () => void;
    const running = new Promise<void>((resolve) => { started = resolve; });
    const run = e.tools.eval_benchmark.execute("t", { suite: "s" }, undefined, started, e.ctx);
    await running;
    await e.handlers.session_shutdown({ reason: "reload" });
    assert.equal(activeRuns().length, 1, "a reload keeps the run");
    await e.handlers.session_shutdown({ reason: "quit" });
    assert.equal(withStore(evalsDir(), (db) => db.prepare("SELECT status FROM runs").get()?.status), "cancelled", "Pi exits once the handler returns, so the run is stored by then");
    assert.match((await run).content[0].text, /· cancelled ·/);
    assert.deepEqual(activeRuns(), []);
  } finally { await e.done(); }
});

test("eval_score resolves a unique session id prefix and rejects an ambiguous one", async () => {
  const e = await load({ hasUI: true });
  try {
    const sessionsDir = join(e.agentDir, "sessions", "proj");
    await mkdir(sessionsDir, { recursive: true });
    await mkdir(join(evalsDir(), "scorers"), { recursive: true });
    await writeFile(join(evalsDir(), "scorers", "q.md"), "---\ndescription: d\n---\nr\n");
    const makeSession = (id: string) => [
      JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00Z", cwd: e.agentDir }),
      JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: "2026-01-01T00:00:01Z", message: { role: "user", content: "hi", timestamp: 1 } }),
    ].join("\n") + "\n";
    await writeFile(join(sessionsDir, "a.jsonl"), makeSession("abcd1111-0000-0000-0000-000000000001"));
    await writeFile(join(sessionsDir, "b.jsonl"), makeSession("abcd2222-0000-0000-0000-000000000002"));
    e.faux.setResponses([fauxAssistantMessage('{"score": 8, "rationale": "ok", "findings": []}')]);
    const res = await e.tools.eval_score.execute("t", { scorers: ["q"], session: "abcd1111" }, undefined, undefined, e.ctx);
    assert.match(res.content[0].text, /session:abcd1111-0000-0000-0000-000000000001/);
    await assert.rejects(e.tools.eval_score.execute("t", { scorers: ["q"], session: "abcd" }, undefined, undefined, e.ctx), /ambiguous session prefix abcd/);
  } finally { await e.done(); }
});

test("eval tool text output is capped with truncateHead", async () => {
  const e = await load({ hasUI: true });
  try {
    await mkdir(join(evalsDir(), "scorers"), { recursive: true });
    for (let i = 0; i < 400; i++) {
      const name = `s${String(i).padStart(3, "0")}`;
      await writeFile(join(evalsDir(), "scorers", `${name}.md`), `---\ndescription: ${"x".repeat(200)}\n---\nrubric\n`);
    }
    const res = await e.tools.eval_read.execute("t", { view: "scorers" }, undefined, undefined, e.ctx);
    assert.equal(res.details?.truncation?.truncated, true);
    assert.match(res.content[0].text, /\[Output truncated: showing \d+ of 400 lines/);
    assert.ok(Buffer.byteLength(res.content[0].text, "utf8") < 52 * 1024);
  } finally { await e.done(); }
});

test("the scorers view marks a judge the model registry does not know, through eval_read and /evals", async () => {
  const e = await load({ hasUI: true });
  try {
    await mkdir(join(evalsDir(), "scorers"), { recursive: true });
    for (const [name, judge] of [["gone", "judge: faux/gone\n"], ["known", "judge: faux/m\n"], ["own", ""]])
      await writeFile(join(evalsDir(), "scorers", `${name}.md`), `---\ndescription: d\n${judge}---\nr\n`);
    const expected = "gone: d · judge model faux/gone is not known\nknown: d · judge faux/m\nown: d";
    const res = await e.tools.eval_read.execute("t", { view: "scorers" }, undefined, undefined, e.ctx);
    assert.equal(res.content[0].text, expected);
    await e.commands.evals.handler("scorers", e.ctx);
    assert.deepEqual(e.notes, [expected]);
    assert.equal(e.faux.state.callCount, 0);
  } finally { await e.done(); }
});

test("scoring shows which judge is running, per scorer, and clears it after success and a judge error", async () => {
  const e = await load({ hasUI: true });
  try {
    await mkdir(join(evalsDir(), "scorers"), { recursive: true });
    for (const name of ["a", "b"]) await writeFile(join(evalsDir(), "scorers", `${name}.md`), "---\ndescription: d\n---\nr\n");
    // A benchmark running beside the score keeps its own status.
    const status = new Map([["pi-evals", "benchmark"]]), seen: [string, string | undefined][][] = [];
    e.ctx.ui.setStatus = (key: string, value: string | undefined) => { if (value === undefined) status.delete(key); else status.set(key, value); };
    const answer = (text: string) => () => { seen.push([...status]); return fauxAssistantMessage(text); };
    const verdict = '{"score": 6, "rationale": "r", "findings": []}';
    const idle = [["pi-evals", "benchmark"]];
    const during = (name: string) => [...idle, ["pi-evals-score", `judging ${name} by faux/m`]];
    e.ctx.ui.confirm = async () => { assert.deepEqual([...status], idle, "nothing before approval"); return true; };

    e.faux.setResponses([answer(verdict), answer(verdict)]);
    await e.commands.evals.handler("score a,b", e.ctx);
    assert.deepEqual(seen.splice(0), [during("a"), during("b")]);
    assert.deepEqual([...status], idle);

    e.faux.setResponses([answer("no verdict")]);
    await e.commands.evals.handler("score a", e.ctx);
    assert.deepEqual(seen.splice(0), [during("a")]);
    assert.deepEqual([...status], idle);
    assert.match(e.notes.at(-1)!, /JSON object/);

    const updates: string[] = [];
    e.faux.setResponses([answer(verdict), answer(verdict)]);
    await e.tools.eval_score.execute("t", { scorers: ["a", "b"] }, undefined, (update: any) => updates.push(update.content[0].text), e.ctx);
    assert.deepEqual(updates, ["judging a by faux/m", "judging b by faux/m"]);
  } finally { await e.done(); }
});

test("approve forwards the abort signal to ctx.ui.confirm", async () => {
  const e = await load({ hasUI: true });
  try {
    await mkdir(join(evalsDir(), "scorers"), { recursive: true });
    await writeFile(join(evalsDir(), "scorers", "q.md"), "---\ndescription: d\n---\nr\n");
    const controller = new AbortController();
    let seenSignal: AbortSignal | undefined;
    e.ctx.ui.confirm = async (_title: string, _body: string, opts?: { signal?: AbortSignal }) => {
      seenSignal = opts?.signal;
      controller.abort(new Error("cancelled by caller"));
      return false;
    };
    await assert.rejects(e.tools.eval_score.execute("t", { scorers: ["q"] }, controller.signal, undefined, e.ctx), /cancelled by caller/);
    assert.equal(seenSignal, controller.signal);
    assert.equal(e.faux.state.callCount, 0);
  } finally { await e.done(); }
});

test("the views also read the folder the current session is stored in, as with --session-dir", async () => {
  const e = await load({ hasUI: true });
  try {
    const sessions = join(e.agentDir, "sessions", "--work--"), custom = join(e.agentDir, "custom");
    const store = async (dir: string, id: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, id + ".jsonl"), JSON.stringify({ type: "session", id, cwd: "/work", timestamp: "2026-12-02T00:00:00Z" }) + "\n" +
        JSON.stringify({ type: "message", id, timestamp: "2026-12-02T00:00:00Z", message: { role: "assistant", provider: "p", model: "m", content: [], usage: { input: 10 } } }) + "\n");
    };
    await store(sessions, "usual000");
    await store(custom, "custom00");
    // Pi keeps a session folder flat: what lies deeper in a folder given on the command line is none of its sessions.
    await store(join(custom, "deeper"), "deeper00");
    const seen = async (dir: string) => {
      e.ctx.sessionManager.getSessionDir = () => dir;
      await e.handlers.session_start({ reason: "startup" }, e.ctx);
      const text = (await e.tools.eval_read.execute("t", { view: "sessions", period: "all" }, undefined, undefined, e.ctx)).content[0].text;
      return ["usual000", "custom00", "deeper00"].filter((id) => text.includes(id));
    };
    assert.deepEqual(await seen(custom), ["usual000", "custom00"]);
    assert.deepEqual(await seen(sessions), ["usual000"], "a session in its usual place adds no folder");
  } finally { await e.done(); }
});

test("the views read a current session opened from another folder, and no other file there", async () => {
  const e = await load({ hasUI: true });
  try {
    const sessions = join(e.agentDir, "sessions", "--work--"), custom = join(e.agentDir, "custom"), elsewhere = join(e.agentDir, "elsewhere");
    const store = async (dir: string, id: string) => {
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, id + ".jsonl"), JSON.stringify({ type: "session", id, cwd: "/work", timestamp: "2026-12-02T00:00:00Z" }) + "\n" +
        JSON.stringify({ type: "message", id, timestamp: "2026-12-02T00:00:00Z", message: { role: "assistant", provider: "p", model: "m", content: [], usage: { input: 10 } } }) + "\n");
    };
    await store(sessions, "usual000");
    await store(custom, "custom00");
    await store(elsewhere, "opened00");
    await store(elsewhere, "beside00");
    const seen = async (dir: string, file: string) => {
      Object.assign(e.ctx.sessionManager, { getSessionDir: () => dir, getSessionFile: () => file });
      await e.handlers.session_start({ reason: "resume" }, e.ctx);
      const text = (await e.tools.eval_read.execute("t", { view: "sessions", period: "all" }, undefined, undefined, e.ctx)).content[0].text;
      return ["usual000", "custom00", "opened00", "beside00"].filter((id) => text.includes(id)).sort();
    };
    const opened = join(elsewhere, "opened00.jsonl");
    assert.deepEqual(await seen(sessions, opened), ["opened00", "usual000"]);
    assert.deepEqual(await seen(custom, opened), ["custom00", "opened00", "usual000"], "the folder of --session-dir stays");
    assert.deepEqual(await seen(custom, join(custom, "unwritten.jsonl")), ["custom00", "usual000"], "a new session has no file yet");
    assert.deepEqual(await seen(sessions, join(sessions, "usual000.jsonl")), ["usual000"]);
  } finally { await e.done(); }
});

/** A session file of one request, named `name` in `dir`. */
async function sessionFile(dir: string, name: string, id: string) {
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, name), JSON.stringify({ type: "session", id, cwd: "/work", timestamp: "2026-12-02T00:00:00Z" }) + "\n" +
    JSON.stringify({ type: "message", id, timestamp: "2026-12-02T00:00:00Z", message: { role: "assistant", provider: "p", model: "m", content: [], usage: { input: 10 } } }) + "\n");
  return join(dir, name);
}
/** Makes `file` the current session, reads a view and answers with the indexed session files. */
async function indexed(e: Awaited<ReturnType<typeof load>>, id: string, file: string) {
  Object.assign(e.ctx.sessionManager, { getSessionId: () => id, getSessionDir: () => join(e.agentDir, "sessions", "--work--"), getSessionFile: () => file });
  await e.handlers.session_start({ reason: "resume" }, e.ctx);
  await e.tools.eval_read.execute("t", { view: "sessions", period: "all" }, undefined, undefined, e.ctx);
  return withStore(join(e.agentDir, "evals"), (db) => (db.prepare("SELECT path FROM sessions ORDER BY path").all() as { path: string }[]).map((row) => row.path));
}

test("a current session in a folder that cannot be listed is read, with its workers' stores", async () => {
  const e = await load({ hasUI: true });
  const closed = join(e.agentDir, "closed");
  try {
    const file = await sessionFile(closed, "opened.jsonl", "opened00");
    const store = new DatabaseSync(join(closed, "pi-swarm-" + createHash("sha256").update("opened00").digest("hex").slice(0, 24) + ".sqlite"));
    store.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY, record TEXT)");
    store.prepare("INSERT INTO entries VALUES(1,?)").run(JSON.stringify({ id: 1, conversationId: 1, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "w", toolName: "swarm", isError: true, content: [], timestamp: Date.parse("2026-12-02T00:00:00Z") }] }));
    store.close();
    await chmod(closed, 0o311);
    assert.deepEqual(await indexed(e, "opened00", file), [file]);
    withStore(join(e.agentDir, "evals"), (db) => assert.deepEqual(db.prepare("SELECT worker FROM facts WHERE tool = 'swarm'").all().map((row) => row.worker), ["pi-swarm"]));
    await rm(file);
    assert.deepEqual(await indexed(e, "opened00", file), [], "a deleted file leaves the index");
  } finally { await chmod(closed, 0o755).catch(() => {}); await e.done(); }
});

test("the current session's file is found by the file system, not by how its path is spelled, and no link is followed", async (t) => {
  const e = await load({ hasUI: true });
  try {
    const sessions = join(e.agentDir, "sessions", "--work--"), elsewhere = join(e.agentDir, "elsewhere");
    const inside = await sessionFile(sessions, "Usual.jsonl", "usual000");
    const bare = await sessionFile(elsewhere, "opened.log", "opened00");
    assert.deepEqual(await indexed(e, "opened00", bare), [bare, inside], "a session file needs no .jsonl name");
    await symlink(bare, join(elsewhere, "link.jsonl"));
    assert.deepEqual(await indexed(e, "opened00", join(elsewhere, "link.jsonl")), [inside]);
    const typed = join(elsewhere, "OPENED.LOG");
    if (!existsSync(typed)) return t.diagnostic("a case-sensitive disk has one spelling of a path");
    assert.deepEqual(await indexed(e, "opened00", typed), [typed, inside]);
    assert.deepEqual(await indexed(e, "usual000", join(sessions, "usual.jsonl")), [inside], "one file is one session");
    const accented = await sessionFile(sessions, "caf\u00e9.jsonl", "accent00");
    assert.deepEqual(await indexed(e, "accent00", join(sessions, "cafe\u0301.jsonl")), [inside, accented], "in either Unicode form");
  } finally { await e.done(); }
});

test("sessionsRoot expands leading tilde on PI_CODING_AGENT_SESSION_DIR and settings.sessionDir", async () => {
  const { homedir } = await import("node:os");
  const prior = process.env.PI_CODING_AGENT_SESSION_DIR;
  try {
    process.env.PI_CODING_AGENT_SESSION_DIR = "~/custom-sessions";
    assert.equal(sessionsRoot({}), join(homedir(), "custom-sessions"));
    process.env.PI_CODING_AGENT_SESSION_DIR = "~";
    assert.equal(sessionsRoot({}), homedir());
    delete process.env.PI_CODING_AGENT_SESSION_DIR;
    assert.equal(sessionsRoot({ sessionDir: "~/from-settings" }), join(homedir(), "from-settings"));
  } finally {
    if (prior === undefined) delete process.env.PI_CODING_AGENT_SESSION_DIR;
    else process.env.PI_CODING_AGENT_SESSION_DIR = prior;
  }
});
