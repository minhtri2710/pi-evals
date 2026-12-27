import assert from "node:assert/strict";
import { appendFile, mkdtemp, mkdir, rm, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { indexSessions } from "./analytics.ts";
import { withStoreAsync } from "./store.ts";

const T0 = Date.parse("2026-12-01T00:00:00.000Z");
const at = (n: number) => new Date(T0 + n * 1000).toISOString();
const usage = { input: 3, output: 2, cacheRead: 1, cacheWrite: 0, cost: { total: 0.01 } };
/** Turns whose tool calls stay open across appends, on two branches, with receipts before and after their results. */
function entries(n: number) {
  const out: object[] = [{ type: "session", version: 3, id: "s", timestamp: at(0), cwd: "/w" }];
  for (let i = 0; i < n; i++) {
    const parent = i % 5 === 4 ? "a" + (i - 3) : i ? "r" + (i - 1) + "b" : null;
    out.push({ type: "message", id: "a" + i, parentId: parent, timestamp: at(4 * i + 1), message: { role: "assistant", provider: "p", model: "m" + (i % 3), usage, stopReason: "toolUse", content: [{ type: "toolCall", id: "c" + i, name: "bash" }, { type: "toolCall", id: "d" + i, name: i % 2 ? "skill_search" : "read" }] } });
    out.push({ type: "custom", customType: "pi-evals:tools", id: "k" + i, parentId: "a" + i, timestamp: at(4 * i + 2), data: { records: [{ id: "c" + i, source: "builtin", exit: i % 4 }] } });
    out.push({ type: "message", id: "r" + i, parentId: "k" + i, timestamp: at(4 * i + 3), message: { role: "toolResult", toolCallId: "c" + i, toolName: "bash", isError: false, details: { exitCode: i % 4 } } });
    if (i % 3 === 1) out.push({ type: "custom_message", id: "f" + i, parentId: "r" + i + "b", timestamp: at(4 * i + 4), customType: "pi-model-fallback", content: "", display: false, details: { sessionId: "s", worker: i % 2 ? "main session" : "swarm worker w", from: "p/m" + (i % 3), ...(i % 4 ? { to: "p/m0" } : {}), reason: "429" } });
    out.push({ type: "message", id: "r" + i + "b", parentId: "r" + i, timestamp: at(4 * i + 4), message: { role: "toolResult", toolCallId: "d" + i, toolName: i % 2 ? "skill_search" : "read", isError: i % 7 === 0, details: { skillReads: [{ name: "alpha", reference: "references/x.md" }] }, usage } });
  }
  return out;
}

async function rows(data: string) {
  return withStoreAsync(data, async (db) => db.prepare("SELECT path, key, at, kind, source, provider, model, input, output, cache_read, cache_write, cost, tool, error, layer, outcome, duration, worker, skill, reference, target, cause FROM facts ORDER BY path, key, kind").all().map((row) => ({ ...row })));
}

test("a session file indexed while it grows, is cut mid line, rewritten or truncated gives the facts of a whole parse", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "evals-inc-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const sessions = join(root, "s"), file = join(sessions, "p", "1.jsonl");
  await mkdir(join(sessions, "p"), { recursive: true });
  const text = entries(40).map((entry, i) => JSON.stringify(entry) + (i % 6 === 5 ? "\r\n" : "\n")).join("");
  let step = 0;
  const check = async (label: string) => {
    const live = join(root, "live"), fresh = join(root, "fresh" + step++);
    await withStoreAsync(live, (db) => indexSessions(db, sessions));
    await withStoreAsync(fresh, (db) => indexSessions(db, sessions));
    assert.deepEqual(await rows(live), await rows(fresh), label);
  };
  // Appends of every size, many ending mid line or between a \r and its \n.
  await writeFile(file, "");
  for (let cut = 0, size = 1; cut < text.length; cut += size, size = (size * 7 + 13) % 2900 + 1) {
    await appendFile(file, text.slice(cut, cut + size));
    await check("after appending to " + Math.min(text.length, cut + size));
  }
  const resumed = await withStoreAsync(join(root, "live"), async (db) => JSON.parse(String(db.prepare("SELECT resume FROM sessions").get()!.resume)));
  assert.equal(resumed.offset, Buffer.byteLength(text), "a file ending in a newline is resumed after its last byte");
  await writeFile(file, text.replace('"m1"', '"zz"'));
  await check("rewritten with the same length");
  await truncate(file, text.length - 300);
  await check("truncated mid line");
  await appendFile(file, "\n" + text.slice(-300));
  await check("grown again after truncation");
  await writeFile(file, text.slice(0, 2000));
  await check("replaced by a shorter file");
});
