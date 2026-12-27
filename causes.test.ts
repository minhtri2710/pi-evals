import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { errorStats, formatErrors, indexSessions, toolStats } from "./analytics.ts";
import { causeOf, errorMessage, fingerprint } from "./causes.ts";
import extension from "./index.ts";
import { withStore, withStoreAsync } from "./store.ts";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (minutes: number) => new Date(T0 + minutes * 60_000).toISOString();
const lines = (...entries: object[]) => entries.map((entry) => JSON.stringify(entry)).join("\n") + "\n";
const header = (id: string, minute = 0) => ({ type: "session", id, timestamp: at(minute), cwd: "/work" });
const text = (value: string) => [{ type: "text", text: value }];
/** One assistant turn calling `tool` and its result, two entries. */
function turn(id: string, minute: number, tool: string, result: object) {
  return [
    { type: "message", id: id + "a", parentId: null, timestamp: at(minute), message: { role: "assistant", provider: "p", model: "m", content: [{ type: "toolCall", id, name: tool, arguments: {} }] } },
    { type: "message", id: id + "r", parentId: id + "a", timestamp: at(minute), message: { role: "toolResult", toolCallId: id, toolName: tool, isError: true, ...result } },
  ];
}
const failed = (id: string, minute: number, tool: string, message: string) => turn(id, minute, tool, { content: text(message) });
/** What Pi keeps of a nested error. */
const preview = (message: string) => message.length > 500 ? message.slice(0, 497) + "..." : message;
/** A Code Mode call: its nested calls' errors, and the script's own result as Pi writes it. */
function script(id: string, minute: number, nested: [name: string, error: string][], thrown?: string) {
  const calls = nested.map(([name, error], i) => ({ id: id + "/" + (i + 1), name, status: "error", error: preview(error) }));
  const result = thrown === undefined ? [] : text("Script error:\n" + thrown + "\n    at <anonymous> (codemode.js:1:5)\n\nTool calls made before the failure (they are not undone): read (error)");
  return turn(id, minute, "codemode", { isError: thrown !== undefined, content: [...text("Script " + (thrown === undefined ? "completed" : "failed") + "\nWall time 0.1 seconds\nOutput:\n"), ...result], details: { calls } });
}

async function fixture(t: TestContext) {
  const root = await mkdtemp(join(tmpdir(), "evals-causes-")), sessions = join(root, "sessions"), data = join(root, "evals");
  t.after(() => rm(root, { recursive: true, force: true }));
  await mkdir(sessions);
  const index = () => withStoreAsync(data, (db) => indexSessions(db, sessions));
  const errors = (limit = 100) => withStore(data, (db) => errorStats(db, {}, limit));
  /** tool, host, layer, cause, count, sessions; sorted, so the order of equal counts does not matter here. */
  const seen = () => { const { causes, exits } = errors(); return [...causes, ...exits].map((r) => [r.tool, r.host, r.layer, r.cause, r.count, r.sessions].join(" | ")).sort(); };
  return { root, sessions, data, index, errors, seen, file: join(sessions, "a.jsonl") };
}

const print = fingerprint("key");
const cause = (tool: string, message: string) => causeOf(tool, "error", undefined, message, print);

test("a listed cause drops numbers, paths, ids and quoted text, and only the listed words of a message are kept", () => {
  const edit = "Could not find edits[1] in /a/b.ts. The oldText must match exactly including all whitespace and newlines.";
  assert.equal(cause("edit", edit), "old text not found");
  assert.equal(cause("edit", edit.replace("[1] in /a/b.ts", "[12] in c d/e.py")), "old text not found");
  const invalid = (field: string, reason: string) => cause("x", `Validation failed for tool "x":\n  - ${field}: ${reason}\n\nReceived arguments:\n{ "secret": 1 }`);
  assert.equal(invalid("sources.3.check", "expected at most 4000 characters"), "invalid arguments: sources.N.check: expected at most 4000 characters");
  assert.equal(invalid("env.SECRET_NAME", "expected string, got object"), "invalid arguments: a field: expected string, got object");
  assert.equal(invalid("action", 'expected one of ["secret"]'), "invalid arguments: action: expected one of the allowed values");
  assert.equal(invalid("path", "secret reason"), "invalid arguments: path: another rule");
  assert.equal(cause("codemode", "ReferenceError: setTimeout is not defined"), "setTimeout is not defined");
  assert.equal(cause("codemode", "ReferenceError: swordfish is not defined"), "a name is not defined");
  assert.equal(cause("codemode", "Signal pi.codemode.deadline-disarm was not built by defineSignal()"), "signal was not built by defineSignal()");
  assert.equal(cause("swarm", "post requires non-empty text"), "post requires non-empty text");
});

test("a listed message counts only for its tool and as a whole; anything else is grouped by the shape of its first line", () => {
  for (const [tool, message] of [["read", "post requires non-empty text"], ["swarm", "notes:\npost requires non-empty text"], ["swarm", "post requires non-empty text, said the file"]])
    assert.match(cause(tool!, message!), /^unrecognized #[0-9a-f]{8}$/, tool + ": " + message);
  const one = cause("x", 'Cannot open "My File" at /a/b for job bg-12ab, key AbCdEfGhIjKlMnOpQrStUvWxYz\nmore');
  assert.equal(one, cause("x", "Cannot open 'other' at c/d for job 7, key ZyXwVuTsRqPoNmLkJiHgFeDcBaQq\nsomething else"));
  assert.notEqual(one, cause("x", "Cannot close 'other' at c/d for job 7, key ZyXwVuTsRqPoNmLkJiHgFeDcBaQq"));
  assert.notEqual(one, causeOf("x", "error", undefined, 'Cannot open "My File" at /a/b for job bg-12ab, key AbCdEfGhIjKlMnOpQrStUvWxYz', fingerprint("another key")));
  assert.equal(cause("bash", "post requires non-empty text\n\nCommand exited with code 2"), "exit code 2", "command output is not read for a cause");
  assert.equal(cause("bash", "swordfish"), "unrecognized", "nor fingerprinted");
  const status = "swordfish\n\n<harness>\n[info] Full output: /tmp/x.log\n[error] Command exited with code 7\n[warn] Output truncated\n</harness>";
  assert.equal(cause("bash", errorMessage("bash", status)!), "exit code 7");
  assert.equal(cause("bash", "x".repeat(497) + "..."), "output cut before the exit status");
});

test("a script that passes on a nested failure is not counted; a failure of its own is", async (t) => {
  const f = await fixture(t);
  const missing = "ENOENT: no such file or directory, open '/x'", long = "Could not find the exact text in /" + "p".repeat(600) + ". The old text must match exactly including all whitespace and newlines.";
  await writeFile(f.file, lines(header("s1"),
    // Relayed: as is, and cut at Pi's 500 characters.
    ...script("relay", 1, [["read", missing]], "Error: " + missing),
    ...script("cut", 2, [["edit", long]], "Error: " + long),
    // Its own error only starts like the nested one.
    ...script("own", 3, [["orchestrator_step", "Step a is not running"]], "Error: Step a is not running; the running step is \"b\""),
    // Caught the nested failure, then failed for itself.
    ...script("caught", 4, [["read", missing]], "TypeError: cannot read property 'x' of undefined"),
    // One caught, one passed on.
    ...script("two", 5, [["swarm", "task requires items"], ["read", missing]], "Error: " + missing),
    ...script("completed", 6, [["swarm", "task requires items"]])));
  await f.index();
  const key = withStore(f.data, (db) => String(db.prepare("SELECT value FROM meta WHERE name = 'key'").get()!.value));
  const unknown = (tool: string, message: string) => causeOf(tool, "error", undefined, message, fingerprint(key));
  assert.deepEqual(f.seen(), [
    "codemode | main | direct | cannot read a property of undefined | 1 | 1",
    "codemode | main | direct | " + unknown("codemode", 'Error: Step a is not running; the running step is "b"') + " | 1 | 1",
    // Cut inside its path, the nested message no longer fits its rule.
    "edit | main | nested | " + unknown("edit", preview(long)) + " | 1 | 1",
    "orchestrator_step | main | nested | step is not running | 1 | 1",
    "read | main | nested | no such file or directory | 3 | 1",
    "swarm | main | nested | task requires items | 2 | 1",
  ]);
  withStore(f.data, (db) => assert.equal(toolStats(db, {}).find((row) => row.tool === "codemode")!.errors, 5, "the tools view still counts every failed script"));
});

test("workers' stores are read, a fork's copies count once, and first, last and latest session follow the calls", async (t) => {
  const f = await fixture(t);
  const shared = failed("c1", 1, "swarm_read", "Worker clients has no entry 3");
  await writeFile(join(f.sessions, "fork.jsonl"), lines({ ...header("fork-session", 10), parentSession: "x" }, ...shared));
  await writeFile(f.file, lines(header("original-session"), ...shared));
  await writeFile(join(f.sessions, "b.jsonl"), lines(header("later-session", 20), ...failed("c2", 30, "swarm_read", "Worker clients has no entry 41")));
  const store = new DatabaseSync(join(f.sessions, "pi-orchestrator-" + createHash("sha256").update("original-session").digest("hex").slice(0, 24) + ".sqlite"));
  store.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY, record TEXT)");
  const add = (id: number, kind: string, message: object) => store.prepare("INSERT INTO entries VALUES(?,?)").run(id, JSON.stringify({ id, conversationId: 1, kind, model: [{ ...message, timestamp: T0 + 40 * 60_000 }] }));
  add(1, "pi.assistant", { role: "assistant", content: [{ type: "toolCall", id: "w", name: "codemode" }] });
  add(2, "pi.tool-result", { role: "toolResult", toolCallId: "w", toolName: "codemode", isError: false, content: [], details: { calls: [{ id: "w/1", name: "swarm", status: "error", error: "Cannot use a settled overlay" }] } });
  store.close();
  await f.index();
  assert.deepEqual(f.errors(), { exits: [], causes: [
    { tool: "swarm_read", host: "main", layer: "direct", outcome: "error", cause: "worker clients has no entry", count: 2, first: T0 + 60_000, last: T0 + 30 * 60_000, sessions: 2, session: "later-session" },
    { tool: "swarm", host: "pi-orchestrator", layer: "nested", outcome: "error", cause: "cannot use a settled overlay", count: 1, first: T0 + 40 * 60_000, last: T0 + 40 * 60_000, sessions: 1, session: "original-session" },
  ] });
});

test("exit codes are listed apart from the causes, each with its own limit, and a result appended later gets its cause", async (t) => {
  const f = await fixture(t);
  const bash = (id: string, minute: number, output: string, exit?: number) => turn(id, minute, "bash", { isError: exit === undefined, content: text(output), ...(exit === undefined ? {} : { details: { exitCode: exit } }) });
  const late = failed("late", 9, "read", "Offset 9 is beyond end of file (3 lines total)");
  await writeFile(f.file, lines(header("s1"),
    ...bash("e1", 1, "no match", 1), ...bash("e2", 2, "", 1), ...bash("e3", 3, "", 2),
    ...script("n", 4, [["bash", "Command exited with code 1"]]),
    ...bash("t", 5, "partial\n\nCommand timed out after 60 seconds"),
    late[0]!));
  await f.index();
  await appendFile(f.file, lines(late[1]!));
  await f.index();
  const { causes, exits } = f.errors();
  assert.deepEqual(causes.map((r) => [r.tool, r.cause]), [["read", "offset is beyond end of file"], ["bash", "command timed out"]]);
  assert.deepEqual(exits.map((r) => [r.layer, r.outcome, r.cause, r.count]), [["direct", "nonzero", "exit code 1", 2], ["nested", "error", "exit code 1", 1], ["direct", "nonzero", "exit code 2", 1]]);
  assert.deepEqual([f.errors(1).causes.length, f.errors(1).exits.length], [1, 1]);
  const view = formatErrors(f.errors(), "all time");
  assert.ok(view.indexOf("command timed out") < view.indexOf("Exit codes") && view.indexOf("Exit codes") < view.indexOf("exit code 1"));
  assert.match(view, / {5}2 {4}1 {2}bash · main · direct · nonzero · exit code 1 · 2026-12-01T00:01 → 2026-12-01T00:02 · s1/);
  assert.equal(formatErrors({ causes: [], exits: [] }, "all time"), "No failed tool calls in this period.");
});

test("no token, path, address or file text reaches the index file or the view, through eval_read and /evals", async (t) => {
  const f = await fixture(t);
  const secret = "the launch code is swordfish", token = "sk-live-9f8a7b6c5d4e3f2a1b0c", path = "/Users/alice/private/notes.txt", mail = "alice@example.com";
  const all = `${secret} ${token} ${path} ${mail}`;
  await writeFile(f.file, lines(header("s1"),
    ...failed("a", 1, "skill_search", `<skill>\n${all}`),
    ...failed("b", 2, "x", all),
    ...failed("c", 3, "read", `ENOENT: no such file or directory, open '${path}'`),
    ...failed("d", 4, "x", `Validation failed for tool "x":\n  - ${token}: ${all}\n\nReceived arguments:\n${all}`),
    ...failed("e", 5, "bash", `${all}\n\nCommand exited with code 3`),
    ...failed("g", 6, path, "Tool y not found"),
    ...failed("h", 7, secret, `Tool ${token} not found`),
    ...script("i", 8, [["x", all]], "Error: " + secret),
    ...script("j", 9, [], `ReferenceError: ${token} is not defined`),
    ...script("k", 10, [["orchestrator_step", `Step ${mail} is not running; the running step is "${secret}"`]], "Error: " + path)));
  process.env.PI_CODING_AGENT_DIR = f.root;
  process.env.PI_CODING_AGENT_SESSION_DIR = f.sessions;
  const tools: Record<string, any> = {}, commands: Record<string, any> = {}, notes: string[] = [];
  extension({ registerTool: (tool: any) => { tools[tool.name] = tool; }, registerCommand: (name: string, command: any) => { commands[name] = command; }, on: () => {}, getSettings: () => ({}) } as any);
  const read = (await tools.eval_read.execute("t", { view: "errors", period: "all" }, undefined)).content[0].text as string;
  await commands.evals.handler("errors all", { ui: { notify: (note: string) => notes.push(note) } });
  assert.deepEqual(notes, [read]);
  for (const listed of ["no such file or directory", "exit code 3", "tool not found", "a name is not defined", "invalid arguments: a field: another rule"]) assert.ok(read.includes(listed), listed);
  assert.match(read, /\? · main · direct · tool not found/, "a tool name that is a path or a sentence is not shown");
  const leak = /swordfish|launch|sk-live|alice|notes\.txt|private/i;
  assert.doesNotMatch(read, leak);
  const files = (await readdir(f.data)).filter((name) => name.startsWith("evals.sqlite"));
  assert.ok(files.includes("evals.sqlite"));
  for (const name of files) assert.doesNotMatch((await readFile(join(f.data, name))).toString("latin1"), leak, name);
});

test("a changed cause list makes the index anew, keeping runs, trials, scores and the fingerprints' key", async (t) => {
  const f = await fixture(t);
  await writeFile(f.file, lines(header("s1"), ...failed("a", 1, "x", "something new broke")));
  await f.index();
  const before = f.seen();
  withStore(f.data, (db) => db.exec(
    "INSERT INTO runs VALUES ('r', 's', 'done', 1, 2, 1, '{}', NULL);" +
    "INSERT INTO trials (id, run, task, sha, config, provider, model, rep, status, duration_ms, turns, input, output, cache_read, cache_write, cost, tool_calls, tool_errors, checks) VALUES ('t', 'r', 't', 's', 'c', 'p', 'm', 1, 'passed', 1, 1, 1, 1, 0, 0, 0, 0, 0, '[]');" +
    "INSERT INTO scores VALUES ('sc', 1, 'trial:t', 'q', 'p/j', 9, 'good', '[]', 0);" +
    "UPDATE meta SET value = 'another list' WHERE name = 'causes';"));
  withStore(f.data, (db) => {
    assert.deepEqual(["sessions", "facts", "runs", "trials", "scores"].map((table) => db.prepare("SELECT COUNT(*) AS n FROM " + table).get()!.n), [0, 0, 1, 1, 1]);
  });
  assert.equal((await f.index()).indexed, 1);
  assert.deepEqual(f.seen(), before, "an unknown cause keeps its name");
});
