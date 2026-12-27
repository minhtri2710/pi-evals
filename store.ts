import { randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CAUSES_HASH } from "./causes.ts";

/**
 * The global evals database. Sessions and facts are an index of Pi's session files, rebuilt from them at will; runs,
 * trials and scores are pi-evals' own records. meta holds the key of unknown causes' fingerprints, which outlasts a
 * rebuild of the index, and the hash of the cause list the index was made with.
 */
const SCHEMA = `
CREATE TABLE IF NOT EXISTS sessions (path TEXT PRIMARY KEY, id TEXT, cwd TEXT, created INTEGER, size INTEGER NOT NULL, mtime INTEGER NOT NULL, workers TEXT NOT NULL, resume TEXT);
CREATE TABLE IF NOT EXISTS facts (path TEXT NOT NULL REFERENCES sessions(path) ON DELETE CASCADE, key TEXT NOT\
 NULL, at INTEGER NOT NULL, kind TEXT NOT NULL, source TEXT, provider TEXT, model TEXT, input INTEGER, output\
 INTEGER, cache_read INTEGER, cache_write INTEGER, cost REAL, tool TEXT, error INTEGER, layer TEXT, outcome\
 TEXT, duration REAL, worker TEXT, skill TEXT, reference TEXT, target TEXT, command TEXT, cause TEXT);
CREATE TABLE IF NOT EXISTS meta (name TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE INDEX IF NOT EXISTS facts_path ON facts(path);
CREATE INDEX IF NOT EXISTS facts_key ON facts(key);
CREATE TABLE IF NOT EXISTS runs (id TEXT PRIMARY KEY, suite TEXT NOT NULL, status TEXT NOT NULL, created INTEGER NOT NULL, ended INTEGER, pid INTEGER NOT NULL, spec TEXT NOT NULL, error TEXT);
CREATE TABLE IF NOT EXISTS trials (id TEXT PRIMARY KEY, run TEXT NOT NULL REFERENCES runs(id) ON DELETE CASCADE,\
 task TEXT NOT NULL, sha TEXT NOT NULL, config TEXT NOT NULL, provider TEXT NOT NULL, model TEXT NOT NULL, rep\
 INTEGER NOT NULL, status TEXT NOT NULL, stop TEXT, duration_ms INTEGER NOT NULL, turns INTEGER NOT NULL, input\
 INTEGER NOT NULL, output INTEGER NOT NULL, cache_read INTEGER NOT NULL, cache_write INTEGER NOT NULL, cost REAL\
 NOT NULL, tool_calls INTEGER NOT NULL, tool_errors INTEGER NOT NULL, checks TEXT NOT NULL, diff_stat TEXT,\
 error TEXT, mode TEXT, metrics TEXT);
CREATE INDEX IF NOT EXISTS trials_run ON trials(run);
CREATE TABLE IF NOT EXISTS scores (id TEXT PRIMARY KEY, created INTEGER NOT NULL, target TEXT NOT NULL, scorer TEXT NOT NULL, judge TEXT NOT NULL, score REAL NOT NULL, rationale TEXT NOT NULL, findings TEXT NOT NULL, cost REAL NOT NULL);
CREATE INDEX IF NOT EXISTS scores_target ON scores(target);
`;

function open(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(dir, "evals.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=5000; PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON;");
    const version = () => Number(db.prepare("PRAGMA user_version").get()?.user_version ?? 0);
    const causes = () => db.prepare("SELECT value FROM meta WHERE name = 'causes'").get()?.value;
    if (version() !== 8 || causes() !== CAUSES_HASH) transaction(db, () => {
      const found = version();
      if (![0, 1, 2, 3, 4, 5, 6, 7, 8].includes(found)) throw new Error("Unknown evals database schema");
      if (found < 8) db.exec("DROP TABLE IF EXISTS facts; DROP TABLE IF EXISTS sessions;");
      db.exec(SCHEMA);
      // A changed cause list: the index is made anew from the session files.
      if (causes() !== CAUSES_HASH) db.exec("DELETE FROM sessions");
      db.prepare("INSERT OR REPLACE INTO meta VALUES ('causes', ?)").run(CAUSES_HASH);
      // What the dropped tables held stays in free pages until the file is rewritten.
      if (found < 8) db.exec("INSERT OR REPLACE INTO meta VALUES ('scrub', '')");
      db.prepare("INSERT OR IGNORE INTO meta VALUES ('key', ?)").run(randomBytes(32).toString("hex"));
      const cols = new Set((db.prepare("PRAGMA table_info(trials)").all() as { name: string }[]).map((col) => col.name));
      if (!cols.has("mode")) db.exec("ALTER TABLE trials ADD COLUMN mode TEXT");
      if (!cols.has("metrics")) db.exec("ALTER TABLE trials ADD COLUMN metrics TEXT");
      db.exec("PRAGMA user_version=8");
    });
    if (db.prepare("SELECT 1 FROM meta WHERE name = 'scrub'").get()) scrub(db);
    return db;
  } catch (error) { db.close(); throw error; }
}

/**
 * Rewrites the file and empties the WAL, so that nothing of an index that was dropped stays in them. While another
 * connection is in the way, the next open tries again.
 */
function scrub(db: DatabaseSync) {
  try {
    db.exec("VACUUM");
    if (db.prepare("PRAGMA wal_checkpoint(TRUNCATE)").get()!.busy === 0) db.exec("DELETE FROM meta WHERE name = 'scrub'");
  } catch (error) {
    const code = (error as { errcode?: number }).errcode ?? 0;
    if ((code & 0xff) !== 5 && (code & 0xff) !== 6) throw error;
  }
}

/** Opens the database in `dir`, runs `fn` with it, and closes it: each operation holds it only while it runs. */
export function withStore<T>(dir: string, fn: (db: DatabaseSync) => T): T {
  const db = open(dir);
  try { return fn(db); } finally { db.close(); }
}
export async function withStoreAsync<T>(dir: string, fn: (db: DatabaseSync) => Promise<T>): Promise<T> {
  const db = open(dir);
  try { return await fn(db); } finally { db.close(); }
}

/** Runs `fn` in one write transaction; a throw rolls it back. */
export function transaction<T>(db: DatabaseSync, fn: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try { const value = fn(); db.exec("COMMIT"); return value; }
  catch (error) { db.exec("ROLLBACK"); throw error; }
}
