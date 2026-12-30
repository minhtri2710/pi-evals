import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { codemodeSection } from "@earendil-works/pi-codemode/discovery";
import { commandStats, errorStats, indexSessions, lowUseTools, summary, skillStats, toolStats } from "./analytics.ts";
import { discoveredNames, observeTools, offeredNamespaces } from "./evidence.ts";
import { withStoreAsync } from "./store.ts";

const timestamp = "2026-12-01T00:00:00Z";
const header = { type: "session", id: "root", timestamp, cwd: "/work" };
const msg = (id: string, parentId: string | null, message: object) => ({ type: "message", id, timestamp, parentId, message });
const request = (id: string, name: string) => ({ type: "toolCall", id, name, arguments: { value: "secret" } });
const assistant = { role: "assistant", provider: "p", model: "m", responseModel: "snapshot", content: [request("c", "codemode"), request("d", "read")] };
const result = { role: "toolResult", toolCallId: "c", toolName: "codemode", durationMs: 30, isError: false,
  nestedCalls: { calls: [{ id: "c/1", name: "read", status: "error", durationMs: 3, arguments: { path: "secret" } }, { id: "c/2", name: "bash", status: "error" }, { id: "c/3", name: "edit", status: "unfinished" }, { id: "c/4", name: "read", status: "unfinished" }], complete: false },
  details: { calls: [{ id: "c/1", name: "read", status: "error", error: "secret" }, { id: "c/2", name: "bash", status: "cancelled" }, { id: "c/?", name: "read", status: "cancelled" }, { id: "c/?", name: "edit", status: "error" }, { id: "c/?", name: "edit", status: "error" }] } };
const lines = (...items: object[]) => items.map(i => JSON.stringify(i)).join("\n") + "\n";

test("Code Mode declarations do not add offered namespace names", () => {
  const section = codemodeSection({
    namespaces: [{ name: "alpha" }, { name: "beta" }, { name: "gamma", pending: true }],
    tools: [
      { name: "alpha_tool", namespace: "alpha", description: "Usage:\n- ffgrep: prefer bare identifiers" },
      { name: "beta_tool", namespace: "beta", description: "Example:\n```ts\nexample()\n```\n- example: use this form" },
    ],
  }, 1000);
  assert.deepEqual(offeredNamespaces(section), ["alpha", "beta", "gamma"]);
  const incomplete = section!.slice(0, section!.lastIndexOf("codemode tool declaration:")) + "- ambiguous: not a namespace";
  assert.deepEqual(offeredNamespaces(incomplete), ["alpha", "beta"]);
});

test("native and Code Mode receipts describe one call; duplicates, branches, missing and retry keep their identities", async t => {
  const dir = await mkdtemp(join(tmpdir(), "eval-evidence-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(join(dir, "a.jsonl"), lines(header, msg("a", null, assistant), msg("b", "a", { ...assistant, model: "other", responseModel: undefined, content: [request("c", "bash")] }), msg("r", "a", result), msg("t", "b", { ...baseBash, details: { exitCode: 2 } }), msg("orphan", null, { ...baseBash, isError: undefined })));
  await withStoreAsync(dir, async db => {
    await indexSessions(db, dir);
    const facts = db.prepare("SELECT * FROM facts").all();
    assert.doesNotMatch(JSON.stringify(facts), /secret/);
    assert.deepEqual(facts.map(f => [f.layer, f.tool, f.model, f.outcome, f.duration]), [
      ["direct", "codemode", "snapshot", "ok", 30], ["direct", "read", "snapshot", "missing", null],
      ["direct", "bash", "other", "nonzero", null], ["nested", "read", "snapshot", "error", 3],
      ["nested", "bash", "snapshot", "cancelled", null], ["nested", "edit", "snapshot", "missing", null], ["nested", "read", "snapshot", "cancelled", null],
      ["nested", "edit", "snapshot", "error", null], ["nested", "edit", "snapshot", "error", null], ["direct", "bash", null, "unknown", null],
    ]);
  });
});
test("outcomes, model, extension and skill evidence respect scope and exclude unknown timing and raw matches", async t => {
  const dir = await mkdtemp(join(tmpdir(), "eval-reports-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const entries: object[] = [header, { type: "custom_message", id: "a", timestamp, customType: "skill-autoload", details: { skill: "alpha" } },
    { type: "custom", id: "b", timestamp, customType: "skill-invocation", data: { names: ["beta"] } }];
  for (let i = 0; i < 21; i++) {
    const id = "id-" + i, nested = id + "/1";
    entries.push(msg(id, null, { ...assistant, content: [request(id, "codemode")] }),
      { type: "custom", id: "meta" + i, timestamp, parentId: id, customType: "pi-evals:tools", data: { records: [
        { id: nested, source: "extension:pi-config", skills: [{ name: "alpha", reference: "references/doc.md" }] },
        { id: id + "/2", source: "builtin", exit: 1 } ] } },
      msg("r" + i, "meta" + i, { role: "toolResult", toolCallId: id, toolName: "codemode", isError: false,
        details: { calls: [{ id: nested, name: "skill_search", status: i === 20 ? "error" : "ok", durationMs: i === 20 ? undefined : i + 1 },
          { id: id + "/2", name: "bash", status: "error" }] } }));
  }
  entries.push(msg("d", null, { role: "toolResult", toolCallId: "foo", toolName: "skill_search", isError: false, details: { matches: [{ name: "not-read" }], skillReads: [{ name: "gamma" }] } }));
  await writeFile(join(dir, "a.jsonl"), lines(...entries));
  await withStoreAsync(dir, async db => {
    await indexSessions(db, dir);
    const s = summary(db, {});
    assert.deepEqual(s.tools, { calls: 22, errors: 0 });
    assert.deepEqual(s.nested, { calls: 42, errors: 1 });
    assert.equal(s.totals.count, 0);
    const stats = toolStats(db, { project: "/work" }, "extension");
    assert.deepEqual(stats[0], { layer: "nested", group: "extension:pi-config", tool: "skill_search", calls: 21, ok: 20, errors: 1, cancelled: 0, missing: 0, unknown: 0, nonzero: 0, timed: 20, p50: 10, p95: 19 });
    assert.equal(stats.find(row => row.tool === "bash")?.nonzero, 21);
    assert.equal(toolStats(db, {}, "model")[0].group, "p/snapshot");
    assert.equal(toolStats(db, { project: "nomatch" }).length, 0);
    assert.deepEqual(skillStats(db, {}).map(r => [r.source, r.skill, r.reference, r.count]), [
      ["loaded", "alpha", "references/doc.md", 20], ["autoload", "alpha", null, 1], ["explicit", "beta", null, 1], ["loaded", "gamma", null, 1],
    ]);
    assert.deepEqual(skillStats(db, { sinceMs: Date.parse(timestamp) + 1 }), []);
  });
});

const baseBash = { role: "toolResult", toolCallId: "c", toolName: "bash", isError: true };

test("native observation saves origin and nonzero exit without duplicating arguments or structured output", () => {
  const handlers: Record<string, Function> = {}, entries: any[] = [];
  observeTools({ on: (event: string, callback: Function) => handlers[event] = callback,
    getAllTools: () => [{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } }, { name: "outer", sourceInfo: { path: "/secret/pi-x/index.ts" } }],
    appendEntry: (_: string, data: any) => entries.push(data) } as any);
  handlers.tool_result({ ...baseBash, toolCallId: "c/1", parentToolCallId: "c", structuredContent: { exit_code: 2, output: "secret" } });
  handlers.tool_result({ toolName: "outer", toolCallId: "c" });
  assert.deepEqual(entries, [{ records: [{ id: "c/1", source: "builtin", exit: 2 }, { id: "c", source: "extension:pi-x" }] }]);
});

test("observeTools refreshes the getAllTools cache on a miss", () => {
  const handlers: Record<string, Function> = {}, entries: any[] = [];
  const tools = [{ name: "bash", sourceInfo: { source: "builtin", path: "builtin:bash" } }];
  let calls = 0;
  observeTools({
    on: (event: string, callback: Function) => { handlers[event] = callback; },
    getAllTools: () => { calls++; return tools; },
    appendEntry: (_: string, data: any) => entries.push(data),
  } as any);
  handlers.tool_result({ ...baseBash, toolCallId: "c1" });
  tools.push({ name: "dynamic", sourceInfo: { source: "local", path: "/ext/pi-dyn/index.ts" } });
  handlers.tool_result({ toolName: "dynamic", toolCallId: "c2" });
  handlers.tool_result({ toolName: "dynamic", toolCallId: "c3" });
  assert.equal(calls, 2);
  assert.deepEqual(entries, [
    { records: [{ id: "c1", source: "builtin" }] },
    { records: [{ id: "c2", source: "extension:pi-dyn" }] },
    { records: [{ id: "c3", source: "extension:pi-dyn" }] },
  ]);
});

test("a damaged worker store is left out; its session and the others are indexed", async t => {
  const dir = await mkdtemp(join(tmpdir(), "eval-damaged-")), root = join(dir, "logs");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(root);
  await writeFile(join(root, "a.jsonl"), lines(header, { type: "usage", timestamp, id: "u", kind: "executor", usage: { input: 42 } }));
  await writeFile(join(root, "b.jsonl"), lines({ ...header, id: "other" }, { type: "usage", timestamp, id: "v", kind: "executor", usage: { input: 8 } }));
  await writeFile(join(root, "pi-swarm-" + createHash("sha256").update(header.id).digest("hex").slice(0, 24) + ".sqlite"), "damaged".repeat(500));
  await withStoreAsync(dir, async db => {
    assert.equal((await indexSessions(db, root)).indexed, 2);
    assert.equal(summary(db, {}).totals.input, 50);
  });
});

test("a worker store that cannot be opened is left out only until it can", { skip: process.getuid?.() === 0 && "root opens any file" }, async t => {
  const dir = await mkdtemp(join(tmpdir(), "eval-unopened-")), root = join(dir, "logs");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(root);
  await writeFile(join(root, "a.jsonl"), lines(header, { type: "usage", timestamp, id: "u", kind: "executor", usage: { input: 42 } }));
  const file = join(root, "pi-swarm-" + createHash("sha256").update(header.id).digest("hex").slice(0, 24) + ".sqlite");
  const store = new DatabaseSync(file);
  store.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY, record TEXT)");
  store.prepare("INSERT INTO entries VALUES(1,?)").run(JSON.stringify({ id: 1, conversationId: 1, kind: "pi.assistant", model: [{ ...assistant, timestamp: 1 }] }));
  store.close();
  await withStoreAsync(dir, async db => {
    const calls = () => db.prepare("SELECT COUNT(*) AS n FROM facts WHERE worker = 'pi-swarm' AND kind = 'tool'").get()!.n;
    await chmod(file, 0);
    await indexSessions(db, root);
    assert.deepEqual([summary(db, {}).totals.input, calls()], [42, 0]);
    await chmod(file, 0o600);
    await indexSessions(db, root);
    assert.deepEqual([summary(db, {}).totals.input, calls()], [42, 2]);
    assert.equal((await indexSessions(db, root)).indexed, 0);
  });
});

test("rebuild only the derived index, and include matching durable worker stores without billing twice", async t => {
  const dir = await mkdtemp(join(tmpdir(), "eval-workers-")), root = join(dir, "logs");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(root);
  await writeFile(join(root, "a.jsonl"), lines(header, { type: "usage", timestamp, id: "u", kind: "executor", usage: { input: 42 } }));
  const stamp = createHash("sha256").update(header.id).digest("hex").slice(0, 24);
  const file = join(root, "pi-orchestrator-" + stamp + ".sqlite");
  await withStoreAsync(dir, async db => {
    await indexSessions(db, root);
    db.exec("INSERT INTO scores VALUES ('s',1,'x','judge','m',5,'r','[]',0); PRAGMA user_version=0;");
  });
  await withStoreAsync(dir, async db => {
    assert.equal((await indexSessions(db, root)).indexed, 1);
    assert.equal(db.prepare("SELECT score FROM scores").get()?.score, 5);
    const worker = new DatabaseSync(file);
    try {
      worker.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY, record TEXT)");
      const add = worker.prepare("INSERT INTO entries VALUES(?,?)");
      add.run(0, JSON.stringify({ id: 0, conversationId: 1, kind: "pi.system", model: [{ role: "system", content: "", timestamp: 0.5, sections: { codemode: "<codemode>\nNamespaces of tools scripts can call; a namespace is not a tool, api(\"<namespace>\") shows its tools:\n- mcp__semble: search\n</codemode>" } }] }));
      add.run(1, JSON.stringify({ id: 1, conversationId: 1, kind: "pi.assistant", model: [{ ...assistant, timestamp: 1, usage: { input: 42 } }] }));
      add.run(2, JSON.stringify({ id: 2, conversationId: 1, kind: "pi.tool-result", model: [{ ...result, timestamp: 2, nestedCalls: undefined, details: { calls: [{ id: 1, name: "read", status: "error" }, { id: 2, name: "bash", args: JSON.stringify({ command: "sed -n 1p secret.ts" }), status: "ok" }] } }] }));
      assert.equal((await indexSessions(db, root)).indexed, 1);
      assert.equal((await indexSessions(db, root)).indexed, 0);
      assert.equal(summary(db, {}).totals.input, 42);
      assert.deepEqual({ ...db.prepare("SELECT worker, model, tool, outcome FROM facts WHERE layer='nested'").get() }, { worker: "pi-orchestrator", model: "snapshot", tool: "read", outcome: "error" });
      assert.deepEqual(commandStats(db, {}), [{ command: "sed", count: 1, direct: 0, nested: 1, byWorker: { "pi-orchestrator": 1 } }]);
      assert.deepEqual(lowUseTools(db, {}, 5).find((row) => row.name === "mcp__semble"), { name: "mcp__semble", kind: "namespace", offered: 1, offeredBy: { "pi-orchestrator": 1 }, discovered: 0, calls: 0 }, "a worker's Code Mode section counts as its host's offer");
    } finally { worker.close(); }
  });
});

test("an api() lookup that is not only names is refused at once, however its spaces could be split", () => {
  assert.deepEqual(discoveredNames("api('a'  'b' , 'c')"), ["a", "b", "c"]);
  const started = process.cpuUsage();
  assert.deepEqual(discoveredNames("api(" + "'a'  ".repeat(19) + "x)"), []);
  assert.ok(process.cpuUsage(started).user < 2_000_000);
});

test("a worker message whose time is no date is left out, and the views still read", async t => {
  const dir = await mkdtemp(join(tmpdir(), "eval-time-")), root = join(dir, "logs");
  t.after(() => rm(dir, { recursive: true, force: true }));
  await mkdir(root);
  await writeFile(join(root, "a.jsonl"), lines(header));
  const store = new DatabaseSync(join(root, "pi-swarm-" + createHash("sha256").update(header.id).digest("hex").slice(0, 24) + ".sqlite"));
  store.exec("CREATE TABLE entries(id INTEGER PRIMARY KEY, record TEXT)");
  const add = store.prepare("INSERT INTO entries VALUES(?,?)");
  for (const [id, at] of [[1, 1e18], [2, 2]]) add.run(id, JSON.stringify({ id, conversationId: 1, kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "w" + id, toolName: "read", isError: true, content: [], timestamp: at }] }));
  store.close();
  await withStoreAsync(dir, async db => {
    await indexSessions(db, root);
    assert.deepEqual(errorStats(db, {}, 20).causes.map(row => [row.count, row.first]), [[1, 2]]);
  });
});
