import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile, appendFile, unlink } from "node:fs/promises";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { test } from "node:test";
import { commandStats, formatSessions, formatSummary, indexSessions, lowUseTools, sessionStats, summary, toolStats } from "./analytics.ts";
import { commandShapes } from "./evidence.ts";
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

test("model fallback notes count per failed model, target, switcher and hour without touching usage", async () => {
  const f = await fixture();
  try {
    const fallback = (id: string, minute: number, worker: string, from: string, to?: string) => ({ type: "custom_message", id, parentId: "c1", timestamp: at(minute), customType: "pi-model-fallback", content: "[model fallback] ...", display: false, details: { sessionId: "s1", worker, from, reason: "429", ...(to ? { to } : { tried: [from] }) } });
    await writeFile(join(f.sessions, "--a--", "1.jsonl"), lines(header("s1", "/work/a"), ...base,
      fallback("f1", 6, "main session", "x/astra", "x/opus"),
      fallback("f2", 7, "teamwork task 1 (coder) of wf", "x/astra", "x/opus"),
      fallback("f3", 65, "swarm worker w", "x/astra"),
      fallback("f4", 66, "orchestrator executor of plan", "x/neon", "x/astra"),
      { type: "custom_message", id: "f5", parentId: "c1", timestamp: at(67), customType: "pi-model-fallback", content: "", display: false, details: {} }));
    await f.index();
    withStore(f.data, (db) => {
      const s = summary(db, {});
      assert.equal(s.totals.count, 3, "fallback facts are not usage");
      assert.equal(s.totals.cost.toFixed(2), "0.85");
      assert.deepEqual(s.fallbacks, {
        total: 4,
        byModel: [{ from: "x/astra", target: "x/opus", count: 2 }, { from: "x/astra", target: null, count: 1 }, { from: "x/neon", target: "x/astra", count: 1 }],
        bySwitcher: [{ name: "main session", count: 1 }, { name: "orchestrator", count: 1 }, { name: "swarm", count: 1 }, { name: "teamwork", count: 1 }],
        hours: [{ hour: "2026-12-01 01:00", count: 2 }, { hour: "2026-12-01 00:00", count: 2 }],
      });
      const text = formatSummary(s, "all");
      assert.match(text, /x\/astra +3 +-> x\/opus 2, none left 1/);
      assert.match(text, /x\/neon +1 +-> x\/astra 1/);
      assert.equal(summary(db, { sinceMs: T0 + 2 * 3600_000 }).fallbacks.total, 0);
      assert.match(formatSummary(summary(db, { sinceMs: T0 + 2 * 3600_000 }), "later"), /Model fallbacks: none in this period\./);
    });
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

test("pi-evals-tools prints the tool rows of the named tools, numbers and names only", async () => {
  const f = await fixture();
  try {
    const call = (id: string, minute: number, name: string) => ({ type: "message", id, parentId: "c1", timestamp: at(minute), message: { role: "assistant", content: [{ type: "toolCall", id: "call-" + id, name, arguments: { command: "cd /secret && TOKEN=secret git diff --stat 'secret'" } }], provider: "p", model: "m", usage: usage(1, 1, 0), stopReason: "toolUse", timestamp: minute } });
    const result = (id: string, call: string, minute: number, name: string, isError: boolean) => ({ type: "message", id, parentId: call, timestamp: at(minute), message: { role: "toolResult", toolCallId: "call-" + call, toolName: name, content: [{ type: "text", text: "secret output" }], isError, durationMs: 5, timestamp: minute } });
    await writeFile(join(f.sessions, "--a--", "1.jsonl"), lines(header("s1", "/work/a"), ...base, call("a7", 6, "read"), result("r7", "a7", 7, "read", false), call("a8", 8, "read"), result("r8", "a8", 9, "read", true), call("a9", 10, "bash"), result("r9", "a9", 11, "bash", false)));
    const { stdout } = await promisify(execFile)(process.execPath, [join(import.meta.dirname, "tools-report.ts"), "--period", "all", "--tools", "read,bash", "--below", "3"], { env: { ...process.env, PI_CODING_AGENT_DIR: join(f.root, "agent"), PI_CODING_AGENT_SESSION_DIR: f.sessions } });
    assert.doesNotMatch(stdout, /secret/);
    const report = JSON.parse(stdout);
    assert.deepEqual(report.rows.map((row: any) => [row.tool, row.layer, row.calls, row.ok, row.errors]), [["bash", "direct", 2, 1, 1], ["read", "direct", 2, 1, 1]]);
    assert.deepEqual(report.commands, [{ command: "git diff", count: 1, direct: 1, nested: 0, byWorker: { main: 1 } }]);
    assert.deepEqual(report.lowUse, [{ name: "bash", kind: "tool", offered: 0, offeredBy: {}, discovered: 0, calls: 2 }, { name: "read", kind: "tool", offered: 0, offeredBy: {}, discovered: 0, calls: 2 }]);
    withStore(join(f.root, "agent", "evals"), (db) => assert.deepEqual(report.rows, toolStats(db, {}).filter((row) => row.tool === "read" || row.tool === "bash"), "the rows are eval_read's view tools rows"));
    await assert.rejects(promisify(execFile)(process.execPath, [join(import.meta.dirname, "tools-report.ts"), "--tools", ","], { env: { ...process.env, PI_CODING_AGENT_DIR: join(f.root, "agent") } }), (error: any) => error.code === 2);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("pi-evals-tools takes the sessions folder from the user's settings, never from the current folder's", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.sessions, "--a--", "1.jsonl"), lines(header("s1", "/work/a"), ...base));
    const agent = join(f.root, "agent"), project = join(f.root, "project"), planted = join(f.root, "planted");
    for (const dir of [agent, join(project, ".pi"), planted]) await mkdir(dir, { recursive: true });
    await writeFile(join(agent, "settings.json"), JSON.stringify({ sessionDir: f.sessions }));
    await writeFile(join(project, ".pi", "settings.json"), JSON.stringify({ sessionDir: planted }));
    const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agent };
    delete env.PI_CODING_AGENT_SESSION_DIR;
    const rows = async (cwd: string) => JSON.parse((await promisify(execFile)(process.execPath, [join(import.meta.dirname, "tools-report.ts"), "--period", "all"], { cwd, env })).stdout).rows;
    const own = await rows(f.root);
    assert.ok(own.length);
    assert.deepEqual(await rows(project), own);
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("pi-evals-tools names the file whose sessionDir setting is not a string", async () => {
  const f = await fixture();
  try {
    const agent = join(f.root, "agent");
    await mkdir(agent, { recursive: true });
    await writeFile(join(agent, "settings.json"), JSON.stringify({ sessionDir: 5 }));
    const env: NodeJS.ProcessEnv = { ...process.env, PI_CODING_AGENT_DIR: agent };
    delete env.PI_CODING_AGENT_SESSION_DIR;
    const report = (extra: NodeJS.ProcessEnv) => promisify(execFile)(process.execPath, [join(import.meta.dirname, "tools-report.ts")], { cwd: f.root, env: { ...env, ...extra } });
    await assert.rejects(report({}), (error: any) => error.code === 2 && error.stderr.startsWith(`sessionDir in ${join(agent, "settings.json")} must be a string\n`));
    await report({ PI_CODING_AGENT_SESSION_DIR: f.sessions }); // which wins over the setting, as in Pi
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("command shapes keep program and subcommand names, never arguments, quoted text or heredoc bodies", () => {
  assert.deepEqual(commandShapes("cd /secret/dir && TOKEN=secret git diff --stat HEAD; sed -n 1,5p secret.ts | head -3"), ["git diff", "sed", "head"]);
  assert.deepEqual(commandShapes("cat > /tmp/x <<'END'\nrm -rf secret\nEND\nnpx tsc -p . 2>&1; echo \"$(curl https://secret)\" # secret"), ["cat", "npx tsc", "echo"]);
  assert.deepEqual(commandShapes("if /usr/bin/rg -n 'a b' src; then npm run test; fi; for f in $(ls); do ./Secret.sh; done; git -C /secret log"), ["rg", "npm run", "git"]);
});

test("bash command shapes from direct and Code Mode calls, and tools offered but rarely called", async () => {
  const f = await fixture();
  try {
    const tool = (name: string) => ({ name, description: "secret description", parameters: { type: "object" } });
    const section = "<codemode>\nTools scripts can call: read, bash\nNamespaces of tools scripts can call; a namespace is not a tool, api(\"<namespace>\") shows its tools:\n- mcp__semble: secret search description\n\n// inline search\nfunction search(): string;\n\n- eval: secret analytics\n- swarm (connecting...)\n- background: jobs\n</codemode>";
    const system = { type: "message", id: "sys", parentId: null, timestamp: at(1), message: { role: "system", content: "secret prompt", sections: { codemode: section }, toolsAdded: [tool("bash"), tool("codemode"), tool("ffgrep"), tool("semble")], timestamp: 1 } };
    const code = "await api('mcp__semble'); await api({ query: 'secret words', namespace: 'eval' }); await api(secretVar); const a = await tools.bash({ command: 'cd /secret && git diff --stat' }); await tools.ffgrep({ pattern: 'secret' });";
    const assistant = { type: "message", id: "a1", parentId: "sys", timestamp: at(2), message: { role: "assistant", content: [{ type: "toolCall", id: "b1", name: "bash", arguments: { command: "SECRET=x git status --short | head -3; sleep 2" } }, { type: "toolCall", id: "c1", name: "codemode", arguments: { code } }], provider: "p", model: "m", usage: usage(1, 1, 0), stopReason: "toolUse", timestamp: 2 } };
    const bash = { type: "message", id: "r1", parentId: "a1", timestamp: at(3), message: { role: "toolResult", toolCallId: "b1", toolName: "bash", content: [{ type: "text", text: "secret output" }], isError: false, timestamp: 3 } };
    const codemode = { type: "message", id: "r2", parentId: "r1", timestamp: at(4), message: { role: "toolResult", toolCallId: "c1", toolName: "codemode", content: [{ type: "text", text: "secret" }], isError: false, timestamp: 4,
      details: { calls: [{ id: "c1/1", name: "bash", args: JSON.stringify({ command: "cd /secret && git diff --stat && git diff secret.ts" }), status: "ok" }, { id: "c1/2", name: "ffgrep", args: JSON.stringify({ pattern: "secret" }), status: "ok" }, { id: "c1/3", name: "pi-background-wait", args: "{}", status: "ok" }] } } };
    await writeFile(join(f.sessions, "--a--", "1.jsonl"), lines(header("s1", "/work/a"), system, assistant, bash, codemode));
    await f.index();
    withStore(f.data, (db) => {
      assert.deepEqual(commandStats(db, {}), [
        { command: "git diff", count: 1, direct: 0, nested: 1, byWorker: { main: 1 } },
        { command: "git status", count: 1, direct: 1, nested: 0, byWorker: { main: 1 } },
        { command: "head", count: 1, direct: 1, nested: 0, byWorker: { main: 1 } },
        { command: "sleep", count: 1, direct: 1, nested: 0, byWorker: { main: 1 } },
      ]);
      const main = { main: 1 };
      assert.deepEqual(lowUseTools(db, {}, 2), [
        { name: "eval", kind: "namespace", offered: 1, offeredBy: main, discovered: 1, calls: 0 },
        { name: "mcp__semble", kind: "namespace", offered: 1, offeredBy: main, discovered: 1, calls: 0 },
        { name: "swarm", kind: "namespace", offered: 1, offeredBy: main, discovered: 0, calls: 0 },
        { name: "semble", kind: "tool", offered: 1, offeredBy: main, discovered: 0, calls: 0 },
        { name: "background", kind: "namespace", offered: 1, offeredBy: main, discovered: 0, calls: 1 },
        { name: "codemode", kind: "tool", offered: 1, offeredBy: main, discovered: 0, calls: 1 },
        { name: "ffgrep", kind: "tool", offered: 1, offeredBy: main, discovered: 0, calls: 1 },
        { name: "pi-background-wait", kind: "tool", offered: 0, offeredBy: {}, discovered: 0, calls: 1 },
      ], "a namespace never called still shows, with whether the model looked it up");
      assert.equal(sessionStats(db, {}, 1)[0]!.tools, 2, "command and offer facts are not tool calls");
      assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM facts").all()), /secret/i);
    });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("command reports never surface heredoc bodies or here-string arguments", () => {
  for (const [op, end] of [["<<'END-DATA'", "END-DATA"], ["<<E\\OF", "EOF"], ["<<-EOF", "\tEOF"], ["<<EOF <<ALT", "EOF\nprivateword\nALT"], ["<<'END-DATA'", ""], ["<<<'input'", ""]]) {
    const script = op.startsWith("<<<") ? "cat " + op + "; echo ok" : "cat " + op + "\nprivateword\n" + end;
    assert.ok(!commandShapes(script).some((shape) => shape.includes("privateword") || shape.includes("input")), op);
  }
});

test("values of another type than Pi writes are left out, not fatal to the whole index", async () => {
  const f = await fixture();
  try {
    const odd = { toString: 1, valueOf: 1 };
    const assistant = (id: string, message: object) => ({ type: "message", id, parentId: null, timestamp: at(1), message: { role: "assistant", provider: "p", model: "m", content: [], usage: usage(1, 1, 0), ...message } });
    await writeFile(join(f.sessions, "--a--", "1.jsonl"), lines(
      { ...header("s1", "/work/a"), id: odd, cwd: odd, timestamp: odd },
      { ...assistant("a1", {}), timestamp: odd },
      assistant("a2", { provider: {}, model: true, responseModel: ["x"], usage: { input: 3, cost: { total: odd } } }),
      { type: "usage", id: "u1", timestamp: at(2), kind: odd, provider: odd, model: {}, usage: { input: 4 } },
      assistant("a3", { content: [{ type: "toolCall", id: "c", name: "codemode", arguments: {} }] }),
      { type: "message", id: "t1", parentId: "a3", timestamp: at(3), message: { role: "toolResult", toolCallId: "c", toolName: "codemode", isError: false, details: { calls: [{ id: odd, name: "read", status: "ok" }] } } }));
    await f.index();
    withStore(f.data, (db) => {
      const s = summary(db, {});
      assert.deepEqual([s.totals.input, s.totals.cost, s.tools.calls, s.nested.calls], [8, 0, 1, 1]);
      assert.deepEqual(s.byModel.map((row) => row.name).sort(), ["(unattributed)", "p/m"]);
    });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("a session file without a header is listed among the sessions", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.sessions, "--a--", "1.jsonl"), lines(...base));
    await f.index();
    withStore(f.data, (db) => assert.match(formatSessions(sessionStats(db, {}, 10)), /\$0\.85 /));
  } finally { await rm(f.root, { recursive: true, force: true }); }
});

test("token counts too large for an exact integer do not fail the totals", async () => {
  const f = await fixture();
  try {
    await writeFile(join(f.sessions, "--a--", "1.jsonl"), lines(header("s1", "/work/a"), { type: "usage", id: "u1", timestamp: at(1), usage: { input: 1e18 } }));
    await f.index();
    withStore(f.data, (db) => {
      assert.equal(summary(db, {}).totals.input, 1e18);
      assert.equal(sessionStats(db, {}, 10)[0]!.tokens, 1e18);
    });
  } finally { await rm(f.root, { recursive: true, force: true }); }
});
