import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { transaction } from "./store.ts";

type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
/**
 * One countable fact of a session entry: model usage or a tool result. Only numbers and names are kept, never message
 * text, tool arguments or tool output. `key` is the entry's identity (id, timestamp, type): a fork or clone copies
 * entries with their identity, so a fact two session files share is counted once.
 */
export type Fact = { key: string; at: number; kind: "assistant" | "usage" | "tool_usage" | "summary" | "tool"; source?: string; provider?: string; model?: string; usage?: Usage; tool?: string; error?: boolean };

/** The facts of one parsed session entry. Usage follows Pi's own totals: assistant messages, usage entries, tool-result usage and summary usage. */
export function factsOf(entry: any): Fact[] {
  if (!entry || typeof entry !== "object" || typeof entry.id !== "string" || typeof entry.type !== "string") return [];
  const at = Date.parse(entry.timestamp);
  if (!Number.isFinite(at)) return [];
  const key = `${entry.id}|${entry.timestamp}|${entry.type}`;
  if (entry.type === "message") {
    const message = entry.message;
    if (message?.role === "assistant" && message.usage) return [{ key, at, kind: "assistant", source: "main", provider: message.provider, model: message.responseModel ?? message.model, usage: message.usage, error: message.stopReason === "error" }];
    if (message?.role === "toolResult") {
      const tool: Fact = { key, at, kind: "tool", tool: String(message.toolName ?? "?"), error: message.isError === true };
      return message.usage ? [tool, { key: `${key}|usage`, at, kind: "tool_usage", source: `tool:${tool.tool}`, usage: message.usage }] : [tool];
    }
    return [];
  }
  if (entry.type === "usage" && entry.usage) return [{ key, at, kind: "usage", source: String(entry.kind ?? "usage"), provider: entry.provider, model: entry.model, usage: entry.usage }];
  if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) return [{ key, at, kind: "summary", source: entry.type, usage: entry.usage }];
  return [];
}

/** Every *.jsonl file under `root`, without following symlinks. */
async function sessionFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  const walk = async (dir: string) => {
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch (error: any) { if (error.code === "ENOENT") return; throw error; }
    for (const item of items) {
      const path = join(dir, item.name);
      if (item.isDirectory()) await walk(path);
      else if (item.isFile() && item.name.endsWith(".jsonl")) out.push(path);
    }
  };
  await walk(root);
  return out.sort();
}

async function parseSession(path: string, signal?: AbortSignal) {
  let header: { id?: string; cwd?: string; created?: number } = {};
  const facts: Fact[] = [];
  const lines = createInterface({ input: createReadStream(path, { encoding: "utf8", signal }), crlfDelay: Infinity });
  let first = true;
  for await (const line of lines) {
    if (!line) continue;
    let entry: any;
    try { entry = JSON.parse(line); } catch { first = false; continue; }
    if (first && entry?.type === "session") header = { id: String(entry.id ?? ""), cwd: String(entry.cwd ?? ""), created: Date.parse(entry.timestamp) || undefined };
    else facts.push(...factsOf(entry));
    first = false;
  }
  return { header, facts };
}

export type IndexResult = { files: number; indexed: number; removed: number };
/**
 * Brings the index up to date with the session files under `root`: a file whose size and mtime are unchanged is skipped,
 * a changed one is parsed again whole, and the rows of a file that is gone are removed. Each file is one transaction, so
 * a cancelled or failed pass keeps what it finished and the next pass continues.
 */
export async function indexSessions(db: DatabaseSync, root: string, signal?: AbortSignal, onProgress?: (done: number, total: number) => void): Promise<IndexResult> {
  const files = await sessionFiles(root);
  const known = new Map((db.prepare("SELECT path, size, mtime FROM sessions").all() as { path: string; size: number; mtime: number }[]).map((row) => [row.path, row]));
  const present = new Set(files);
  let removed = 0;
  for (const path of known.keys()) if (!present.has(path)) { db.prepare("DELETE FROM sessions WHERE path = ?").run(path); removed++; }
  const insert = db.prepare("INSERT INTO facts (path, key, at, kind, source, provider, model, input, output, cache_read, cache_write, cost, tool, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let indexed = 0, done = 0;
  for (const path of files) {
    signal?.throwIfAborted();
    const stat = await lstat(path).catch(() => undefined);
    done++;
    if (!stat?.isFile()) continue;
    const size = stat.size, mtime = Math.floor(stat.mtimeMs), row = known.get(path);
    if (row && row.size === size && row.mtime === mtime) continue;
    const { header, facts } = await parseSession(path, signal);
    transaction(db, () => {
      db.prepare("DELETE FROM sessions WHERE path = ?").run(path);
      db.prepare("INSERT INTO sessions (path, id, cwd, created, size, mtime) VALUES (?, ?, ?, ?, ?, ?)").run(path, header.id ?? null, header.cwd ?? null, header.created ?? null, size, mtime);
      for (const fact of facts) {
        const usage = fact.usage;
        insert.run(path, fact.key, fact.at, fact.kind, fact.source ?? null, fact.provider ?? null, fact.model ?? null, num(usage?.input), num(usage?.output), num(usage?.cacheRead), num(usage?.cacheWrite), usage ? Number(usage.cost?.total) || 0 : null, fact.tool ?? null, fact.error === undefined ? null : fact.error ? 1 : 0);
      }
    });
    indexed++;
    if (indexed % 10 === 0) onProgress?.(done, files.length);
  }
  return { files: files.length, indexed, removed };
}
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;

export type Filter = { sinceMs?: number; project?: string };
/** The facts in the filter, each identity once: the copy in the earliest-created session (the original of its forks) stands for all. */
const OWNED = "f.rowid IN (SELECT id FROM (SELECT f2.rowid AS id, ROW_NUMBER() OVER (PARTITION BY f2.key ORDER BY s2.created IS NULL, s2.created, s2.path) AS n FROM facts f2 JOIN sessions s2 ON s2.path = f2.path) WHERE n = 1)";
function scoped(filter: Filter) {
  const where = [OWNED], params: (string | number)[] = [];
  if (filter.sinceMs !== undefined) { where.push("f.at >= ?"); params.push(filter.sinceMs); }
  if (filter.project) { where.push("s.cwd LIKE ? ESCAPE '\\'"); params.push(`%${filter.project.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
  return { sql: `FROM facts f JOIN sessions s ON s.path = f.path WHERE ${where.join(" AND ")}`, params };
}

export type UsageRow = { name: string; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; count: number };
export type Summary = { sessions: number; projects: number; totals: UsageRow; byModel: UsageRow[]; bySource: UsageRow[]; tools: { calls: number; errors: number }; assistantErrors: number };
const USAGE_COLUMNS = "COALESCE(SUM(f.input),0) AS input, COALESCE(SUM(f.output),0) AS output, COALESCE(SUM(f.cache_read),0) AS cacheRead, COALESCE(SUM(f.cache_write),0) AS cacheWrite, COALESCE(SUM(f.cost),0) AS cost, COUNT(*) AS count";

export function summary(db: DatabaseSync, filter: Filter): Summary {
  const { sql, params } = scoped(filter);
  const usage = `${sql} AND f.kind != 'tool'`;
  const totals = db.prepare(`SELECT 'all' AS name, ${USAGE_COLUMNS} ${usage}`).get(...params) as UsageRow;
  const byModel = db.prepare(`SELECT COALESCE(f.provider || '/' || f.model, '(unattributed)') AS name, ${USAGE_COLUMNS} ${usage} GROUP BY name ORDER BY cost DESC, input + output DESC`).all(...params) as UsageRow[];
  const bySource = db.prepare(`SELECT f.source AS name, ${USAGE_COLUMNS} ${usage} GROUP BY name ORDER BY cost DESC, input + output DESC`).all(...params) as UsageRow[];
  const scope = db.prepare(`SELECT COUNT(DISTINCT s.path) AS sessions, COUNT(DISTINCT s.cwd) AS projects ${sql}`).get(...params) as { sessions: number; projects: number };
  const tools = { ...db.prepare(`SELECT COUNT(*) AS calls, COALESCE(SUM(f.error),0) AS errors ${sql} AND f.kind = 'tool'`).get(...params) } as { calls: number; errors: number };
  const assistantErrors = (db.prepare(`SELECT COALESCE(SUM(f.error),0) AS n ${sql} AND f.kind = 'assistant'`).get(...params) as { n: number }).n;
  return { ...scope, totals: { ...totals }, byModel: byModel.map((row) => ({ ...row })), bySource: bySource.map((row) => ({ ...row })), tools, assistantErrors };
}

export type ToolRow = { tool: string; calls: number; errors: number };
export function toolStats(db: DatabaseSync, filter: Filter): ToolRow[] {
  const { sql, params } = scoped(filter);
  return db.prepare(`SELECT f.tool AS tool, COUNT(*) AS calls, COALESCE(SUM(f.error),0) AS errors ${sql} AND f.kind = 'tool' GROUP BY f.tool ORDER BY errors DESC, calls DESC`).all(...params).map((row) => ({ ...row })) as ToolRow[];
}

export type SessionRow = { id: string; cwd: string; path: string; last: number; cost: number; tokens: number; tools: number; errors: number };
/** Sessions with activity in the filter, newest first. A forked session shows only what it added. */
export function sessionStats(db: DatabaseSync, filter: Filter, limit: number): SessionRow[] {
  const { sql, params } = scoped(filter);
  return db.prepare(`SELECT s.id AS id, s.cwd AS cwd, s.path AS path, MAX(f.at) AS last, COALESCE(SUM(f.cost),0) AS cost, COALESCE(SUM(f.input + f.output + f.cache_read + f.cache_write),0) AS tokens, SUM(f.kind = 'tool') AS tools, COALESCE(SUM(CASE WHEN f.kind = 'tool' THEN f.error ELSE 0 END),0) AS errors ${sql} GROUP BY s.path ORDER BY last DESC LIMIT ?`).all(...params, limit).map((row) => ({ ...row })) as SessionRow[];
}

const tokens = (row: Pick<UsageRow, "input" | "output" | "cacheRead" | "cacheWrite">) => row.input + row.output + row.cacheRead + row.cacheWrite;
export const compact = (n: number) => n >= 1e9 ? `${(n / 1e9).toFixed(1)}B` : n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(Math.round(n));
export const money = (n: number) => `$${n.toFixed(2)}`;
const pct = (part: number, whole: number) => whole ? `${((part / whole) * 100).toFixed(1)}%` : "-";
const cacheShare = (row: UsageRow) => pct(row.cacheRead, row.input + row.cacheRead + row.cacheWrite);

export function formatSummary(s: Summary, label: string) {
  const usageLine = (row: UsageRow) => `  ${row.name.padEnd(40)} ${compact(row.input).padStart(8)} in ${compact(row.output).padStart(8)} out ${cacheShare(row).padStart(6)} cache ${money(row.cost).padStart(10)}`;
  return [
    `Pi evals · ${label}`,
    `Sessions ${s.sessions} · projects ${s.projects} · tokens ${compact(tokens(s.totals))} · estimated cost ${money(s.totals.cost)}`,
    `Tool calls ${s.tools.calls} · tool errors ${s.tools.errors} (${pct(s.tools.errors, s.tools.calls)}) · assistant errors ${s.assistantErrors}`,
    "", "By model:", ...s.byModel.map(usageLine),
    "", "By source (main = the session's own turns; others are appendUsage kinds, tool:<name> tool-reported usage, summaries):", ...s.bySource.map(usageLine),
    "", "Cost is Pi's catalog estimate; subscription providers and models without prices show $0.",
  ].join("\n");
}
export const formatTools = (rows: ToolRow[]) => rows.length ? ["Tool                                     calls   errors   rate", ...rows.map((row) => `${row.tool.padEnd(40)} ${String(row.calls).padStart(6)} ${String(row.errors).padStart(8)} ${pct(row.errors, row.calls).padStart(6)}`)].join("\n") : "No tool calls in this period.";
export const formatSessions = (rows: SessionRow[]) => rows.length ? rows.map((row) => `${new Date(row.last).toISOString().slice(0, 16)} ${row.id.slice(0, 8)} ${money(row.cost).padStart(9)} ${compact(row.tokens).padStart(7)} tok ${String(row.tools).padStart(5)} tools ${String(row.errors).padStart(4)} err  ${row.cwd}`).join("\n") : "No sessions in this period.";
