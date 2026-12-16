import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import { createAgentSession, type ModelRuntime, SessionManager, SettingsManager } from "@earendil-works/pi-coding-agent";
import { budgetedStream, capRequest } from "@minhtri2710/pi-durable-shared/budget";
import { git, run } from "@minhtri2710/pi-durable-shared/command";
import { addUsage, EMPTY_LOADER, runtimeModel, zeroUsage } from "@minhtri2710/pi-durable-shared/isolated-session";
import { cloneWorkspace, Sandbox, sandboxProblem, workspaceGit } from "@minhtri2710/pi-durable-shared/sandbox";
import { confinedTool } from "@minhtri2710/pi-durable-shared/workspace-tools";
import type { Config, Scorer, Suite, Task } from "./definitions.ts";
import { digest, judge, type Complete } from "./judge.ts";
import { transaction, withStore } from "./store.ts";

export type TrialStatus = "passed" | "failed" | "done" | "error" | "setup_failed" | "timeout" | "turn_limit" | "budget" | "cancelled";
export type RunStatus = "running" | "done" | "budget" | "cancelled" | "failed" | "interrupted";
export type Check = { command: string; code: number; timedOut: boolean; output: string };
export type Trial = { id: string; task: string; config: string; rep: number; status: TrialStatus; costUsd: number; durationMs: number; checks: Check[]; error?: string };
export type RunOutcome = { id: string; status: RunStatus; spentUsd: number; trials: Trial[]; error?: string };

export type BenchDeps = {
  dataDir: string;
  runtime: ModelRuntime;
  /** Where trial clones are made; the system temp directory by default. */
  workRoot?: string;
  /** Called once per trial and per judge call with the usage it spent, by model. */
  report?: (provider: string, model: string, usage: Usage) => void;
  onProgress?: (line: string) => void;
};

/** Runs active in this process, by id; process-wide so a /reload keeps the handle that cancels them. */
const active: Map<string, AbortController> = ((globalThis as any)[Symbol.for("pi-evals.active")] ??= new Map());
export const activeRuns = () => [...active.keys()];
export function cancelRun(id: string) {
  const controller = active.get(id);
  if (!controller) return false;
  controller.abort(new Error("cancelled"));
  return true;
}


const priced = (model: Model<Api>) => model.cost.input + model.cost.output > 0;
const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;

/**
 * Checks everything a run needs before it may start, so nothing is spent on a run that cannot finish: every model and
 * judge exists with credentials and, unless the suite allows otherwise, has a catalog price (the budget is enforced on
 * prices), every scorer has a judge, every task's repository holds its commit, and commands can be confined on this host.
 */
export async function preflight(runtime: ModelRuntime, suite: Suite, scorers: Scorer[], signal?: AbortSignal) {
  const problems: string[] = [];
  const need = async (spec: string, role: string) => {
    const model = runtimeModel(runtime, spec);
    if (!model) return void problems.push(`${role} model ${spec} is not known`);
    if (!(await runtime.checkAuth(model.provider, { signal }))) problems.push(`${role} model ${spec} has no credentials`);
    if (!priced(model) && !suite.limits.allowUnpriced) problems.push(`${role} model ${spec} has no catalog price, so the budget cannot be enforced (set limits.allowUnpriced: true to run it anyway)`);
  };
  for (const config of suite.configs) await need(config.model, `config ${config.name}`);
  for (const scorer of scorers) {
    const spec = suite.judge ?? scorer.judge;
    if (!spec) problems.push(`scorer ${scorer.name} has no judge: set judge in the suite or the scorer`);
    else await need(spec, `judge of ${scorer.name}`);
  }
  for (const task of suite.tasks) {
    const found = await run("git", ["-C", task.repo, "cat-file", "-e", `${task.commit}^{commit}`], { cwd: tmpdir(), signal, timeoutMs: 30_000 }).catch((error) => ({ code: 1, output: String(error), timedOut: false }));
    if (found.code !== 0) problems.push(`task ${task.name}: ${task.repo} has no commit ${task.commit}`);
  }
  const unconfined = await sandboxProblem();
  if (unconfined) problems.push(`trials cannot run: ${unconfined}`);
  if (problems.length) throw new Error(`The suite cannot run:\n- ${problems.join("\n- ")}`);
}

/** Marks runs of other processes that are gone, and runs of this process no longer active, as interrupted. */
export function reapRuns(dataDir: string) {
  withStore(dataDir, (db) => {
    for (const row of db.prepare("SELECT id, pid FROM runs WHERE status = 'running'").all() as { id: string; pid: number }[]) {
      let alive = row.pid === process.pid ? active.has(row.id) : true;
      if (row.pid !== process.pid) try { process.kill(row.pid, 0); } catch (error: any) { alive = error.code === "EPERM"; }
      if (!alive) db.prepare("UPDATE runs SET status = 'interrupted', ended = ?, error = 'the process running it ended' WHERE id = ?").run(Date.now(), row.id);
    }
  });
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Runs every task x config x repetition of a suite, one trial at a time, then scores each trial with the suite's
 * scorers. A trial works in a fresh clone of the task's repository at the pinned commit (no remote, removed afterwards)
 * with an SDK session that loads no extensions, skills, context files or prompt templates, so only the model and
 * thinking level differ between configs. Setup, the agent's bash and the checks each run in a Gondolin microVM of their own over the clone (see sandbox.ts): setup with public HTTP(S) to fetch dependencies, bash without network, the checks with it only when the task sets `network`. The run stops when its spend reaches the budget, at the first response that
 * reaches it; a trial also stops at its turn and time limits. Cancelling aborts the trial in flight and its commands.
 */
export async function runBenchmark(deps: BenchDeps, suite: Suite, scorers: Scorer[], external?: AbortSignal): Promise<RunOutcome> {
  if (active.size) throw new Error(`benchmark ${[...active.keys()].join(", ")} is already running in this process; one runs at a time`);
  const id = `run-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12)}-${crypto.randomUUID().slice(0, 6)}`;
  const controller = new AbortController();
  const onExternal = () => controller.abort(new Error("cancelled"));
  if (external?.aborted) onExternal(); else external?.addEventListener("abort", onExternal, { once: true });
  active.set(id, controller);
  const signal = controller.signal;
  const trials: Trial[] = [];
  let spent = 0, status: RunStatus = "done", runError: string | undefined;
  const progress = (line: string) => deps.onProgress?.(`${id} ${line}`);
  try {
    withStore(deps.dataDir, (db) => db.prepare("INSERT INTO runs (id, suite, status, created, pid, spec) VALUES (?, ?, 'running', ?, ?, ?)").run(id, suite.name, Date.now(), process.pid, JSON.stringify({ suite, scorers: scorers.map((scorer) => scorer.name) })));
    await preflight(deps.runtime, suite, scorers, signal);
    const plan = suite.tasks.flatMap((task) => suite.configs.flatMap((config) => Array.from({ length: suite.repetitions }, (_, rep) => ({ task, config, rep: rep + 1 }))));
    for (const [index, item] of plan.entries()) {
      if (signal.aborted) { status = "cancelled"; break; }
      if (spent >= suite.limits.maxCostUsd) { status = "budget"; break; }
      progress(`trial ${index + 1}/${plan.length}: ${item.task.name} · ${item.config.name} · rep ${item.rep}`);
      const outcome = await runTrial(deps, id, suite, scorers, item.task, item.config, item.rep, signal, () => spent, (cost) => { spent += cost; });
      trials.push(outcome);
      progress(`${item.task.name} · ${item.config.name} · rep ${item.rep}: ${outcome.status} · $${outcome.costUsd.toFixed(4)}`);
      if (outcome.status === "cancelled") { status = "cancelled"; break; }
      if (outcome.status === "budget") { status = "budget"; break; }
    }
  } catch (error) {
    status = signal.aborted ? "cancelled" : "failed";
    runError = message(error);
  } finally {
    external?.removeEventListener("abort", onExternal);
    active.delete(id);
    withStore(deps.dataDir, (db) => db.prepare("UPDATE runs SET status = ?, ended = ?, error = ? WHERE id = ?").run(status, Date.now(), runError ?? null, id));
  }
  return { id, status, spentUsd: spent, trials, ...(runError ? { error: runError } : {}) };
}

async function runTrial(deps: BenchDeps, runId: string, suite: Suite, scorers: Scorer[], task: Task, config: Config, rep: number, signal: AbortSignal, spent: () => number, spend: (cost: number) => void): Promise<Trial> {
  const id = `${runId}-${crypto.randomUUID().slice(0, 8)}`;
  const started = Date.now();
  const model = runtimeModel(deps.runtime, config.model)!;
  const workspace = await mkdtemp(join(deps.workRoot ?? tmpdir(), "pi-evals-"));
  const agentDir = await mkdtemp(join(deps.workRoot ?? tmpdir(), "pi-evals-agent-"));
  let status: TrialStatus | undefined, error: string | undefined, stop: TrialStatus | undefined;
  let usage = zeroUsage(), turns = 0, toolCalls = 0, toolErrors = 0, lastStop: string | undefined, diffStat: string | undefined;
  const checks: Check[] = [];
  let messages: readonly unknown[] = [];
  const limitMs = suite.limits.trialMinutes * 60_000, checkMs = suite.limits.checkMinutes * 60_000;
  try {
    const ws = await cloneWorkspace(task.repo, task.commit, workspace, signal);
    const clone = ws.work;
    if (task.setup.length) {
      // Setup runs before the agent exists, on the task's own commit, with public HTTP(S) to install dependencies.
      const setup = new Sandbox(ws, { network: true });
      try {
        for (const command of task.setup) {
          const result = await setup.run(command, { signal, timeoutMs: checkMs });
          if (result.code !== 0) { status = "setup_failed"; error = `setup ${command} exited ${result.code}${result.timedOut ? " (timed out)" : ""}: ${result.output.slice(-1000)}`; break; }
        }
      } finally { await setup.close(); }
    }
    if (!status) {
      const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 }, cacheWarming: "off" } as Parameters<typeof SettingsManager.inMemory>[0]);
      const agentBox = new Sandbox(ws, { network: false });
      const { session } = await createAgentSession({ cwd: clone, agentDir, model, thinkingLevel: config.thinking, modelRuntime: deps.runtime, resourceLoader: EMPTY_LOADER, tools: task.tools, customTools: task.tools.map((name) => confinedTool(name, agentBox)), sessionManager: SessionManager.inMemory(clone), settingsManager });
      const extra = session.getAllTools().map((tool) => tool.name).filter((name) => !task.tools.includes(name));
      if (extra.length) { session.dispose(); await agentBox.close(); throw new Error(`the session offers tools the task does not allow: ${extra.join(", ")}`); }
      const halt = (reason: TrialStatus) => { stop ??= reason; void session.abort(); };
      session.agent.streamFunction = budgetedStream(session.agent.streamFunction, () => suite.limits.maxCostUsd - spent(), (reason) => { error ??= reason; halt("budget"); });
      const onAbort = () => halt("cancelled");
      const timer = setTimeout(() => halt("timeout"), limitMs);
      if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
      const unsubscribe = session.subscribe((event: any) => {
        if (event.type === "message_end" && event.message.role === "assistant") {
          turns++;
          lastStop = event.message.stopReason;
          if (event.message.stopReason === "error") error = event.message.errorMessage;
          if (event.message.usage) { usage = addUsage(usage, event.message.usage); spend(Number(event.message.usage.cost?.total) || 0); }
          if (spent() >= suite.limits.maxCostUsd) halt("budget");
          else if (turns >= suite.limits.maxTurns && event.message.stopReason === "toolUse") halt("turn_limit");
        } else if (event.type === "tool_execution_end" && !event.parentToolCallId) { toolCalls++; if (event.isError) toolErrors++; }
      });
      try { if (!stop) await session.prompt(task.prompt); }
      catch (cause) { if (!stop) error = message(cause); }
      finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        unsubscribe();
        messages = [...session.messages];
        session.dispose();
        // Ends whatever the agent left running before the checks and host git read the workspace.
        await agentBox.close();
      }
      if (usage.totalTokens || usage.cost.total) deps.report?.(model.provider, model.id, usage);
      if (stop !== "cancelled") {
        if (task.checks.length) {
          const checkBox = new Sandbox(ws, { network: task.network });
          try {
            for (const command of task.checks) {
              const result = await checkBox.run(command, { signal, timeoutMs: checkMs });
              checks.push({ command, code: result.code, timedOut: result.timedOut, output: result.output.slice(-1000) });
            }
          } finally { await checkBox.close(); }
        }
        await git(workspace, workspaceGit(ws, ["add", "-A"]), signal);
        diffStat = (await git(workspace, workspaceGit(ws, ["diff", "--cached", "--shortstat", "HEAD"]), signal)).trim() || "no changes";
      }
      status = stop ?? (error || lastStop === "error" || lastStop === "aborted" ? "error" : !task.checks.length ? "done" : checks.every((check) => check.code === 0) ? "passed" : "failed");
    }
  } catch (cause) {
    status = signal.aborted ? "cancelled" : "error";
    error ??= message(cause);
  } finally {
    await Promise.allSettled([rm(workspace, { recursive: true, force: true }), rm(agentDir, { recursive: true, force: true })]);
  }
  const trial: Trial = { id, task: task.name, config: config.name, rep, status: status!, costUsd: usage.cost.total, durationMs: Date.now() - started, checks, ...(error ? { error } : {}) };
  withStore(deps.dataDir, (db) => db.prepare("INSERT INTO trials (id, run, task, sha, config, provider, model, rep, status, stop, duration_ms, turns, input, output, cache_read, cache_write, cost, tool_calls, tool_errors, checks, diff_stat, error) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, runId, task.name, task.commit, config.name, model.provider, model.id, rep, trial.status, lastStop ?? null, trial.durationMs, turns, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cost.total, toolCalls, toolErrors, JSON.stringify(checks), diffStat ?? null, error ?? null));
  if (messages.length && !signal.aborted && trial.status !== "budget") await scoreTrial(deps, suite, scorers, trial, messages, signal, spent, spend);
  return trial;
}

async function scoreTrial(deps: BenchDeps, suite: Suite, scorers: Scorer[], trial: Trial, messages: readonly unknown[], signal: AbortSignal, spent: () => number, spend: (cost: number) => void) {
  const checks = trial.checks.length ? `\n\nCHECKS RUN AFTER THE AGENT (by the harness, trusted):\n${trial.checks.map((check) => `${check.command} -> exit ${check.code}${check.timedOut ? " (timed out)" : ""}`).join("\n")}` : "";
  const transcript = digest(messages) + checks;
  const complete: Complete = async (model, context, abort) => {
    const capped = capRequest(model, context, { signal: abort }, suite.limits.maxCostUsd - spent());
    if ("refused" in capped) throw new Error(capped.refused);
    return await deps.runtime.complete(model, context, capped.options);
  };
  for (const scorer of scorers) {
    if (signal.aborted || spent() >= suite.limits.maxCostUsd) return;
    const model = runtimeModel(deps.runtime, (suite.judge ?? scorer.judge)!)!;
    try {
      const verdict = await judge(complete, model, scorer, transcript, signal);
      spend(verdict.cost);
      if (verdict.message.usage) deps.report?.(model.provider, model.id, verdict.message.usage);
      saveScore(deps.dataDir, `trial:${trial.id}`, scorer.name, modelKey(model), verdict);
    } catch (error) { deps.onProgress?.(`scorer ${scorer.name} on ${trial.id} failed: ${message(error)}`); }
  }
}

export function saveScore(dataDir: string, target: string, scorer: string, judgeModel: string, verdict: { score: number; rationale: string; findings: string[]; cost: number }) {
  withStore(dataDir, (db) => transaction(db, () => db.prepare("INSERT INTO scores (id, created, target, scorer, judge, score, rationale, findings, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(crypto.randomUUID(), Date.now(), target, scorer, judgeModel, verdict.score, verdict.rationale, JSON.stringify(verdict.findings), verdict.cost)));
}
