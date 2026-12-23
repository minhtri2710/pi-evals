import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir, uptime } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, Model, Usage } from "@earendil-works/pi-ai";
import {
  createAgentSession,
  createBashToolDefinition,
  createEditToolDefinition,
  createFindToolDefinition,
  createGrepToolDefinition,
  createLsToolDefinition,
  createReadToolDefinition,
  createWriteToolDefinition,
  createExtensionRuntime,
  DefaultPackageManager,
  getAgentDir,
  type ModelRuntime,
  SessionManager,
  SettingsManager
} from "@earendil-works/pi-coding-agent";
import { capRequest } from "@minhtri2710/pi-durable-shared/budget";
import { git, run } from "@minhtri2710/pi-durable-shared/command";
import { addUsage, emptyLoader, runtimeModel, zeroUsage } from "@minhtri2710/pi-durable-shared/isolated-session";
import { processState } from "@minhtri2710/pi-durable-shared/process-state";
import { cloneWorkspace, Sandbox, sandboxProblem, workspaceGit } from "@minhtri2710/pi-durable-shared/sandbox";
import { confinedTool, type PiToolBuilders } from "@minhtri2710/pi-durable-shared/workspace-tools";
import type { BenchMode, Config, Scorer, Suite, Task } from "./definitions.ts";
import { digest, judge, type Complete } from "./judge.ts";
import { weighed } from "./guest-protocol.ts";
import { guestPackages, runGuestSession } from "./guest-session.ts";
import { computeTrialMetrics, type SessionMetrics, type TrialMetrics } from "./metrics.ts";
import { transaction, withStore } from "./store.ts";
import { budgetedRuntime, outputCapProblem } from "./trial-budget.ts";

export type TrialStatus = "passed" | "failed" | "done" | "error" | "setup_failed" | "timeout" | "turn_limit" | "budget" | "cancelled";
export type RunStatus = "running" | "done" | "budget" | "cancelled" | "failed" | "interrupted";
export type Check = { command: string; code: number; timedOut: boolean; output: string };
export type Trial = { id: string; task: string; config: string; rep: number; status: TrialStatus; costUsd: number; durationMs: number; checks: Check[]; mode?: BenchMode; metrics?: TrialMetrics; error?: string };
export type RunOutcome = { id: string; status: RunStatus; spentUsd: number; trials: Trial[]; error?: string };

export type BenchDeps = {
  dataDir: string;
  runtime: ModelRuntime;
  /** Where trial clones are made; the system temp directory by default. */
  workRoot?: string;
  /** Called for each model a trial used, its workers' included, and for each judge call, with the usage it spent. */
  report?: (provider: string, model: string, usage: Usage) => void;
  onProgress?: (line: string) => void;
  /** Host Pi agent directory used to discover installed extensions for non-solo benchmark modes; defaults to getAgentDir(). */
  agentDir?: string;
};

const TOOL_BUILDERS: PiToolBuilders = { createBashToolDefinition, createEditToolDefinition, createFindToolDefinition, createGrepToolDefinition, createLsToolDefinition, createReadToolDefinition, createWriteToolDefinition };

const modeOf = (config: Config): BenchMode => config.mode ?? "solo";
export type ResolveExtensionOptions = { agentDir?: string; env?: NodeJS.ProcessEnv; siblingRoot?: string };

const modePackage = (mode: Exclude<BenchMode, "solo">) => mode === "teamwork" ? "pi-teamwork" : "pi-swarm";
const modeEnvVar = (mode: Exclude<BenchMode, "solo">) => mode === "teamwork" ? "PI_EVALS_TEAMWORK_EXTENSION" : "PI_EVALS_SWARM_EXTENSION";

function packageNameOf(root: string | undefined): string | undefined {
  if (!root) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(join(root, "package.json"), "utf8")) as { name?: unknown };
    return typeof parsed.name === "string" ? parsed.name : undefined;
  } catch {
    return undefined;
  }
}

function matchesPackage(resource: { path: string; metadata: { packageRoot?: string } }, pkgName: string): boolean {
  const name = packageNameOf(resource.metadata.packageRoot);
  if (name === pkgName || name?.endsWith(`/${pkgName}`)) return true;
  if (resource.metadata.packageRoot && basename(resource.metadata.packageRoot) === pkgName) return true;
  const file = basename(resource.path);
  if (/^index\.[jt]s$/.test(file) && basename(dirname(resource.path)) === pkgName) return true;
  return file === `${pkgName}.ts` || file === `${pkgName}.js`;
}

async function discoverInstalledExtension(pkgName: string, hostAgentDir: string): Promise<string | undefined> {
  if (!existsSync(hostAgentDir)) return undefined;
  try {
    const settingsManager = SettingsManager.create(hostAgentDir, hostAgentDir, { projectTrusted: false });
    const resolved = await new DefaultPackageManager({ cwd: hostAgentDir, agentDir: hostAgentDir, settingsManager, commandOutput: "capture" }).resolve(async () => "skip");
    const candidates = resolved.extensions.filter((resource) => existsSync(resource.path) && matchesPackage(resource, pkgName));
    return (candidates.find((resource) => resource.enabled) ?? candidates[0])?.path;
  } catch {
    return undefined;
  }
}

export async function resolveExtensions(config: Config, options: ResolveExtensionOptions = {}): Promise<string[]> {
  const mode = modeOf(config);
  if (mode === "solo") return [];
  if (config.extensions !== undefined) return config.extensions;
  const envVal = (options.env ?? process.env)[modeEnvVar(mode)]?.trim();
  if (envVal) return [envVal];
  const pkgName = modePackage(mode);
  const discovered = await discoverInstalledExtension(pkgName, options.agentDir ?? getAgentDir());
  if (discovered) return [discovered];
  const sibling = join(options.siblingRoot ?? fileURLToPath(new URL("..", import.meta.url)), pkgName, "index.ts");
  return existsSync(sibling) ? [sibling] : [];
}
function modeInstructions(config: Config): string {
  const mode = modeOf(config);
  if (mode === "teamwork") return "Benchmark mode: teamwork. Delegate and verify work with teamwork tools before giving your final answer.";
  if (mode === "swarm") return "Benchmark mode: swarm. Coordinate workers on the shared swarm board and confirm results before finishing.";
  if (mode === "swarm_evidence")
    return "Benchmark mode: swarm_evidence. Require workers to post structured kind: \"evidence\" or kind: \"result\" messages with sources citing file:line, commit SHAs, or command check output before finishing.";
  if (mode === "swarm_verified") {
    const verifier = config.verifierModel ? ` on model ${config.verifierModel}` : "";
    return `Benchmark mode: swarm_verified. Require kind: "evidence"/"result" board posts with sources (file:line, commit\
 SHA, or check output), spawn a blind: true verifier worker${verifier}, integrate accepted worker branches (integrate), and run detached SHA verification (verify) before finishing.`;
  }
  return "";
}

/** Runs active in this process, by id; process-wide so a /reload keeps the handle that cancels them. `ended` resolves when a run is stored. */
const active = processState("pi-evals.active", () => new Map<string, { controller: AbortController; ended: Promise<void> }>());
export const activeRuns = () => [...active.keys()];
export function cancelRun(id: string) {
  const run = active.get(id);
  if (!run) return false;
  run.controller.abort(new Error("cancelled"));
  return true;
}
/** Cancels every run and waits until each has removed its files and is stored, at most `limitMs`. */
export async function endRuns(limitMs: number) {
  const ended = [...active].map(([id, run]) => { cancelRun(id); return run.ended; });
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([Promise.all(ended), new Promise((resolve) => { timer = setTimeout(resolve, limitMs); })]);
  clearTimeout(timer);
}

const priced = (model: Model<Api>) => model.cost.input + model.cost.output > 0;
const modelKey = (model: Model<Api>) => `${model.provider}/${model.id}`;

/**
 * Checks everything a run needs before it may start, so nothing is spent on a run that cannot finish: every model and
 * judge exists with credentials and, unless the suite allows otherwise, has a catalog price (the budget is enforced on
 * prices), every scorer has a judge, every task's repository holds its commit, and commands can be confined on this host.
 */
export async function preflight(runtime: ModelRuntime, suite: Suite, scorers: Scorer[], signal?: AbortSignal, options?: { agentDir?: string; siblingRoot?: string }) {
  const problems: string[] = [];
  const need = async (spec: string, role: string) => {
    const model = runtimeModel(runtime, spec);
    if (!model) return void problems.push(`${role} model ${spec} is not known`);
    if (!(await runtime.checkAuth(model.provider, { signal }))) problems.push(`${role} model ${spec} has no credentials`);
    else {
      const cap = await outputCapProblem(runtime, model, { signal });
      if (cap) problems.push(`${role} model ${spec} cannot be budgeted: ${cap}`);
    }
    if (!priced(model) && !suite.limits.allowUnpriced) problems.push(`${role} model ${spec} has no catalog price, so the budget cannot be enforced (set limits.allowUnpriced: true to run it anyway)`);
  };
  for (const config of suite.configs) {
    await need(config.model, `config ${config.name}`);
    if (config.verifierModel) await need(config.verifierModel, `verifier of config ${config.name}`);
    const mode = modeOf(config);
    if (mode !== "solo") {
      const exts = await resolveExtensions(config, { agentDir: options?.agentDir, siblingRoot: options?.siblingRoot });
      if (!exts.length) {
        if (config.extensions !== undefined) problems.push(`config ${config.name}: mode ${mode} requires at least one extension`);
        else problems.push(`config ${config.name}: mode ${mode} could not locate ${modePackage(mode)}; install it in Pi, set config.extensions, or set ${modeEnvVar(mode)}`);
      }
      const missing = exts.filter((ext) => !existsSync(ext));
      for (const ext of missing) problems.push(`config ${config.name}: extension ${ext} does not exist`);
      if (!missing.length) try { guestPackages(exts); } catch (error) { problems.push(`config ${config.name}: ${message(error)}`); }
    }
  }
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

/**
 * Whether the process that stored a run at `created` still runs. A pid is reused, so a process that started after the run
 * is another one; the minute allows for clock corrections. Where ps cannot say, only a restart since tells.
 */
function processAlive(pid: number, created: number) {
  try { process.kill(pid, 0); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") return false; }
  const ps = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 5000, env: { ...process.env, LC_ALL: "C", TZ: "UTC0" } });
  // Nothing runs from before the last boot; macOS dates what started during it to 1970.
  const started = Math.max(Date.parse(`${ps.stdout?.trim()} UTC`) || 0, Date.now() - uptime() * 1000);
  return started <= created + 60_000;
}

/** Marks runs of other processes that are gone, and runs of this process no longer active, as interrupted. */
export function reapRuns(dataDir: string) {
  withStore(dataDir, (db) => {
    for (const row of db.prepare("SELECT id, pid, created FROM runs WHERE status = 'running'").all() as { id: string; pid: number; created: number }[]) {
      const alive = row.pid === process.pid ? active.has(row.id) : processAlive(row.pid, row.created);
      if (!alive) db.prepare("UPDATE runs SET status = 'interrupted', ended = ?, error = 'the process running it ended' WHERE id = ?").run(Date.now(), row.id);
    }
  });
}

const message = (error: unknown) => error instanceof Error ? error.message : String(error);

/**
 * Runs every task x config x repetition of a suite, one trial at a time, then scores each trial with the suite's
 * scorers. A trial works in a fresh clone of the task's repository at the pinned commit (no remote, removed afterwards)
 * with an SDK session that loads no extensions, skills, context files or prompt templates, so only the model and
 * thinking level differ between configs. Setup, the agent's bash and the checks each run in a Gondolin microVM of
 * their own over the clone (see sandbox.ts), and a teamwork or swarm config's whole session, workers included, in one
 * (guest-session.ts): setup with public HTTP(S) to fetch dependencies, bash without network, the checks with it only
 * when the task sets `network`. The run stops when its spend reaches the budget, at the first response that
 * reaches it, a worker's included; a trial also stops at its turn and time limits. Cancelling aborts the trial in flight and its commands.
 */
export async function runBenchmark(deps: BenchDeps, suite: Suite, scorers: Scorer[], external?: AbortSignal): Promise<RunOutcome> {
  if (active.size) throw new Error(`benchmark ${[...active.keys()].join(", ")} is already running in this process; one runs at a time`);
  const id = `run-${new Date().toISOString().replace(/[-:T]/g, "").slice(0, 12)}-${crypto.randomUUID().slice(0, 6)}`;
  const controller = new AbortController();
  const onExternal = () => controller.abort(new Error("cancelled"));
  if (external?.aborted) onExternal(); else external?.addEventListener("abort", onExternal, { once: true });
  let onEnded!: () => void;
  active.set(id, { controller, ended: new Promise((resolve) => { onEnded = resolve; }) });
  const signal = controller.signal;
  const trials: Trial[] = [];
  let spent = 0, status: RunStatus = "done", runError: string | undefined;
  const { onProgress } = deps;
  // Progress is only for show: a listener that throws must not end a run that spends money.
  deps = { ...deps, onProgress: (line) => { try { onProgress?.(line); } catch {} } };
  const progress = (line: string) => deps.onProgress?.(`${id} ${line}`);
  try {
    withStore(deps.dataDir, (db) =>
      db
        .prepare("INSERT INTO runs (id, suite, status, created, pid, spec) VALUES (?, ?, 'running', ?, ?, ?)")
        .run(id, suite.name, Date.now(), process.pid, JSON.stringify({ suite, scorers: scorers.map((scorer) => scorer.name) })));
    await preflight(deps.runtime, suite, scorers, signal, { agentDir: deps.agentDir });
    const plan = suite.tasks.flatMap((task) => suite.configs.flatMap((config) => Array.from({ length: suite.repetitions }, (_, rep) => ({ task, config, rep: rep + 1 }))));
    for (const [index, item] of plan.entries()) {
      if (signal.aborted) { status = "cancelled"; break; }
      if (spent >= suite.limits.maxCostUsd) { status = "budget"; break; }
      progress(`trial ${index + 1}/${plan.length}: ${item.task.name} · ${item.config.name} · rep ${item.rep}`);
      const outcome = await runTrial(deps, id, suite, scorers, item.task, item.config, item.rep, signal, () => spent, (cost) => { spent += cost; });
      trials.push(outcome.trial);
      progress(`${item.task.name} · ${item.config.name} · rep ${item.rep}: ${outcome.trial.status} · $${outcome.trial.costUsd.toFixed(4)}`);
      if (signal.aborted || outcome.trial.status === "cancelled") { status = "cancelled"; break; }
      if (outcome.judgeBudget || (outcome.trial.status === "budget" && !outcome.configBudgetHit)) { status = "budget"; runError = outcome.judgeBudget; break; }
    }
  } catch (error) {
    status = signal.aborted ? "cancelled" : "failed";
    runError = message(error);
  } finally {
    external?.removeEventListener("abort", onExternal);
    active.delete(id);
    try { withStore(deps.dataDir, (db) => db.prepare("UPDATE runs SET status = ?, ended = ?, error = ? WHERE id = ?").run(status, Date.now(), runError ?? null, id)); }
    finally { onEnded(); }
  }
  return { id, status, spentUsd: spent, trials, ...(runError ? { error: runError } : {}) };
}

async function runTrial(
  deps: BenchDeps,
  runId: string,
  suite: Suite,
  scorers: Scorer[],
  task: Task,
  config: Config,
  rep: number,
  signal: AbortSignal,
  spent: () => number,
  spend: (cost: number) => void
): Promise<{ trial: Trial; configBudgetHit: boolean; judgeBudget?: string }> {
  const id = `${runId}-${crypto.randomUUID().slice(0, 8)}`;
  const started = Date.now();
  const model = runtimeModel(deps.runtime, config.model)!;
  const workspace = await mkdtemp(join(deps.workRoot ?? tmpdir(), "pi-evals-"));
  const agentDir = await mkdtemp(join(deps.workRoot ?? tmpdir(), "pi-evals-agent-"));
  const mode = modeOf(config), nonSolo = mode !== "solo";
  let status: TrialStatus | undefined, error: string | undefined, stop: TrialStatus | undefined, configBudgetHit = false;
  const byModel = new Map<string, { model: Model<Api>; usage: Usage }>();
  let usage = zeroUsage(), turns = 0, toolCalls = 0, toolErrors = 0, lastStop: string | undefined, turnError: string | undefined, diffStat: string | undefined;
  let sessionMetrics: SessionMetrics | undefined;
  const checks: Check[] = [];
  let messages: readonly unknown[] = [];
  const spills = new Set<string>();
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
      const trialTokens = () => usage.totalTokens || (usage.input + usage.output + usage.cacheRead + usage.cacheWrite);
      let halt = (reason: TrialStatus) => { stop ??= reason; };
      // The one place a trial's spending is counted: the session's requests and its workers'.
      const modelRuntime = budgetedRuntime(deps.runtime, {
        ...(nonSolo ? { weigh: weighed } : {}),
        remaining: () => Math.min(suite.limits.maxCostUsd - spent(), config.maxCostUsd !== undefined ? config.maxCostUsd - usage.cost.total : Infinity),
        stopped: () => stop && `the trial stopped (${stop})`,
        refused: (reason) => {
          if (config.maxCostUsd !== undefined && config.maxCostUsd - usage.cost.total < suite.limits.maxCostUsd - spent()) configBudgetHit = true;
          error ??= reason;
          halt("budget");
        },
        settled: (used, message) => {
          if (!message.usage) return;
          usage = addUsage(usage, message.usage);
          const key = modelKey(used), known = byModel.get(key);
          byModel.set(key, { model: used, usage: addUsage(known?.usage ?? zeroUsage(), message.usage) });
          spend(Number(message.usage.cost?.total) || 0);
          if (stop) return;
          if (spent() >= suite.limits.maxCostUsd) halt("budget");
          else if (config.maxCostUsd !== undefined && usage.cost.total >= config.maxCostUsd) { configBudgetHit = true; error ??= `config ${config.name} cost budget $${config.maxCostUsd} reached`; halt("budget"); }
          else if (config.maxTokens !== undefined && trialTokens() >= config.maxTokens) { configBudgetHit = true; error ??= `config ${config.name} token budget ${config.maxTokens} reached`; halt("budget"); }
        },
      });
      const onTurn = (stopReason: string, errorMessage?: string) => {
        turns++;
        lastStop = stopReason;
        // Pi retries a failed request, so only an error no later turn followed is the trial's.
        if (!stop) turnError = stopReason === "error" ? errorMessage : undefined;
        if (turns >= suite.limits.maxTurns && stopReason === "toolUse") halt("turn_limit");
      };
      const onTool = (isError: boolean) => { toolCalls++; if (isError) toolErrors++; };
      const onAbort = () => halt("cancelled");
      let timer: ReturnType<typeof setTimeout> | undefined;
      /** Starts the clock once `halt` ends the session. */
      const arm = () => {
        timer = setTimeout(() => halt("timeout"), limitMs);
        timer.unref?.();
        if (signal.aborted) onAbort(); else signal.addEventListener("abort", onAbort, { once: true });
      };
      try {
        if (nonSolo) {
          const stopping = new AbortController();
          halt = (reason) => { stop ??= reason; stopping.abort(); };
          arm();
          const models = [...new Map([config.model, ...(config.verifierModel ? [config.verifierModel] : [])].map((spec) => [spec, runtimeModel(deps.runtime, spec)!])).values()];
          const outcome = await runGuestSession({
            workspace: ws,
            runtime: modelRuntime,
            models,
            extensions: await resolveExtensions(config, { agentDir: deps.agentDir }),
            prompt: task.prompt,
            instructions: modeInstructions(config),
            tools: task.tools,
            thinking: config.thinking,
            onTurn,
            onTool,
            stop: stopping.signal
          });
          messages = outcome.messages;
          sessionMetrics = outcome.metrics;
          if (outcome.error && !stop) error = outcome.error;
        } else {
          const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 }, cacheWarming: "off" } as Parameters<typeof SettingsManager.inMemory>[0]);
          const agentBox = new Sandbox(ws, { network: false });
          try {
            const { session } = await createAgentSession({
              cwd: clone,
              agentDir,
              model,
              thinkingLevel: config.thinking,
              modelRuntime,
              resourceLoader: emptyLoader(createExtensionRuntime),
              tools: task.tools,
              customTools: task.tools.map((name) => confinedTool(name === "bash" ? {
                ...TOOL_BUILDERS,
                createBashToolDefinition(cwd, options) {
                  const tool = createBashToolDefinition(cwd, options);
                  return { ...tool, async execute(id, params, signal, onUpdate, ctx) {
                    const result = await tool.execute(id, params, signal, (update) => {
                      // Pi reports its own spill in updates even when the command later throws.
                      if (update.details?.fullOutputPath) spills.add(update.details.fullOutputPath);
                      onUpdate?.(update);
                    }, ctx);
                    if (result.details?.fullOutputPath) spills.add(result.details.fullOutputPath);
                    return result;
                  } };
                },
              } : TOOL_BUILDERS, name, agentBox)),
              sessionManager: SessionManager.inMemory(clone),
              settingsManager
            });
            try {
              const extra = session.getAllTools().map((tool) => tool.name).filter((name) => !task.tools.includes(name));
              if (extra.length) throw new Error(`the session offers tools the task does not allow: ${extra.join(", ")}`);
              halt = (reason) => { stop ??= reason; void session.abort(); };
              arm();
              session.subscribe((event) => {
                if (event.type === "message_end" && event.message.role === "assistant") onTurn(event.message.stopReason, event.message.errorMessage);
                else if (event.type === "tool_execution_end" && !event.parentToolCallId) onTool(event.isError);
              });
              if (!stop) await session.prompt(task.prompt);
            } finally { messages = [...session.messages]; session.dispose(); }
          } finally {
            // Ends whatever the agent left running before the checks and host git read the workspace.
            await agentBox.close();
          }
        }
      } catch (cause) { if (!stop) error = message(cause); }
      finally {
        clearTimeout(timer);
        signal.removeEventListener("abort", onAbort);
        for (const item of byModel.values()) if (item.usage.totalTokens || item.usage.cost.total) deps.report?.(item.model.provider, item.model.id, item.usage);
      }
      error ??= turnError;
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
    await Promise.allSettled([
      ...[...spills].map((path) => rm(path, { force: true })),
      rm(workspace, { recursive: true, force: true }), rm(agentDir, { recursive: true, force: true }),
    ]);
  }
  const durationMs = Date.now() - started;
  const trialMetrics = computeTrialMetrics({ status: status!, durationMs, lastStop, error, session: sessionMetrics });
  const trial: Trial = { id, task: task.name, config: config.name, rep, status: status!, costUsd: usage.cost.total, durationMs, checks, mode, metrics: trialMetrics, ...(error ? { error } : {}) };
  withStore(deps.dataDir, (db) => db.prepare("INSERT INTO trials (id, run, task, sha, config, provider, model, rep, status, stop, duration_ms, turns, input," +
    " output, cache_read, cache_write, cost, tool_calls, tool_errors, checks, diff_stat, error, mode, metrics) VALUES" +
    " (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(id, runId, task.name, task.commit, config.name, model.provider, model.id, rep, trial.status, lastStop ?? null,
      trial.durationMs, turns, usage.input, usage.output, usage.cacheRead, usage.cacheWrite, usage.cost.total, toolCalls, toolErrors, JSON.stringify(checks), diffStat ?? null, error ?? null, mode, JSON.stringify(trialMetrics)));
  const judgeBudget = messages.length && !signal.aborted && trial.status !== "budget"
    ? await scoreTrial(deps, suite, scorers, trial, messages, signal, spent, spend) : undefined;
  return { trial, configBudgetHit, judgeBudget };
}

class JudgeBudgetRefused extends Error {}

async function scoreTrial(deps: BenchDeps, suite: Suite, scorers: Scorer[], trial: Trial, messages: readonly unknown[], signal: AbortSignal, spent: () => number, spend: (cost: number) => void) {
  const checks = trial.checks.length ? `\n\nCHECKS RUN AFTER THE AGENT (by the harness, trusted):\n${trial.checks.map((check) => `${check.command} -> exit ${check.code}${check.timedOut ? " (timed out)" : ""}`).join("\n")}` : "";
  const transcript = digest(messages) + checks;
  const complete: Complete = async (model, context, abort) => {
    const cap = await outputCapProblem(deps.runtime, model, { signal: abort });
    if (cap) throw new JudgeBudgetRefused(cap);
    const capped = capRequest(model, context, { signal: abort }, suite.limits.maxCostUsd - spent());
    if ("refused" in capped) throw new JudgeBudgetRefused(capped.refused);
    const answer = await deps.runtime.complete(model, context, capped.options);
    spend(Number(answer.usage?.cost?.total) || 0);
    if (answer.usage) deps.report?.(model.provider, model.id, answer.usage);
    return answer;
  };
  for (const scorer of scorers) {
    if (signal.aborted) return;
    if (spent() >= suite.limits.maxCostUsd) return "benchmark budget exhausted";
    const model = runtimeModel(deps.runtime, (suite.judge ?? scorer.judge)!)!;
    try {
      const verdict = await judge(complete, model, scorer, transcript, signal);
      saveScore(deps.dataDir, `trial:${trial.id}`, scorer.name, modelKey(model), verdict);
    } catch (error) {
      if (error instanceof JudgeBudgetRefused) return error.message;
      deps.onProgress?.(`scorer ${scorer.name} on ${trial.id} failed: ${message(error)}`); }
  }
}

export function saveScore(dataDir: string, target: string, scorer: string, judgeModel: string, verdict: { score: number; rationale: string; findings: string[]; cost: number }) {
  withStore(dataDir, (db) => transaction(db, () => db.prepare("INSERT INTO scores (id, created, target, scorer, judge, score, rationale, findings, cost) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)")
    .run(crypto.randomUUID(), Date.now(), target, scorer, judgeModel, verdict.score, verdict.rationale, JSON.stringify(verdict.findings), verdict.cost)));
}
