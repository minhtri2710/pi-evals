import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, readdir } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { CAUSES_HASH, fingerprint, type Fingerprint } from "./causes.ts";
import { toolEvidence, toolName, workerFacts, workerPaths, workerStores, type EvidenceState, type Outcome, type RawEntry } from "./evidence.ts";
import { transaction } from "./store.ts";

export type Usage = { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; cost?: { total?: number } };
/**
 * One countable fact of a session entry: model usage or a tool result. Only numbers, names and a failed call's cause
 * (causes.ts) are kept, never message text, tool arguments or tool output. `key` is the entry's identity (id, timestamp, type): a fork or clone copies
 * entries with their identity, so a fact two session files share is counted once.
 */
export type Fact = {
  key: string;
  at: number;
  kind: "assistant" | "usage" | "tool_usage" | "summary" | "tool" | "skill" | "fallback" | "command" | "offered" | "discovery";
  source?: string;
  provider?: string;
  model?: string;
  usage?: Usage;
  tool?: string;
  error?: boolean;
  layer?: "direct" | "nested";
  outcome?: Outcome;
  cause?: string;
  duration?: number;
  worker?: string;
  skill?: string;
  reference?: string;
  target?: string;
  command?: string
};

/** The facts of one parsed session entry. Usage follows Pi's own totals: assistant messages, usage entries, tool-result usage and summary usage. */
function factsOf(value: unknown, observe: ReturnType<typeof toolEvidence>): Fact[] {
  if (!isEntry(value)) return [];
  const entry = value;
  const at = Date.parse(string(entry.timestamp) ?? "");
  if (!Number.isFinite(at)) return [];
  const key = `${entry.id}|${entry.timestamp}|${entry.type}`;
  observe(entry, key, at);
  if (entry.type === "message") {
    const message = entry.message;
    if (message?.role === "assistant" && message.usage)
      return [
        {
          key,
          at,
          kind: "assistant",
          source: "main",
          provider: string(message.provider),
          model: string(message.responseModel) ?? string(message.model),
          usage: message.usage,
          error: message.stopReason === "error"
        }
      ];
    if (message?.role === "toolResult") {
      return message.usage ? [{ key: `${key}|usage`, at, kind: "tool_usage", source: `tool:${toolName(message.toolName)}`, usage: message.usage }] : [];
    }
    return [];
  }
  if (entry.type === "usage" && entry.usage) return [{ key, at, kind: "usage", source: string(entry.kind) ?? "usage", provider: string(entry.provider), model: string(entry.model), usage: entry.usage }];
  if ((entry.type === "compaction" || entry.type === "branch_summary") && entry.usage) return [{ key, at, kind: "summary", source: entry.type, usage: entry.usage }];
  // pi-utils' hidden note of a model fallback: the failed model, the one the work continued on (none: no model was left), and who switched.
  if (entry.type === "custom_message" && entry.customType === "pi-model-fallback") {
    const { from, to, worker } = entry.details ?? {};
    if (typeof from === "string" && from && typeof worker === "string" && worker) return [{ key, at, kind: "fallback", model: from, worker, ...(typeof to === "string" && to ? { target: to } : {}) }];
  }
  return [];
}

/** A field of a session file is bound and printed only as the type it is read as. */
const string = (value: unknown) => typeof value === "string" ? value : undefined;
const isEntry = (value: unknown): value is RawEntry & { type: string } =>
  typeof value === "object" && value !== null && "id" in value && typeof value.id === "string" && "type" in value && typeof value.type === "string";
type Header = { type: "session"; id?: unknown; cwd?: unknown; timestamp?: unknown };
const isHeader = (value: unknown): value is Header => typeof value === "object" && value !== null && "type" in value && value.type === "session";

/** The running session: its id, its session folder, and its file, which one opened by path has elsewhere. */
export type CurrentSession = { id: string; dir: string; file: string | undefined };

/** Every *.jsonl file under `root`, without following symlinks. */
async function sessionFiles(root: string, current?: CurrentSession) {
  const out: string[] = [], stores = new Map<string, string>();
  const stamp = async (path: string) => {
    const stat = await lstat(path).catch(() => undefined);
    if (stat?.isFile()) stores.set(path, stat.size + ":" + stat.mtimeMs);
  };
  const walk = async (dir: string, found = out, deeper = true) => {
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
    for (const item of items) {
      const path = join(dir, item.name);
      if (item.isDirectory()) { if (deeper) await walk(path, found); }
      else if (item.isFile() && item.name.endsWith(".jsonl")) found.push(path);
      else if (item.isFile() && /^pi-(orchestrator|teamwork|swarm|workflow)-[0-9a-f]{24}\.sqlite(-wal)?$/.test(item.name)) await stamp(path);
    }
  };
  await walk(resolve(root));
  if (current) await addCurrent(current);
  return { files: out.sort(), stores };

  /** Adds what of the current session is not under `root`: the same file under another spelling of its path is not added. */
  async function addCurrent({ id, dir, file }: CurrentSession) {
    const extra: string[] = [];
    if (dir) await walk(resolve(dir), extra, false);
    // A file opened by path can lie in any folder, also one that cannot be listed: it and its stores are looked up by name.
    if (file) {
      const path = resolve(file);
      // Only while it is there, so that the rows of a deleted file leave the index.
      if ((await lstat(path).catch(() => undefined))?.isFile()) extra.push(path);
      for (const store of workerStores(path, id)) for (const name of [store.file, store.file + "-wal"]) await stamp(name);
    }
    const named = (path: string) => basename(path).normalize().toLowerCase();
    const listed = new Map<string, string[]>();
    const list = (path: string) => listed.set(named(path), [...listed.get(named(path)) ?? [], path]);
    out.forEach(list);
    const same = async (a: string, b: string) => {
      const [x, y] = await Promise.all([a, b].map((path) => lstat(path).catch(() => undefined)));
      return x !== undefined && y !== undefined && x.dev === y.dev && x.ino === y.ino;
    };
    next: for (const path of extra) {
      for (const other of listed.get(named(path)) ?? []) if (other === path || await same(other, path)) continue next;
      list(path);
      out.push(path);
    }
  }
}

/** Where a parse of a file stopped: after its last newline, the hash of the bytes before, and the open tool evidence there. */
type Resume = { offset: number; hash: string; evidence: EvidenceState };
type StoredFact = Fact & { rowid: number };

/**
 * The facts of a session file. With `from`, only what follows its offset is parsed, and only if the bytes before it hash
 * the same: otherwise undefined. Lines end at \n, \r\n or \r, as readline splits them. The returned resume is null when
 * the file ends without a newline, whose last line may still grow, or before its first line.
 */
async function parseSession(path: string, print: Fingerprint, signal?: AbortSignal, from?: { resume: Resume; fact: (key: string) => StoredFact }) {
  let header: { id?: string; cwd?: string; created?: number } = {};
  const facts: Fact[] = [];
  const observe = toolEvidence(facts, print, undefined, from && { state: from.resume.evidence, fact: from.fact });
  const skip = from?.resume.offset ?? 0, hash = createHash("sha256");
  let first = !from, read = 0, checked = !from, pending: Buffer[] = [];
  const line = (text: string) => {
    for (const part of (text.endsWith("\r") ? text.slice(0, -1) : text).split("\r")) {
      if (!part) continue;
      let entry: unknown;
      try { entry = JSON.parse(part); } catch { first = false; continue; }
      if (first && isHeader(entry)) header = { id: string(entry.id) ?? "", cwd: string(entry.cwd) ?? "", created: Date.parse(string(entry.timestamp) ?? "") || undefined };
      else facts.push(...factsOf(entry, observe));
      first = false;
    }
  };
  for await (const chunk of createReadStream(path, { signal })) {
    signal?.throwIfAborted();
    let buf = chunk as Buffer;
    if (!checked) {
      const prefix = buf.subarray(0, skip - read);
      hash.update(prefix);
      read += prefix.length;
      buf = buf.subarray(prefix.length);
      if (read < skip) continue;
      if (hash.copy().digest("hex") !== from!.resume.hash) return undefined;
      checked = true;
    }
    let start = 0, end: number;
    while ((end = buf.indexOf(10, start)) >= 0) {
      const bytes = pending.length ? Buffer.concat([...pending, buf.subarray(start, end + 1)]) : buf.subarray(start, end + 1);
      pending = [];
      hash.update(bytes);
      read += bytes.length;
      line(bytes.toString("utf8", 0, bytes.length - 1));
      start = end + 1;
    }
    if (start < buf.length) pending.push(buf.subarray(start));
  }
  if (!checked) return undefined;
  if (pending.length) line(Buffer.concat(pending).toString("utf8"));
  const resume: Resume | null = pending.length || first ? null : { offset: read, hash: hash.digest("hex"), evidence: observe.save() };
  return { header, facts, touched: observe.touched() as StoredFact[], resume };
}

export type IndexResult = { files: number; indexed: number; removed: number };
/** Another pass changed the file's row while this one parsed: the next pass sees it as it is now. */
class Raced extends Error {}

/**
 * Brings the index up to date with the session files under `root`: a file whose size, mtime and worker stores are unchanged
 * is skipped; one that only grew past its last parsed line has just the new lines parsed; any other change is parsed again
 * whole; and the rows of a file that is gone are removed. Each file is one transaction, so a cancelled or failed pass keeps
 * what it finished and the next pass continues. A pass stops, writing no more, once another process has made the index
 * anew for another cause list.
 * Of the `current` session its folder, read flat as Pi keeps it, and its file with its workers' stores are read too: each
 * may lie outside `root`.
 */
export async function indexSessions(db: DatabaseSync, root: string, signal?: AbortSignal, onProgress?: (done: number, total: number) => void, current?: CurrentSession): Promise<IndexResult> {
  const { files, stores } = await sessionFiles(root, current);
  const print = fingerprint(String(db.prepare("SELECT value FROM meta WHERE name = 'key'").get()!.value));
  const listed = db.prepare("SELECT value FROM meta WHERE name = 'causes'");
  const write = (fn: () => void) => transaction(db, () => {
    if (listed.get()?.value !== CAUSES_HASH) throw new Error("Another pi-evals with another cause list took over the analytics index: /reload or restart the older Pi, then read again.");
    fn();
  });
  const known = new Map((db.prepare("SELECT path, id, size, mtime, workers, resume FROM sessions").all() as { path: string; id: string; size: number; mtime: number; workers: string; resume: string | null }[]).map((row) => [row.path, row]));
  const present = new Set(files);
  let removed = 0;
  for (const path of known.keys()) if (!present.has(path)) { write(() => db.prepare("DELETE FROM sessions WHERE path = ?").run(path)); removed++; }
  const load = db.prepare("SELECT rowid, key, at, kind, layer, outcome, worker, tool, provider, model FROM facts WHERE path = ? AND key = ? LIMIT 2");
  const update = db.prepare("UPDATE facts SET source = ?, outcome = ?, cause = ?, error = ?, duration = ?, tool = ? WHERE rowid = ? AND path = ? AND key = ?");
  const insert = db.prepare(
    "INSERT INTO facts (path, key, at, kind, source, provider, model, input, output, cache_read, cache_write, cost," +
      " tool, error, layer, outcome, duration, worker, skill, reference, target, command, cause) VALUES (?, ?, ?, ?, ?, ?, ?," +
      " ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
  let indexed = 0, done = 0;
  for (const path of files) {
    signal?.throwIfAborted();
    const stat = await lstat(path).catch(() => undefined);
    done++;
    if (!stat?.isFile()) continue;
    const size = stat.size, mtime = Math.floor(stat.mtimeMs), row = known.get(path);
    const workersFor = (id?: string) => id ? workerPaths(path, id, stores) : [];
    const sameWorkers = row !== undefined && row.workers === JSON.stringify(workersFor(row.id));
    if (row && sameWorkers && row.size === size && row.mtime === mtime) continue;
    const insertAll = (facts: Fact[]) => {
      for (const fact of facts) {
        const usage = fact.usage;
        insert.run(
          path,
          fact.key,
          fact.at,
          fact.kind,
          fact.source ?? null,
          fact.provider ?? null,
          fact.model ?? null,
          num(usage?.input),
          num(usage?.output),
          num(usage?.cacheRead),
          num(usage?.cacheWrite),
          usage ? num(usage.cost?.total) : null,
          fact.tool ?? null,
          fact.error === undefined ? null : fact.error ? 1 : 0,
          fact.layer ?? null,
          fact.outcome ?? null,
          fact.duration ?? null,
          fact.worker ?? null,
          fact.skill ?? null,
          fact.reference ?? null,
          fact.target ?? null,
          fact.command ?? null,
          fact.cause ?? null);
      }
    };
    const saved = row?.resume && sameWorkers ? JSON.parse(row.resume) as Resume : undefined;
    const tail = saved && size >= saved.offset ? await parseSession(path, print, signal, { resume: saved, fact: (key) => {
      const [found, twice] = load.all(path, key) as unknown as StoredFact[];
      // Gone (another pass rewrote the file's rows) or ambiguous (a duplicated entry): the whole file is parsed again.
      if (!found || twice) throw new Raced();
      return { ...found, outcome: found.outcome ?? undefined, worker: found.worker ?? undefined, provider: found.provider ?? undefined, model: found.model ?? undefined, tool: found.tool ?? undefined } as StoredFact;
    } }).catch((error) => { if (error instanceof Raced) return undefined; throw error; }) : undefined;
    try {
      if (tail) write(() => {
        const moved = db.prepare("UPDATE sessions SET size = ?, mtime = ?, resume = ? WHERE path = ? AND resume = ?").run(size, mtime, tail.resume && JSON.stringify(tail.resume), path, row!.resume);
        if (moved.changes !== 1) throw new Raced();
        for (const fact of tail.touched) {
          const { changes } = update.run(fact.source ?? null, fact.outcome ?? null, fact.cause ?? null, fact.error ? 1 : 0, fact.duration ?? null, fact.tool ?? null, fact.rowid, path, fact.key);
          if (changes !== 1) throw new Raced();
        }
        insertAll(tail.facts);
      });
      else {
        const { header, facts, resume } = (await parseSession(path, print, signal))!;
        const workers: ReturnType<typeof workerPaths> = [];
        for (const store of workersFor(header.id)) {
          const before = facts.length;
          try { workerFacts(store.file, store.worker, facts, print, signal); }
          catch (error) {
            // A busy or locked store (5, 6) fails the pass. A damaged one (11, 26, or a record that does not parse, which has
            // no code) is left out until it changes; any other, such as one that cannot be opened, until a later pass reads it.
            const { errcode } = error as { errcode?: number }, code = errcode === undefined ? undefined : errcode & 0xff;
            if (signal?.aborted || code === 5 || code === 6) throw error;
            facts.length = before;
            if (code !== undefined && code !== 11 && code !== 26) continue;
          }
          workers.push(store);
        }
        write(() => {
          db.prepare("DELETE FROM sessions WHERE path = ?").run(path);
          db.prepare("INSERT INTO sessions (path, id, cwd, created, size, mtime, workers, resume) VALUES (?, ?, ?, ?, ?, ?, ?, ?)").run(
            path,
            header.id ?? null,
            header.cwd ?? null,
            header.created ?? null,
            size,
            mtime,
            JSON.stringify(workers),
            resume && JSON.stringify(resume));
          insertAll(facts);
        });
      }
    } catch (error) { if (error instanceof Raced) continue; throw error; }
    indexed++;
    if (indexed % 10 === 0) onProgress?.(done, files.length);
  }
  return { files: files.length, indexed, removed };
}
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) ? value : 0;

export type Filter = { sinceMs?: number; project?: string };
/** The facts in the filter, each identity once: the copy in the earliest-created session (the original of its forks) stands for all. */
const OWNED =
  "f.rowid IN (SELECT id FROM (SELECT f2.rowid AS id, ROW_NUMBER() OVER (PARTITION BY f2.key ORDER BY f2.outcome = 'missing', s2.created IS NULL, s2.created, s2.path) AS n FROM facts f2 JOIN sessions s2 ON s2.path = f2.path) WHERE n = 1)";
function scoped(filter: Filter) {
  const where = [OWNED], params: (string | number)[] = [];
  if (filter.sinceMs !== undefined) { where.push("f.at >= ?"); params.push(filter.sinceMs); }
  if (filter.project) { where.push("s.cwd LIKE ? ESCAPE '\\'"); params.push(`%${filter.project.replace(/[\\%_]/g, (c) => `\\${c}`)}%`); }
  return { sql: `FROM facts f JOIN sessions s ON s.path = f.path WHERE ${where.join(" AND ")}`, params };
}

export type UsageRow = { name: string; input: number; output: number; cacheRead: number; cacheWrite: number; cost: number; count: number };
export type Summary = {
  sessions: number;
  projects: number;
  totals: UsageRow;
  byModel: UsageRow[];
  bySource: UsageRow[];
  tools: { calls: number; errors: number };
  nested: { calls: number; errors: number };
  assistantErrors: number;
  fallbacks: Fallbacks
};
/** Model fallbacks: each failed model with where its work went (target null: no model was left), who switched (the label's first word, or main session), and the busiest UTC hours. */
export type Fallbacks = { total: number; byModel: { from: string; target: string | null; count: number }[]; bySwitcher: { name: string; count: number }[]; hours: { hour: string; count: number }[] };
/** TOTAL sums as a float: an absurd count in a session file must not overflow what node:sqlite reads back. */
const USAGE_COLUMNS = "TOTAL(f.input) AS input, TOTAL(f.output) AS output, TOTAL(f.cache_read) AS cacheRead, TOTAL(f.cache_write) AS cacheWrite, TOTAL(f.cost) AS cost, COUNT(*) AS count";

export function summary(db: DatabaseSync, filter: Filter): Summary {
  const { sql, params } = scoped(filter);
  const usage = `${sql} AND f.kind IN ('assistant','usage','tool_usage','summary')`;
  const totals = db.prepare(`SELECT 'all' AS name, ${USAGE_COLUMNS} ${usage}`).get(...params) as UsageRow;
  const byModel = db.prepare(`SELECT COALESCE(f.provider || '/' || f.model, '(unattributed)') AS name, ${USAGE_COLUMNS} ${usage} GROUP BY name ORDER BY cost DESC, input + output DESC`).all(...params) as UsageRow[];
  const bySource = db.prepare(`SELECT f.source AS name, ${USAGE_COLUMNS} ${usage} GROUP BY name ORDER BY cost DESC, input + output DESC`).all(...params) as UsageRow[];
  const scope = db.prepare(`SELECT COUNT(DISTINCT s.path) AS sessions, COUNT(DISTINCT s.cwd) AS projects ${sql}`).get(...params) as { sessions: number; projects: number };
  const layers = db.prepare(`SELECT f.layer, COUNT(*) AS calls, COALESCE(SUM(f.error),0) AS errors ${sql} AND f.kind = 'tool' GROUP BY f.layer`).all(...params);
  const layer = (name: string) => {
    const row = layers.find(row => row.layer === name);
    return { calls: Number(row?.calls ?? 0), errors: Number(row?.errors ?? 0) };
  };
  const assistantErrors = (db.prepare(`SELECT COALESCE(SUM(f.error),0) AS n ${sql} AND f.kind = 'assistant'`).get(...params) as { n: number }).n;
  const fallback = `${sql} AND f.kind = 'fallback'`;
  const fallbacks: Fallbacks = {
    total: Number((db.prepare(`SELECT COUNT(*) AS n ${fallback}`).get(...params) as { n: number }).n),
    byModel: db.prepare(`SELECT f.model AS "from", f.target AS target, COUNT(*) AS count ${fallback} GROUP BY f.model, f.target ORDER BY f.model, count DESC, f.target`).all(...params).map((row) => ({ ...row })) as Fallbacks["byModel"],
    bySwitcher: db
      .prepare(
        `SELECT CASE WHEN f.worker = 'main session' THEN f.worker ELSE substr(f.worker, 1, instr(f.worker || ' ', ' ') - 1) END AS name, COUNT(*) AS count ${fallback} GROUP BY name ORDER BY count DESC, name`
      ).all(...params)
      .map((row) => ({ ...row })) as Fallbacks["bySwitcher"],
    hours: db
      .prepare(
        `SELECT strftime('%Y-%m-%d %H:00', f.at / 1000, 'unixepoch') AS hour, COUNT(*) AS count ${fallback} GROUP BY hour ORDER BY count DESC, hour DESC LIMIT 5`
      ).all(...params)
      .map((row) => ({ ...row })) as Fallbacks["hours"],
  };
  return { ...scope, totals: { ...totals }, byModel: byModel.map((row) => ({ ...row })), bySource: bySource.map((row) => ({ ...row })), tools: layer("direct"), nested: layer("nested"), assistantErrors, fallbacks };
}

function formatFallbacks(f: Fallbacks) {
  if (!f.total) return ["Model fallbacks: none in this period."];
  const models = new Map<string, Fallbacks["byModel"]>();
  for (const row of f.byModel) models.set(row.from, [...models.get(row.from) ?? [], row]);
  const failed = [...models].map(([from, rows]) => ({ from, rows, count: rows.reduce((sum, row) => sum + row.count, 0) })).sort((a, b) => b.count - a.count || a.from.localeCompare(b.from));
  return [
    `Model fallbacks: ${f.total} (failed model -> where its work continued; none left = no other model of its levels)`,
    ...failed.map(({ from, rows, count }) => `  ${from.padEnd(40)} ${String(count).padStart(5)}  -> ${rows.map((row) => `${row.target ?? "none left"} ${row.count}`).join(", ")}`),
    `  By switcher: ${f.bySwitcher.map((row) => `${row.name} ${row.count}`).join(" · ")}`,
    `  Busiest hours (UTC): ${f.hours.map((row) => `${row.hour} ${row.count}`).join(" · ")}`,
  ];
}

export type Group = "tool" | "model" | "extension" | "worker";
export type ToolRow = {
  tool: string;
  layer: "direct" | "nested";
  group: string;
  calls: number;
  errors: number;
  ok: number;
  cancelled: number;
  nonzero: number;
  missing: number;
  unknown: number;
  timed: number;
  p50: number | null;
  p95: number | null
};
const dimensions = {
  tool: () => "",
  model: (r: ToolSample) => (r.provider ?? "?") + "/" + (r.model ?? "?"),
  extension: (r: ToolSample) => r.source ?? "unknown",
  worker: (r: ToolSample) => r.worker ?? "main",
};
type ToolSample = Pick<ToolRow, "tool" | "layer"> & { provider: string | null; model: string | null; source: string | null; worker: string | null; outcome: Outcome; duration: number | null };

/** One ordered pass supplies all requested breakdowns. Nearest rank ignores unmeasured calls. */
export function toolReports(db: DatabaseSync, filter: Filter, groups: Group[]): ToolRow[][] {
  const { sql, params } = scoped(filter);
  const reports = groups.map(group => {
    if (!Object.hasOwn(dimensions, group)) throw new Error("Unknown tool grouping");
    return { label: dimensions[group], rows: new Map<string, ToolRow & { times: number[] }>() };
  });
  const query = db.prepare(`SELECT f.tool, f.layer, f.provider, f.model, f.source, f.worker, f.outcome, f.duration ${sql} AND f.kind = 'tool' ORDER BY f.duration`);
  for (const sample of query.iterate(...params)) {
    const r = sample as ToolSample;
    for (const { label, rows } of reports) {
      const group = label(r), key = [r.layer, r.tool, group].join("\0");
      let row = rows.get(key);
      if (!row) {
        row = { layer: r.layer, tool: r.tool, group, calls: 0, ok: 0, errors: 0, nonzero: 0, cancelled: 0, missing: 0, unknown: 0, timed: 0, p50: null, p95: null, times: [] };
        rows.set(key, row);
      }
      row.calls++;
      row[r.outcome === "error" ? "errors" : r.outcome]++;
      if (r.duration !== null) row.times.push(r.duration);
    }
  }
  return reports.map(({ rows }) => [...rows.values()].map(({ times, ...row }) => {
    row.timed = times.length;
    row.p50 = times[Math.ceil(row.timed / 2) - 1] ?? null;
    row.p95 = times[Math.ceil(row.timed * 0.95) - 1] ?? null;
    return row;
  }).sort((a, b) => b.errors - a.errors || b.calls - a.calls || a.tool.localeCompare(b.tool) || a.layer.localeCompare(b.layer) || a.group.localeCompare(b.group)));
}

export function toolStats(db: DatabaseSync, filter: Filter, group: Group = "tool") {
  return toolReports(db, filter, [group])[0];
}

export type CommandRow = { command: string; count: number; direct: number; nested: number; byWorker: Record<string, number> };
/**
 * Bash calls per command shape (program, or program and subcommand): a call counts once per shape it runs; nested =
 * inside Code Mode; byWorker = the host that ran it, as the worker grouping of the tool rows names it (main or a worker store).
 */
export function commandStats(db: DatabaseSync, filter: Filter): CommandRow[] {
  const { sql, params } = scoped(filter);
  const rows = new Map<string, CommandRow>();
  for (const r of db
    .prepare(
      `SELECT f.command AS command, COALESCE(f.worker, 'main') AS worker, COUNT(*) AS count, COUNT(*) FILTER (WHERE f.layer = 'direct') AS direct ${sql} AND f.kind = 'command' GROUP BY f.command, worker ORDER BY worker`
    ).all(...params) as { command: string; worker: string; count: number; direct: number }[]) {
    const row = rows.get(r.command) ?? (rows.set(r.command, { command: r.command, count: 0, direct: 0, nested: 0, byWorker: {} }), rows.get(r.command)!);
    row.count += r.count;
    row.direct += r.direct;
    row.nested += r.count - r.direct;
    row.byWorker[r.worker] = r.count;
  }
  return [...rows.values()].sort((a, b) => b.count - a.count || a.command.localeCompare(b.command));
}

export type LowUseRow = { name: string; kind: "tool" | "namespace"; offered: number; offeredBy: Record<string, number>; discovered: number; calls: number };
/**
 * A namespace's tools by name, as far as names tell (the index has no tool-to-namespace map): the namespace's words appear
 * in order as whole words of the tool's name split at - and _ (mcp__semble__search, pi-background-wait, run_workflow).
 */
const words = (name: string) => name.split(/[-_]+/).filter(Boolean);
const inNamespace = (tool: string, namespace: string) => {
  const t = words(tool), n = words(namespace);
  return n.length > 0 && t.some((_, i) => n.every((word, j) => t[i + j] === word));
};
/**
 * Tools and Code Mode namespaces called fewer than `below` times. offered: sessions whose tool set added the tool or
 * whose Code Mode section listed the namespace, also per host in offeredBy (main, or the worker store that ran it);
 * discovered: api("<name>") lookups of it in Code Mode scripts; calls: tool calls, for a namespace those of the tools
 * whose names contain its name (inNamespace). A tool only seen called (offered 0) was reached through a namespace.
 */
export function lowUseTools(db: DatabaseSync, filter: Filter, below: number): LowUseRow[] {
  const { sql, params } = scoped(filter);
  const rows = new Map<string, LowUseRow>();
  const row = (kind: LowUseRow["kind"], name: string) => rows.get(kind + ":" + name) ?? (rows.set(kind + ":" + name, { name, kind, offered: 0, offeredBy: {}, discovered: 0, calls: 0 }), rows.get(kind + ":" + name)!);
  for (const r of db
    .prepare(
      `SELECT f.tool AS name, f.source AS kind, COALESCE(f.worker, 'main') AS worker, COUNT(DISTINCT f.path) AS n ${sql} AND f.kind = 'offered' GROUP BY f.tool, f.source, worker ORDER BY worker`
    ).all(...params) as { name: string; kind: LowUseRow["kind"]; worker: string; n: number }[]) {
    row(r.kind, r.name).offeredBy[r.worker] = r.n;
  }
  for (const r of db
    .prepare(
      `SELECT f.tool AS name, f.source AS kind, COUNT(DISTINCT f.path) AS n ${sql} AND f.kind = 'offered' GROUP BY f.tool, f.source`
    ).all(...params) as { name: string; kind: LowUseRow["kind"]; n: number }[])
    row(r.kind, r.name).offered = r.n;
  const calls = db.prepare(`SELECT f.tool AS name, COUNT(*) AS n ${sql} AND f.kind = 'tool' GROUP BY f.tool`).all(...params) as { name: string; n: number }[];
  for (const r of calls) row("tool", r.name).calls = r.n;
  const discovered = db.prepare(`SELECT f.tool AS name, COUNT(*) AS n ${sql} AND f.kind = 'discovery' GROUP BY f.tool`).all(...params) as { name: string; n: number }[];
  for (const namespace of [...rows.values()].filter((r) => r.kind === "namespace")) {
    namespace.calls = calls.filter((r) => inNamespace(r.name, namespace.name)).reduce((sum, r) => sum + r.n, 0);
    namespace.discovered = discovered.find((r) => r.name === namespace.name)?.n ?? 0;
  }
  for (const r of discovered) { const tool = rows.get("tool:" + r.name); if (tool) tool.discovered = r.n; }
  return [...rows.values()].filter((r) => r.calls < below).sort((a, b) => a.calls - b.calls || b.offered - a.offered || a.kind.localeCompare(b.kind) || a.name.localeCompare(b.name));
}

export type ErrorRow = { tool: string; host: string; layer: "direct" | "nested"; outcome: "error" | "nonzero"; cause: string; count: number; first: number; last: number; sessions: number; session: string };
/** Failed calls by cause: the causes other than an exit code, and the exit codes, each most frequent first. */
export type Errors = { causes: ErrorRow[]; exits: ErrorRow[] };
export function errorStats(db: DatabaseSync, filter: Filter, limit: number): Errors {
  const { sql, params } = scoped(filter);
  const rows = new Map<string, ErrorRow & { paths: Set<string> }>();
  const query = db.prepare(`SELECT f.tool, COALESCE(f.worker, 'main') AS host, f.layer, f.outcome, f.cause, f.at, f.path, s.id AS session ${sql} AND f.kind = 'tool' AND f.cause IS NOT NULL ORDER BY f.at, f.path`);
  for (const sample of query.iterate(...params)) {
    const { at, path, session, ...r } = sample as Pick<ErrorRow, "tool" | "host" | "layer" | "outcome" | "cause" | "session"> & { at: number; path: string };
    const key = [r.tool, r.host, r.layer, r.outcome, r.cause].join("\0");
    let row = rows.get(key);
    if (!row) rows.set(key, row = { ...r, count: 0, first: at, last: at, sessions: 0, session: "", paths: new Set() });
    row.count++;
    row.last = at;
    row.session = String(session ?? "");
    row.paths.add(path);
  }
  const all = [...rows.values()].map(({ paths, ...row }) => ({ ...row, sessions: paths.size }))
    .sort((a, b) => b.count - a.count || b.last - a.last || a.tool.localeCompare(b.tool) || a.host.localeCompare(b.host) || a.cause.localeCompare(b.cause));
  const exit = (row: ErrorRow) => row.cause.startsWith("exit code ");
  return { causes: all.filter((row) => !exit(row)).slice(0, limit), exits: all.filter(exit).slice(0, limit) };
}

export type SkillRow = { skill: string; reference: string | null; source: string; worker: string; count: number };
export function skillStats(db: DatabaseSync, filter: Filter): SkillRow[] {
  const { sql, params } = scoped(filter);
  return db.prepare(`SELECT f.skill, f.reference, f.source, COALESCE(f.worker, 'main') AS worker, COUNT(*) AS count
    ${sql} AND f.kind='skill' GROUP BY f.skill, f.reference, f.source, f.worker ORDER BY count DESC, f.skill, f.reference, f.source`).all(...params) as SkillRow[];
}

export type SessionRow = { id: string; cwd: string; path: string; last: number; cost: number; tokens: number; tools: number; errors: number; nested: number; nestedErrors: number };
/** Sessions with activity in the filter, newest first. A forked session shows only what it added. */
export function sessionStats(db: DatabaseSync, filter: Filter, limit: number): SessionRow[] {
  const { sql, params } = scoped(filter);
  return db
    .prepare(
      `SELECT COALESCE(s.id, '') AS id, COALESCE(s.cwd, '') AS cwd, s.path AS path, MAX(f.at) AS last, COALESCE(SUM(f.cost),0) AS cost,\
 TOTAL(f.input + f.output + f.cache_read + f.cache_write) AS tokens, COUNT(*) FILTER (WHERE\
 f.kind='tool' AND f.layer='direct') AS tools, COUNT(*) FILTER (WHERE f.kind='tool' AND f.layer='direct' AND\
 f.error) AS errors, COUNT(*) FILTER (WHERE f.kind='tool' AND f.layer='nested') AS nested, COUNT(*) FILTER\
 (WHERE f.kind='tool' AND f.layer='nested' AND f.error) AS nestedErrors ${sql} GROUP BY s.path ORDER BY last DESC LIMIT ?`
    ).all(...params, limit)
    .map((row) => ({ ...row })) as SessionRow[];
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
    `Direct ${s.tools.calls} calls · ${s.tools.errors} errors · Nested ${s.nested.calls} calls · ${s.nested.errors} errors · Assistant ${s.assistantErrors} errors`,
    "", "By model:", ...s.byModel.map(usageLine),
    "", "By source (main = the session's own turns; others are appendUsage kinds, tool:<name> tool-reported usage, summaries):", ...s.bySource.map(usageLine),
    "", ...formatFallbacks(s.fallbacks),
    "", "Cost is Pi's catalog estimate; subscription providers and models without prices show $0.",
  ].join("\n");
}
export const rate = (r: ToolRow) => pct(r.errors, r.ok + r.errors + r.nonzero);
export const ms = (n: number | null) => n === null ? "–" : String(Math.round(n));
export const formatTools = (rows: ToolRow[]) => rows.length ? [
  "Layer   Tool [group] · calls / ok / error / nonzero / cancelled / missing / unknown · error rate · p50/p95 ms (timed)",
  ...rows.map(r => [r.layer, r.tool, r.group, "·", [r.calls, r.ok, r.errors, r.nonzero, r.cancelled, r.missing, r.unknown].join("/"), "·", rate(r), "·", ms(r.p50) + "/" + ms(r.p95), "(" + r.timed + ")"].filter(Boolean).join(" ")),
  "Rate = errors / (ok + errors + nonzero). Missing = no final result. Direct and nested overlap. Unknown origin = no receipt.",
].join("\n") : "No tool calls in this period.";
export const formatCommands = (rows: CommandRow[]) => rows.length ? [
  "Bash commands · calls running each program (and subcommand) · total / direct / nested (Code Mode) · by host",
  ...rows.map((r) => `  ${r.command.padEnd(24)} ${String(r.count).padStart(6)} / ${r.direct} / ${r.nested} · ${Object.entries(r.byWorker).sort((a, b) => b[1] - a[1]).map(([worker, n]) => `${worker} ${n}`).join(", ")}`),
].join("\n") : "No bash commands in this period.";
export const formatLowUse = (rows: LowUseRow[], below: number) => rows.length ? [
  `Tools and Code Mode namespaces called fewer than ${below} times · calls · api() lookups · sessions offered, by host (0 = only seen called, through a namespace)`,
  ...rows.map((
    r) =>
      `  ${(r.kind === "namespace" ? "ns " : "") + r.name}`.padEnd(36) +
      ` ${String(r.calls).padStart(4)} calls · ${r.discovered} looked up · offered in ${r.offered} sessions${
        r.offered
          ? ` (${Object.entries(r.offeredBy)
              .map(([host, n]) => `${host} ${n}`)
              .join(", ")})`
          : ""
      }`),
].join("\n") : `No tool or namespace called fewer than ${below} times.`;
const errorLine = (r: ErrorRow) => {
  const when = (at: number) => new Date(at).toISOString().slice(0, 16);
  return `  ${String(r.count).padStart(6)} ${String(r.sessions).padStart(4)}  ${r.tool} · ${r.host} · ${r.layer}${r.cause.startsWith("exit code ") ? " · " + r.outcome : ""} · ${r.cause} · ${when(r.first)} → ${when(r.last)} · ${r.session.slice(0, 8)}`;
};
export const formatErrors = ({ causes, exits }: Errors, label: string) => causes.length || exits.length ? [
  `Errors by cause · ${label} · count, sessions · tool · host · layer · cause · first → last (UTC) · latest session`,
  ...causes.map(errorLine), ...causes.length ? [] : ["  none"],
  "", "Exit codes (a command that ran and exited nonzero; exit 1 is often no failure, as with grep):",
  ...exits.map(errorLine), ...exits.length ? [] : ["  none"],
  "", "A script that only passes on a failed nested call is not counted. An unrecognized cause is a keyed fingerprint: read its text in the latest session.",
].join("\n") : "No failed tool calls in this period.";

export const formatSkills = (rows: SkillRow[]) => [
  "Skill evidence · loads (including pages), autoloads and explicit invocations, not proof of use. Only recorded receipts count.",
  ...rows.map(r => [r.count, r.source, r.worker, r.skill, r.reference].filter(Boolean).join("  ")),
  ...rows.length ? [] : ["No skill receipts in this period."],
].join("\n");
export const formatSessions = (rows: SessionRow[]) =>
  rows.length
    ? rows
        .map((
          row) =>
            `${new Date(row.last).toISOString().slice(0, 16)} ${row.id.slice(0,
              8)} ${money(row.cost).padStart(9)} ${compact(row.tokens).padStart(7)} tok ${String(row.tools).padStart(5)} direct ${row.errors} err · ${row.nested} nested ${row.nestedErrors} err  ${row.cwd}`
        ).join("\n")
    : "No sessions in this period.";
