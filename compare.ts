import type { DatabaseSync } from "node:sqlite";
import { compact, money } from "./analytics.ts";
import type { TrialMetrics } from "./metrics.ts";

export type Group = {
  run: string;
  config: string;
  model: string;
  mode?: string;
  trials: number;
  passed: number;
  graded: number;
  errors: number;
  costUsd: number;
  judgeCostUsd?: number;
  durationMs: number;
  tokens: number;
  turns: number;
  costPerSuccess?: number;
  tokensPerSuccess?: number;
  falseCompletions?: number;
  falseCompletionRate?: number;
  timeToVerifiedMs?: number;
  meanFixRounds?: number;
  meanUsefulHandoffs?: number;
  meanDuplicateWork?: number;
  meanIdleMs?: number;
  scores: Record<string, { mean: number; n: number }>;
};

const mean = (values: number[]) => values.length ? values.reduce((sum, value) => sum + value, 0) / values.length : undefined;
const finite = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

/**
 * One row per run and config: pass rate over trials that ran checks (one its time or turn limit or its config's own cap stopped did not pass), mean cost, duration, tokens and turns per trial,
 * cost and tokens per passing trial (when at least one passed), §7 swarm metrics when recorded, and the mean of each
 * scorer. Trials the suite budget or a cancel stopped are left out, so they do not count as failures.
 */
export function compareRuns(db: DatabaseSync, runs: string[]): Group[] {
  const marks = runs.map(() => "?").join(", ");
  const known = new Set((db.prepare(`SELECT id FROM runs WHERE id IN (${marks})`).all(...runs) as { id: string }[]).map((row) => row.id));
  const missing = runs.filter((run) => !known.has(run));
  if (missing.length) throw new Error(`no run ${missing.join(", ")}`);
  const rows = db
    .prepare(
      `SELECT run, config, provider || '/' || model AS model, COUNT(*) AS trials, SUM(status = 'passed') AS passed,\
 SUM(status IN ('passed', 'failed') OR (status IN ('timeout', 'turn_limit', 'config_budget') AND checks <> '[]')) AS graded,\
 SUM(status IN ('error', 'setup_failed', 'timeout', 'turn_limit', 'config_budget')) AS errors, AVG(cost) AS costUsd,\
 AVG(duration_ms) AS durationMs, AVG(input + output + cache_read + cache_write) AS tokens, AVG(turns) AS turns,\
 SUM(cost) AS totalCost, SUM(input + output + cache_read + cache_write) AS totalTokens FROM trials WHERE run IN\
 (${marks}) AND status NOT IN ('budget', 'cancelled') GROUP BY run, config, model ORDER BY run, config`
    ).all(...runs) as (Omit<Group, "scores" | "costPerSuccess" | "tokensPerSuccess"> & { totalCost: number; totalTokens: number })[];
  const detailRows = db
    .prepare(
      `SELECT run, config, provider || '/' || model AS model, mode, metrics FROM trials WHERE run IN (${marks}) AND status NOT IN ('budget', 'cancelled')`
    ).all(...runs) as { run: string; config: string; model: string; mode: string | null; metrics: string | null }[];
  const scores = db
    .prepare(
      `SELECT t.run AS run, t.config AS config, s.scorer AS scorer, AVG(s.score) AS mean, COUNT(*) AS n FROM scores s\
 JOIN trials t ON s.target = 'trial:' || t.id WHERE t.run IN (${marks}) AND t.status NOT IN ('budget', 'cancelled') GROUP BY t.run, t.config, s.scorer`
    ).all(...runs) as { run: string; config: string; scorer: string; mean: number; n: number }[];
  const judgeCosts = db
    .prepare(
      `SELECT t.run AS run, t.config AS config, t.provider || '/' || t.model AS model, SUM(s.cost) AS judgeCostUsd\
 FROM scores s JOIN trials t ON s.target = 'trial:' || t.id WHERE t.run IN (${marks}) AND t.status NOT IN ('budget', 'cancelled') GROUP BY t.run, t.config, model`
    ).all(...runs) as { run: string; config: string; model: string; judgeCostUsd: number }[];
  return rows.map(({ totalCost, totalTokens, ...row }) => {
    const details = detailRows.filter((item) => item.run === row.run && item.config === row.config && item.model === row.model);
    const judgeCostUsd = judgeCosts.find((item) => item.run === row.run && item.config === row.config && item.model === row.model)?.judgeCostUsd;
    const modes = new Set(details.map((item) => item.mode).filter((mode): mode is string => typeof mode === "string" && mode.length > 0));
    const parsed: Partial<TrialMetrics>[] = [];
    for (const item of details) {
      if (!item.metrics) continue;
      try {
        const value = JSON.parse(item.metrics);
        if (value && typeof value === "object" && !Array.isArray(value)) parsed.push(value as Partial<TrialMetrics>);
      } catch { /* ignore malformed metrics json */ }
    }
    const falseFlags = parsed.filter((item) => typeof item.falseCompletion === "boolean");
    const falseCompletions = falseFlags.length ? falseFlags.filter((item) => item.falseCompletion === true).length : undefined;
    const falseCompletionRate = falseCompletions !== undefined ? falseCompletions / falseFlags.length : undefined;
    const timeToVerifiedMs = mean(parsed.map((item) => item.timeToVerifiedMs).filter(finite));
    const meanFixRounds = mean(parsed.map((item) => item.fixRounds).filter(finite));
    const meanUsefulHandoffs = mean(parsed.map((item) => item.usefulHandoffs).filter(finite));
    const meanDuplicateWork = mean(parsed.map((item) => item.duplicateWork).filter(finite));
    const meanIdleMs = mean(parsed.map((item) => item.idleMs).filter(finite));
    return {
      ...row,
      ...(judgeCostUsd !== undefined ? { judgeCostUsd } : {}),
      ...(modes.size === 1 ? { mode: [...modes][0]! } : {}),
      ...(row.passed > 0 ? { costPerSuccess: totalCost / row.passed, tokensPerSuccess: totalTokens / row.passed } : {}),
      ...(falseCompletions !== undefined ? { falseCompletions, falseCompletionRate } : {}),
      ...(timeToVerifiedMs !== undefined ? { timeToVerifiedMs } : {}),
      ...(meanFixRounds !== undefined ? { meanFixRounds } : {}),
      ...(meanUsefulHandoffs !== undefined ? { meanUsefulHandoffs } : {}),
      ...(meanDuplicateWork !== undefined ? { meanDuplicateWork } : {}),
      ...(meanIdleMs !== undefined ? { meanIdleMs } : {}),
      scores: Object.fromEntries(scores.filter((score) => score.run === row.run && score.config === row.config).map((score) => [score.scorer, { mean: score.mean, n: score.n }])),
    };
  });
}

const rate = (group: Group) => group.graded ? group.passed / group.graded : undefined;
const pct = (value: number | undefined) => value === undefined ? "-" : `${(value * 100).toFixed(0)}%`;
const signed = (value: number, unit = "") => `${value >= 0 ? "+" : ""}${value.toFixed(unit === "pp" ? 0 : 1)}${unit}`;
const relative = (a: number, b: number) => a ? signed(((b - a) / a) * 100, "%") : "-";
const labelFor = (a: Group, b: Group) => b.run === a.run ? b.config : `${b.run} ${b.config}`;
const metricsLine = (group: Group) => {
  const parts: string[] = [];
  if (group.falseCompletions !== undefined && group.falseCompletionRate !== undefined) parts.push(`false-done ${group.falseCompletions} (${pct(group.falseCompletionRate)})`);
  if (group.timeToVerifiedMs !== undefined) parts.push(`verified ${(group.timeToVerifiedMs / 1000).toFixed(1)}s`);
  if (group.meanFixRounds !== undefined) parts.push(`fix ${group.meanFixRounds.toFixed(1)}`);
  if (group.meanUsefulHandoffs !== undefined) parts.push(`handoffs ${group.meanUsefulHandoffs.toFixed(1)}`);
  if (group.meanDuplicateWork !== undefined) parts.push(`dup ${group.meanDuplicateWork.toFixed(1)}`);
  if (group.meanIdleMs !== undefined) parts.push(`idle ${(group.meanIdleMs / 1000).toFixed(1)}s`);
  return parts.length ? `  metrics: ${parts.join(" · ")}` : undefined;
};
const deltaLine = (a: Group, b: Group, scorers: string[]) => {
  const ra = rate(a), rb = rate(b);
  const perSuccess = a.costPerSuccess !== undefined && b.costPerSuccess !== undefined ? ` · cost/pass ${relative(a.costPerSuccess, b.costPerSuccess)}` : "";
  const tokensPerSuccess = a.tokensPerSuccess !== undefined && b.tokensPerSuccess !== undefined ? ` · tokens/pass ${relative(a.tokensPerSuccess, b.tokensPerSuccess)}` : "";
  return [
    `  pass ${ra === undefined || rb === undefined ? "-" : signed((rb - ra) * 100, "pp")} · cost ${relative(a.costUsd,
      b.costUsd)} · duration ${relative(a.durationMs, b.durationMs)} · tokens ${relative(a.tokens, b.tokens)}${perSuccess}${tokensPerSuccess}`,
    ...scorers.filter((scorer) => Object.hasOwn(a.scores, scorer) && Object.hasOwn(b.scores, scorer)).map((scorer) => `  ${scorer} ${signed(b.scores[scorer]!.mean - a.scores[scorer]!.mean)}`),
  ];
};

export function formatComparison(groups: Group[]) {
  if (!groups.length) return "No completed trials in these runs.";
  const scorers = [...new Set(groups.flatMap((group) => Object.keys(group.scores)))].sort();
  const lines = groups.map((group) => {
    const extra = metricsLine(group);
    return [
      `${group.run} · ${group.config} (${group.model}${group.mode ? ` · ${group.mode}` : ""})`,
      `  trials ${group.trials} · pass ${pct(rate(group))} (${group.passed}/${group.graded}) · errors ${group.errors} · ${
        money(group.costUsd)}/trial${group.judgeCostUsd && group.judgeCostUsd > 0 ? ` + judge ${money(group.judgeCostUsd)}` : ""} · ${
        (group.durationMs / 1000).toFixed(0)}s/trial · ${compact(group.tokens)} tokens/trial · ${group.turns.toFixed(1)} turns/trial${
        group.costPerSuccess !== undefined && group.tokensPerSuccess !== undefined ? ` · ${money(group.costPerSuccess)}/pass · ${compact(group.tokensPerSuccess)} tokens/pass` : ""}`,
      ...(extra ? [extra] : []),
      ...scorers.map((scorer) => `  ${scorer}: ${Object.hasOwn(group.scores, scorer) ? `${group.scores[scorer]!.mean.toFixed(2)}/10 (n=${group.scores[scorer]!.n})` : "-"}`),
    ].join("\n");
  });
  if (groups.length === 2) {
    const [a, b] = groups as [Group, Group];
    lines.push([`Delta, ${labelFor(a, b)} vs ${labelFor(b, a)}:`, ...deltaLine(a, b, scorers)].join("\n"));
  } else if (groups.length > 2) {
    const [baseline, ...rest] = groups as [Group, ...Group[]];
    lines.push([
      `Deltas vs ${baseline.run} ${baseline.config}:`,
      ...rest.flatMap((group) => [`${labelFor(baseline, group)}:`, ...deltaLine(baseline, group, scorers)]),
    ].join("\n"));
  }
  lines.push("Small samples: treat differences of a few trials as noise; add repetitions before drawing conclusions.");
  return lines.join("\n\n");
}
