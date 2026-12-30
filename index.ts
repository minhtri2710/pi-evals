import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { StringEnum, type Api, type Model } from "@earendil-works/pi-ai";
import { formatSize, type ExtensionAPI, type ExtensionContext, getAgentDir, ModelRuntime, parseSessionEntries, SessionManager, truncateHead, type UsageRecord } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { observeTools } from "./evidence.ts";
import { errorStats, formatErrors, formatSessions, formatSummary, formatTools, formatSkills, indexSessions, sessionStats, skillStats, summary, toolStats, type Group, type Filter, type CurrentSession } from "./analytics.ts";
import { parseModel } from "@minhtri2710/pi-durable-shared/model";
import { bridgeRuntime } from "@minhtri2710/pi-durable-shared/isolated-session";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { RELOAD_GRACE_MS } from "@minhtri2710/pi-durable-shared/reload-grace";
import { activeRuns, cancelRun, endRuns, preflight, reapRuns, runBenchmark, saveScore } from "./bench.ts";
import { compareRuns, formatComparison } from "./compare.ts";
import { listSuites, loadScorers, loadSuite } from "./definitions.ts";
import { digest, judge } from "./judge.ts";
import { withStore, withStoreAsync } from "./store.ts";

/** Codemode reaches these tools as one deferred namespace: the prompt lists a line for it, and api() shows the tools. */
const TOOL_EXPOSURE = {
  exposure: "deferred" as const,
  namespace: {
    name: "eval",
    description:
      "Global Pi analytics across all sessions (usage, cost, tool errors), LLM-judged scoring of a session, benchmark suites that compare model configs on pinned tasks, and run comparison.",
    instructions:
      "eval_read is free and read-only. eval_score and eval_benchmark spend model tokens and ask the user first; definitions live in the agent dir's evals/ (scorers/<name>.md, suites/<suite>/suite.yaml and tasks/<task>.yaml)."
  }
};
const PERIOD = /^(\d{1,4})([hdw])$/;
const UNIT = { h: 3_600_000, d: 86_400_000, w: 604_800_000 } as const;
const MAX_LIMIT = 200;
/** How long leaving a session waits for its cancelled run to stop its VM and remove its files. */
const SHUTDOWN_MS = 5000;

export const evalsDir = () => join(getAgentDir(), "evals");
const expandTilde = (path: string) => (path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);
/** Where Pi keeps session files: the same order Pi resolves it (environment, then the sessionDir setting, then the agent dir). */
export const sessionsRoot = (settings: { sessionDir?: unknown }) => {
  const envDir = process.env.PI_CODING_AGENT_SESSION_DIR;
  if (envDir) return expandTilde(envDir);
  return typeof settings.sessionDir === "string" && settings.sessionDir ? expandTilde(settings.sessionDir) : join(getAgentDir(), "sessions");
};
/** Rows of store.ts's runs, trials and scores tables, as the views read them. */
type RunRow = { id: string; suite: string; status: string; created: number; error: string | null };
type RunSummaryRow = RunRow & { trials: number; cost: number };
type TrialRow = {
  id: string;
  task: string;
  config: string;
  provider: string;
  model: string;
  rep: number;
  status: string;
  turns: number;
  tool_calls: number;
  tool_errors: number;
  cost: number;
  duration_ms: number;
  diff_stat: string | null;
  checks: string;
  error: string | null
};
type ScoreRow = { created: number; target: string; scorer: string; judge: string; score: number; rationale: string; findings: string };
/** The model a judge spec names, if the session's registry has it. */
const judgeModel = (registry: ExtensionContext["modelRegistry"], spec: string) => {
  const parsed = parseModel(spec);
  return parsed ? registry.find(parsed.provider, parsed.modelId) : undefined;
};
const message = (error: unknown) => error instanceof Error ? error.message : String(error);
const text = (value: string) => {
  const truncated = truncateHead(value);
  if (!truncated.truncated) return { content: [{ type: "text" as const, text: value }], details: undefined };
  const note = truncated.firstLineExceedsLimit
    ? `[Output truncated: first line exceeds ${formatSize(truncated.maxBytes)} (${formatSize(truncated.totalBytes)} total)]`
    : `[Output truncated: showing ${truncated.outputLines} of ${truncated.totalLines} lines (${formatSize(truncated.outputBytes)} of ${formatSize(truncated.totalBytes)})]`;
  return { content: [{ type: "text" as const, text: truncated.content ? `${truncated.content}\n\n${note}` : note }], details: { truncation: truncated } };
};

/** The time filter of a period like 7d, 24h or 4w, or all time for "all". */
export function periodFilter(period: string | undefined, project: string | undefined, now = Date.now()): Filter & { label: string } {
  const value = period ?? "30d";
  if (value === "all") return { label: "all time", ...(project ? { project } : {}) };
  const match = PERIOD.exec(value);
  if (!match) throw new Error(`period must look like 24h, 7d, 4w or all, not ${value}`);
  return { sinceMs: now - Number(match[1]) * UNIT[match[2] as keyof typeof UNIT], label: `last ${value}`, ...(project ? { project } : {}) };
}


/** The id and active-branch messages of a stored session, read from its file without opening it through SessionManager (which may rewrite it). */
export async function storedSession(path: string) {
  const entries = parseSessionEntries(await readFile(path, "utf8"));
  const header = entries.find((entry) => entry.type === "session") as { id?: string; cwd?: string } | undefined;
  if (!header?.id) throw new Error(`${path} is not a Pi session file`);
  return { id: header.id, messages: SessionManager.inMemory(header.cwd || process.cwd(), undefined, entries).buildSessionContext().messages };
}

type Use = (pi: ExtensionAPI, ctx: ExtensionContext) => void;
/**
 * The instance a /reload put in place of the last one (`next`), and, while the reload is under way, what is kept for it
 * and the timer that cancels the runs when none comes: the reload turned this extension off, and its commands with it.
 */
const reloaded = processState("pi-evals.reloaded", (): { next?: { pi: ExtensionAPI; ctx: ExtensionContext }; waiting?: Use[]; orphaned?: ReturnType<typeof setTimeout> } => ({}));
/**
 * Does `use` with the pi and ctx a run was started with. A /reload keeps the run but makes both throw: then the instance
 * that replaced them does it, once it has started. Never throws.
 */
function reach(pi: ExtensionAPI, ctx: ExtensionContext, use: Use) {
  try { return use(pi, ctx); } catch {}
  if (reloaded.waiting) reloaded.waiting.push(use);
  else if (reloaded.next) try { use(reloaded.next.pi, reloaded.next.ctx); } catch {}
}

/** Asks the user before anything is spent; without a UI it refuses: spending is never unattended. */
async function approve(ctx: ExtensionContext, title: string, body: string, signal?: AbortSignal) {
  if (!ctx.hasUI) throw new Error("This spends model tokens and needs the user's approval, which is not possible without a UI.");
  const ok = await ctx.ui.confirm(title, body, { signal });
  signal?.throwIfAborted();
  if (!ok) throw new Error("The user declined.");
}

const VIEWS = ["summary", "tools", "errors", "skills", "sessions", "suites", "scorers", "runs", "run", "scores"] as const;
const GROUPS: readonly Group[] = ["tool", "model", "extension", "worker"];
const ReadSchema = Type.Object({
  view: Type.Unsafe<(typeof VIEWS)[number]>(
    StringEnum(VIEWS, {
      description:
        "summary: usage, cost and errors by model and source, and model fallbacks; tools: layers, outcomes and p50/p95" +
          " latency; errors: failed calls by cause, host and layer, exit codes apart; skills: load and reference receipts; sessions: recent sessions; suites/scorers: definitions; runs:" +
          " benchmark runs; run: one run's trials; scores: stored scores"
    })),
  group: Type.Optional(Type.Unsafe<Group>(StringEnum(GROUPS, { description: "tools: further split by provider/model, extension or worker host" }))),
  period: Type.Optional(Type.String({ description: "summary/tools/errors/skills/sessions: 24h, 7d, 4w or all (default 30d)" })),
  project: Type.Optional(Type.String({ maxLength: 500, description: "summary/tools/errors/skills/sessions: only sessions whose cwd contains this text" })),
  id: Type.Optional(Type.String({ maxLength: 200, description: "run: the run id; scores: a target (session:<id> or trial:<id>)" })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: MAX_LIMIT, description: "errors/sessions/runs/scores: how many rows (errors: of causes and of exit codes each; default 20)" })),
});
const ScoreSchema = Type.Object({
  scorers: Type.Array(Type.String({ maxLength: 64 }), { minItems: 1, maxItems: 10, description: "Scorer names from evals/scorers/<name>.md" }),
  session: Type.Optional(Type.String({ maxLength: 4096, description: "A session id or .jsonl path to score; the current session when omitted" })),
  judge: Type.Optional(Type.String({ maxLength: 200, description: "provider/model of the judge; else the scorer's judge, else the session's model" })),
});
const BenchSchema = Type.Object({ suite: Type.String({ maxLength: 64, description: "Suite name under evals/suites/" }) });
const CompareSchema = Type.Object({ runs: Type.Array(Type.String({ maxLength: 200 }), { minItems: 1, maxItems: 10, description: "Run ids; one run compares its configs" }) });
const CancelSchema = Type.Object({ id: Type.Optional(Type.String({ maxLength: 200, description: "The run to cancel; all running ones of this process when omitted" })) });

export default function (pi: ExtensionAPI) {
  observeTools(pi);
  /** Indexes new and changed session files, then answers `fn` from the index. One pass runs at a time per process. */
  let indexing: Promise<unknown> = Promise.resolve();
  /** Where the current session is stored, which --session-dir or opening it by path puts outside the sessions folder. */
  let current: CurrentSession | undefined;
  async function withIndex<T>(signal: AbortSignal | undefined, fn: (db: import("node:sqlite").DatabaseSync) => T): Promise<T> {
    const root = sessionsRoot(pi.getSettings() as { sessionDir?: unknown });
    const pass = indexing.catch(() => {}).then(() => withStoreAsync(evalsDir(), (db) => indexSessions(db, root, signal, undefined, current)));
    indexing = pass;
    await pass;
    return withStore(evalsDir(), fn);
  }
  const spend = (kind: string, ctx: ExtensionContext) => (provider: string, model: string, usage: UsageRecord["usage"]) => reach(pi, ctx, (pi) => pi.appendUsage({ kind, provider, model, usage }));

  async function read(params: { view: string; group?: Group; period?: string; project?: string; id?: string; limit?: number }, ctx: ExtensionContext, signal?: AbortSignal): Promise<string> {
    const limit = params.limit ?? 20;
    switch (params.view) {
      case "summary": { const filter = periodFilter(params.period, params.project); return formatSummary(await withIndex(signal, (db) => summary(db, filter)), filter.label + (params.project ? ` · project ~ ${params.project}` : "")); }
      case "tools": { const filter = periodFilter(params.period, params.project); return formatTools(await withIndex(signal, (db) => toolStats(db, filter, params.group))); }
      case "errors": { const filter = periodFilter(params.period, params.project); return formatErrors(await withIndex(signal, (db) => errorStats(db, filter, limit)), filter.label + (params.project ? ` · project ~ ${params.project}` : "")); }
      case "skills": { const filter = periodFilter(params.period, params.project); return formatSkills(await withIndex(signal, (db) => skillStats(db, filter))); }
      case "sessions": { const filter = periodFilter(params.period, params.project); return formatSessions(await withIndex(signal, (db) => sessionStats(db, filter, limit))); }
      case "suites": {
        const names = await listSuites(evalsDir());
        if (!names.length) return `No suites in ${join(evalsDir(), "suites")}.`;
        const lines = await Promise.all(names.map(async (name) => {
          try {
            const { suite } = await loadSuite(evalsDir(), name);
            return `${name}: ${suite.tasks.length} tasks × ${suite.configs.length} configs × ${suite.repetitions} reps · budget $${suite.limits.maxCostUsd}${suite.description ? ` · ${suite.description}` : ""}`;
          }
          catch (error) { return `${name}: INVALID · ${message(error)}`; }
        }));
        return lines.join("\n");
      }
      case "scorers": {
        const scorers = await loadScorers(evalsDir());
        return scorers.size ? [...scorers.values()].map((scorer) => `${scorer.name}: ${scorer.description}${!scorer.judge ? "" : judgeModel(ctx.modelRegistry, scorer.judge) ? ` · judge ${scorer.judge}` : ` · judge model ${scorer.judge} is not known`}`).join("\n") : `No scorers in ${join(evalsDir(), "scorers")}.`;
      }
      case "runs": {
        reapRuns(evalsDir());
        const rows = withStore(
          evalsDir(), (
          db) =>
            db
              .prepare(
                "SELECT r.id AS id, r.suite AS suite, r.status AS status, r.created AS created, r.error AS error, COUNT(t.id) AS" +
                  " trials, COALESCE(SUM(t.cost),0) AS cost FROM runs r LEFT JOIN trials t ON t.run = r.id GROUP BY r.id ORDER BY" +
                  " r.created DESC LIMIT ?"
              ).all(limit) as RunSummaryRow[]);
        return rows.length
          ? rows
              .map((
                row) =>
                  `${row.id} · ${row.suite} · ${row.status} · ${row.trials} trials · $${row.cost.toFixed(4)} · ${new Date(row.created).toISOString().slice(0, 16)}${row.error ? ` · ${row.error}` : ""}`
              ).join("\n")
          : "No benchmark runs.";
      }
      case "run": {
        if (!params.id) throw new Error("view run needs id");
        reapRuns(evalsDir());
        return withStore(evalsDir(), (db) => {
          const run = db.prepare("SELECT * FROM runs WHERE id = ?").get(params.id!) as RunRow | undefined;
          if (!run) throw new Error(`no run ${params.id}`);
          const trials = db.prepare("SELECT * FROM trials WHERE run = ? ORDER BY rowid").all(params.id!) as TrialRow[];
          const scores = db
            .prepare(
              "SELECT s.target AS target, s.scorer AS scorer, s.score AS score FROM scores s JOIN trials t ON s.target = 'trial:' || t.id WHERE t.run = ?"
            ).all(params.id!) as Pick<ScoreRow, "target" | "scorer" | "score">[];
          return [`${run.id} · suite ${run.suite} · ${run.status}${run.error ? ` · ${run.error}` : ""}`, ...trials.map((trial) => {
            const own = scores.filter((score) => score.target === `trial:${trial.id}`).map((score) => `${score.scorer} ${score.score}`).join(", ");
            const checks = (JSON.parse(trial.checks) as { command: string; code: number }[]).map((check) => `${check.code === 0 ? "ok" : `exit ${check.code}`} ${check.command}`).join("; ");
            return `${trial.id} ${trial.task} · ${trial.config} (${trial.provider}/${trial.model}) rep ${trial.rep}: ${trial
              .status} · ${trial.turns} turns · ${trial.tool_calls} tools (${trial.tool_errors} err) · $${trial.cost.toFixed(4)} · ${(trial
              .duration_ms / 1000).toFixed(0)}s${trial.diff_stat ? ` · ${trial.diff_stat}` : ""}${checks ? `\n  checks: ${checks}` : ""}${own ? `\n  scores: ${own}` : ""}${trial.error ? `\n  error: ${trial.error}` : ""}`;
          })].join("\n");
        });
      }
      case "scores": {
        const rows = withStore(
          evalsDir(), (
          db) =>
            (params.id
              ? db.prepare("SELECT * FROM scores WHERE target = ? ORDER BY created DESC LIMIT ?").all(params.id, limit)
              : db.prepare("SELECT * FROM scores ORDER BY created DESC LIMIT ?").all(limit)) as ScoreRow[]);
        return rows.length
          ? rows
              .map((
                row) =>
                  `${new Date(row.created).toISOString().slice(0, 16)} ${row.target} · ${row.scorer} ${row.score}/10 by ${row.judge} · ${row.rationale}${JSON.parse(
                    row.findings
                    ).map((item: string) => `\n  - ${item}`)
                    .join("")}`
              ).join("\n")
          : "No scores.";
      }
      default: throw new Error(`unknown view ${params.view}`);
    }
  }

  async function score(params: { scorers: string[]; session?: string; judge?: string }, ctx: ExtensionContext, signal?: AbortSignal, onUpdate?: (line: string | undefined) => void) {
    const all = await loadScorers(evalsDir());
    const picked = params.scorers.map((name) => all.get(name) ?? (() => { throw new Error(`no scorer ${name} in ${join(evalsDir(), "scorers")}`); })());
    let target: string, messages: readonly unknown[];
    if (!params.session) { target = `session:${ctx.sessionManager.getSessionId()}`; messages = ctx.sessionManager.buildSessionProjection().messages; }
    else {
      const path = params.session.endsWith(".jsonl") ? params.session : await withIndex(signal, (db) => {
        const exact = db.prepare("SELECT path FROM sessions WHERE id = ?").get(params.session!) as { path: string } | undefined;
        if (exact) return exact.path;
        const escaped = params.session!.replace(/[\\%_]/g, (c) => `\\${c}`);
        const matches = db.prepare("SELECT id, path FROM sessions WHERE id LIKE ? ESCAPE '\\' ORDER BY created DESC LIMIT 10").all(`${escaped}%`) as { id: string; path: string }[];
        if (matches.length === 1) return matches[0]!.path;
        if (matches.length > 1) throw new Error(`ambiguous session prefix ${params.session}: matches ${matches.map((row) => row.id).join(", ")}`);
        return undefined;
      });
      if (!path) throw new Error(`no session ${params.session}`);
      const stored = await storedSession(path);
      target = `session:${stored.id}`;
      messages = stored.messages;
    }
    const transcript = digest(messages);
    if (!transcript.trim()) throw new Error("the session has nothing to score");
    const judges = picked.map((scorer) => {
      const spec = params.judge ?? scorer.judge ?? (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined);
      if (!spec) throw new Error(`scorer ${scorer.name} has no judge and the session has no model`);
      const model = judgeModel(ctx.modelRegistry, spec);
      if (!model) throw new Error(`judge model ${spec} is not known`);
      return { scorer, model: model as Model<Api> };
    });
    await approve(
      ctx,
      "Score with an LLM judge?",
      `${target}: ${judges.map(({ scorer, model }) => `${scorer.name} by ${model.provider}/${model.id}`).join(", ")}.\nThe transcript (about ${Math.ceil(transcript.length / 4)} tokens) is sent to each judge.`,
      signal);
    const lines: string[] = [];
    try {
      for (const { scorer, model } of judges) {
        signal?.throwIfAborted();
        onUpdate?.(`judging ${scorer.name} by ${model.provider}/${model.id}`);
        const verdict = await judge(async (m, context, abort) => {
          const answer = await ctx.modelRegistry.complete(m, context, { signal: abort });
          if (answer.usage) spend("eval-judge", ctx)(m.provider, m.id, answer.usage);
          return answer;
        }, model, scorer, transcript, signal);
        saveScore(evalsDir(), target, scorer.name, `${model.provider}/${model.id}`, verdict);
        lines.push(`${scorer.name}: ${verdict.score}/10 · ${verdict.rationale}${verdict.findings.map((item) => `\n  - ${item}`).join("")}`);
      }
    } finally { onUpdate?.(undefined); }
    return `${target}\n${lines.join("\n")}\n(Judge output is model opinion, not verification.)`;
  }

  /** Checks the suite and asks the user; the function it returns runs it. */
  async function benchmark(params: { suite: string }, ctx: ExtensionContext, signal?: AbortSignal, onUpdate?: (line: string) => void) {
    const { suite, scorers } = await loadSuite(evalsDir(), params.suite);
    const runtime = await bridgeRuntime(ModelRuntime, ctx.modelRegistry);
    await preflight(runtime, suite, scorers, signal);
    const trials = suite.tasks.length * suite.configs.length * suite.repetitions;
    await approve(
      ctx,
      `Run benchmark ${suite.name}?`,
      [
        `${trials} trials: ${suite.tasks.length} tasks × ${suite.configs.length} configs (${suite.configs.map((config) => `${config.name}=${config.model}/${config.thinking}`).join(", ")}) × ${suite.repetitions} reps.`,
        `Budget $${suite.limits.maxCostUsd} for trials and judges; ${suite.limits.maxTurns} turns and ${suite.limits.trialMinutes} min per trial.`,
        `Scorers: ${scorers.map((scorer) => scorer.name).join(", ") || "none"}.`,
        `Each trial runs in a temporary clone. Setup, the agent's bash and the checks run in Gondolin microVMs that see\
 only the clone: setup with public HTTP(S) to fetch dependencies, the agent without network, checks${suite.tasks.some((task) => task.network) ? " with public HTTP(S) for tasks with network: true" : " without network"}.`
      ].join("\n"),
      signal);
    return async () => {
      const outcome = await runBenchmark({ dataDir: evalsDir(), runtime, report: spend("eval-benchmark", ctx), onProgress: onUpdate }, suite, scorers, signal);
      const counts = outcome.trials.reduce<Record<string, number>>((acc, trial) => ({ ...acc, [trial.status]: (acc[trial.status] ?? 0) + 1 }), {});
      return `${outcome.id} · ${outcome.status} · $${outcome.spentUsd.toFixed(4)} spent · ${
        Object.entries(counts)
          .map(([status, n]) => `${status} ${n}`)
          .join(", ") || "no trials"
      }${outcome.error ? `\n${outcome.error}` : ""}\n\n${outcome.trials.length ? formatComparison(withStore(evalsDir(), (db) => compareRuns(db, [outcome.id]))) : ""}`;
    };
  }

  pi.registerTool({ ...TOOL_EXPOSURE, name: "eval_read", label: "Evals Read", annotations: { readOnlyHint: true },
    description:
      "Read Pi analytics and eval records without spending tokens. Analytics index every session file under the" +
        " sessions directory (it keeps numbers, names, the program and subcommand names of bash commands, each session's file path and folder, and causes from a fixed list; an error not on the list is kept as a keyed fingerprint of its shape, never its text); usage follows Pi's totals (assistant messages," +
        " appendUsage entries such as teamwork/swarm/workflow/executor workers, tool-reported usage, compaction and" +
        " branch summaries), and an entry a fork copied is counted once. Views: summary, tools (group by" +
        " tool/model/extension/worker), errors (by cause), skills, sessions (period 24h/7d/4w/all, project filter), suites, scorers, runs," +
        " run (id), scores (id = session:<id> or trial:<id>).",
    parameters: ReadSchema,
    async execute(_id, params, signal, _onUpdate, ctx) { return text(await read(params, ctx, signal)); } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "eval_score", label: "Evals Score", annotations: { openWorldHint: true },
    description:
      "Score a session's transcript with LLM-judge scorers (evals/scorers/<name>.md). Spends tokens: the user approves" +
        " each call. The current session by default, or another by id or .jsonl path. The score is stored and readable" +
        " with eval_read view scores.",
    parameters: ScoreSchema,
    async execute(_id, params, signal, onUpdate, ctx) { return text(await score(params, ctx, signal, (line) => line && onUpdate?.({ content: [{ type: "text", text: line }], details: undefined }))); } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "eval_benchmark", label: "Evals Benchmark", annotations: { openWorldHint: true, destructiveHint: false },
    description:
      "Run a benchmark suite (evals/suites/<suite>/): every task × config × repetition in a temporary clone of the" +
        " task repo at its pinned commit, with a bare SDK session (no extensions, skills or context files) and the task's" +
        " tools, then the task's checks and the suite's scorers. Validated first (models, credentials, prices, commits)," +
        " then the user approves; stops at the suite's budget, turn and time limits; eval_cancel or aborting this call" +
        " cancels it. One run at a time.",
    parameters: BenchSchema,
    async execute(_id, params, signal, onUpdate, ctx) { const run = await benchmark(params, ctx, signal, (line) => onUpdate?.({ content: [{ type: "text", text: line }], details: undefined })); return text(await run()); } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "eval_compare", label: "Evals Compare", annotations: { readOnlyHint: true },
    description:
      "Compare benchmark runs: per run and config, pass rate over trials with checks, errors, mean cost, duration," +
        " tokens and turns, and mean score per scorer; with two groups or more, the deltas from the first. Trials stopped by the suite budget or" +
        " a cancel are left out.",
    parameters: CompareSchema,
    async execute(_id, params) { return text(formatComparison(withStore(evalsDir(), (db) => compareRuns(db, params.runs)))); } });
  pi.registerTool({ ...TOOL_EXPOSURE, name: "eval_cancel", label: "Evals Cancel", annotations: { destructiveHint: false, idempotentHint: true },
    description: "Cancel a running benchmark of this process (all of them when id is omitted): the trial in flight is aborted with its commands, and the run is stored as cancelled.",
    parameters: CancelSchema,
    async execute(_id, params) {
      const ids = params.id ? [params.id] : activeRuns();
      const cancelled = ids.filter(cancelRun);
      return text(cancelled.length ? `Cancelling ${cancelled.join(", ")}.` : params.id ? `No running benchmark ${params.id} in this process.` : "No running benchmarks.");
    } });

  const USAGE =
    "Usage: /evals dashboard [period] [project] · /evals [summary|errors|skills|sessions] [period] · /evals tools [period]" +
      " [tool|model|extension|worker] · /evals suites|scorers|runs · /evals run <id> · /evals compare <run> [run…] ·" +
      " /evals benchmark <suite> · /evals score <scorer>[,<scorer>…] · /evals cancel [id]";
  pi.registerCommand("evals", { description: "Pi analytics and evals: dashboard, summary, tools, errors, skills, sessions, suites, scorers, runs, run, compare, benchmark, score, cancel", getArgumentCompletions: (prefix) => {
    const values = ["dashboard", "summary", "tools", "errors", "skills", "sessions", "suites", "scorers", "runs", "run", "compare", "benchmark", "score", "cancel"];
    const hits = values.filter((value) => value.startsWith(prefix));
    return hits.length ? hits.map((value) => ({ value, label: value })) : null;
  }, handler: async (args, ctx) => {
    const [verb = "summary", ...rest] = args.trim().split(/\s+/).filter(Boolean);
    try {
      if (verb === "dashboard") {
        if (ctx.mode !== "tui") throw new Error("/evals dashboard needs the interactive Pi terminal");
        const filter = periodFilter(rest[0], rest.slice(1).join(" "));
        const { snapshot, dashboard } = await import("./dashboard.ts");
        const pages = await withIndex(undefined, db => snapshot(db, filter));
        await dashboard(ctx, pages, [filter.label, filter.project].filter(Boolean).join(" · "));
        return;
      }
      let out: string;
      if (verb === "tools" && rest.length <= 2) out = await read({ view: verb, period: rest[0], group: rest[1] as Group | undefined }, ctx);
      else if (verb === "summary" || verb === "errors" || verb === "skills" || verb === "sessions") out = await read({ view: verb, period: rest[0] }, ctx);
      else if (verb === "suites" || verb === "scorers" || verb === "runs") out = await read({ view: verb }, ctx);
      else if (verb === "run" && rest.length === 1) out = await read({ view: "run", id: rest[0] }, ctx);
      else if (verb === "compare" && rest.length) out = formatComparison(withStore(evalsDir(), (db) => compareRuns(db, rest)));
      else if (verb === "benchmark" && rest.length === 1) {
        ctx.ui.notify(`Benchmark ${rest[0]} starting; /evals cancel stops it.`, "info");
        const run = await benchmark({ suite: rest[0]! }, ctx, undefined, (line) => reach(pi, ctx, (_pi, ctx) => ctx.ui.setStatus("pi-evals", line)));
        // Not awaited: Pi takes the next command, /evals cancel too, only after this handler returns.
        const end = (out: string, level: "info" | "error") => reach(pi, ctx, (_pi, ctx) => { ctx.ui.setStatus("pi-evals", undefined); ctx.ui.notify(out, level); });
        void run().then((out) => end(out, "info"), (error) => end(message(error), "error"));
        return;
      }
      else if (verb === "score" && rest.length === 1) out = await score({ scorers: rest[0]!.split(",") }, ctx, undefined, (line) => ctx.ui.setStatus("pi-evals-score", line));
      else if (verb === "cancel" && rest.length <= 1) { const ids = rest[0] ? [rest[0]] : activeRuns(); const done = ids.filter(cancelRun); out = done.length ? `Cancelling ${done.join(", ")}.` : "No running benchmarks."; }
      else { ctx.ui.notify(USAGE, "warning"); return; }
      ctx.ui.notify(out, "info");
    } catch (error) { ctx.ui.notify(message(error), "error"); }
  } });
  pi.on("session_start", (event, ctx) => {
    current = { id: ctx.sessionManager.getSessionId(), dir: ctx.sessionManager.getSessionDir(), file: ctx.sessionManager.getSessionFile() };
    if (event.reason !== "reload") return;
    clearTimeout(reloaded.orphaned);
    const waiting = reloaded.waiting ?? [];
    reloaded.next = { pi, ctx };
    reloaded.waiting = undefined;
    for (const use of waiting) reach(pi, ctx, use);
  });
  pi.on("session_shutdown", async (event) => {
    clearTimeout(reloaded.orphaned);
    if (event.reason === "reload") {
      reloaded.waiting = [];
      const left = activeRuns();
      reloaded.orphaned = setTimeout(() => left.forEach(cancelRun), RELOAD_GRACE_MS);
      reloaded.orphaned.unref?.();
      return;
    }
    await endRuns(SHUTDOWN_MS);
  });
}
