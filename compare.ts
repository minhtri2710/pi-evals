import type { DatabaseSync } from "node:sqlite";
import { compact, money } from "./analytics.ts";

export type Group = { run: string; config: string; model: string; trials: number; passed: number; graded: number; errors: number; costUsd: number; durationMs: number; tokens: number; turns: number; scores: Record<string, { mean: number; n: number }> };

/**
 * One row per run and config: pass rate over trials that ran checks, mean cost, duration, tokens and turns per trial, and
 * the mean of each scorer. Trials a budget or cancel stopped are left out, so they do not count as failures.
 */
export function compareRuns(db: DatabaseSync, runs: string[]): Group[] {
  const marks = runs.map(() => "?").join(", ");
  const known = new Set((db.prepare(`SELECT id FROM runs WHERE id IN (${marks})`).all(...runs) as { id: string }[]).map((row) => row.id));
  const missing = runs.filter((run) => !known.has(run));
  if (missing.length) throw new Error(`no run ${missing.join(", ")}`);
  const rows = db.prepare(`SELECT run, config, provider || '/' || model AS model, COUNT(*) AS trials, SUM(status = 'passed') AS passed, SUM(status IN ('passed', 'failed')) AS graded, SUM(status IN ('error', 'setup_failed', 'timeout', 'turn_limit')) AS errors, AVG(cost) AS costUsd, AVG(duration_ms) AS durationMs, AVG(input + output + cache_read + cache_write) AS tokens, AVG(turns) AS turns FROM trials WHERE run IN (${marks}) AND status NOT IN ('budget', 'cancelled') GROUP BY run, config, model ORDER BY run, config`).all(...runs) as Omit<Group, "scores">[];
  const scores = db.prepare(`SELECT t.run AS run, t.config AS config, s.scorer AS scorer, AVG(s.score) AS mean, COUNT(*) AS n FROM scores s JOIN trials t ON s.target = 'trial:' || t.id WHERE t.run IN (${marks}) AND t.status NOT IN ('budget', 'cancelled') GROUP BY t.run, t.config, s.scorer`).all(...runs) as { run: string; config: string; scorer: string; mean: number; n: number }[];
  return rows.map((row) => ({ ...row, scores: Object.fromEntries(scores.filter((score) => score.run === row.run && score.config === row.config).map((score) => [score.scorer, { mean: score.mean, n: score.n }])) }));
}

const rate = (group: Group) => group.graded ? group.passed / group.graded : undefined;
const pct = (value: number | undefined) => value === undefined ? "-" : `${(value * 100).toFixed(0)}%`;
const signed = (value: number, unit = "") => `${value >= 0 ? "+" : ""}${value.toFixed(unit === "pp" ? 0 : 1)}${unit}`;
const relative = (a: number, b: number) => a ? signed(((b - a) / a) * 100, "%") : "-";

export function formatComparison(groups: Group[]) {
  if (!groups.length) return "No completed trials in these runs.";
  const scorers = [...new Set(groups.flatMap((group) => Object.keys(group.scores)))].sort();
  const lines = groups.map((group) => [
    `${group.run} · ${group.config} (${group.model})`,
    `  trials ${group.trials} · pass ${pct(rate(group))} (${group.passed}/${group.graded}) · errors ${group.errors} · ${money(group.costUsd)}/trial · ${(group.durationMs / 1000).toFixed(0)}s/trial · ${compact(group.tokens)} tokens/trial · ${group.turns.toFixed(1)} turns/trial`,
    ...scorers.map((scorer) => `  ${scorer}: ${group.scores[scorer] ? `${group.scores[scorer]!.mean.toFixed(2)}/10 (n=${group.scores[scorer]!.n})` : "-"}`),
  ].join("\n"));
  if (groups.length === 2) {
    const [a, b] = groups as [Group, Group];
    const ra = rate(a), rb = rate(b);
    lines.push([
      `Delta, ${b.run === a.run ? b.config : `${b.run} ${b.config}`} vs ${a.run === b.run ? a.config : `${a.run} ${a.config}`}:`,
      `  pass ${ra === undefined || rb === undefined ? "-" : signed((rb - ra) * 100, "pp")} · cost ${relative(a.costUsd, b.costUsd)} · duration ${relative(a.durationMs, b.durationMs)} · tokens ${relative(a.tokens, b.tokens)}`,
      ...scorers.filter((scorer) => a.scores[scorer] && b.scores[scorer]).map((scorer) => `  ${scorer} ${signed(b.scores[scorer]!.mean - a.scores[scorer]!.mean)}`),
    ].join("\n"));
  }
  lines.push("Small samples: treat differences of a few trials as noise; add repetitions before drawing conclusions.");
  return lines.join("\n\n");
}
