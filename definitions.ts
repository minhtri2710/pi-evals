import { readdir, readFile } from "node:fs/promises";
import { basename, isAbsolute, join } from "node:path";
import { parse } from "yaml";

export const BENCH_MODES = ["solo", "teamwork", "swarm", "swarm_evidence", "swarm_verified"] as const;
export type BenchMode = (typeof BENCH_MODES)[number];
/** A scorer: an LLM-as-a-judge rubric in `scorers/<name>.md`, YAML frontmatter then the rubric. */
export type Scorer = { name: string; description: string; judge?: string; rubric: string };
/** One model configuration a suite compares; optional per-config caps limit each trial without lowering the suite budget. */
export type Config = { name: string; model: string; thinking: Thinking; maxCostUsd?: number; maxTokens?: number; mode?: BenchMode; extensions?: string[]; verifierModel?: string };
/**
 * A task pinned to a repository commit: `setup` runs in a fresh clone at `commit` before the agent, the agent gets the
 * prompt there, then `checks` run there. Setup, the agent's bash and the checks run in microVMs over the clone (see
 * sandbox.ts); setup has public HTTP(S), `network` gives it to the checks, and the agent never has network.
 */
export type Task = { name: string; repo: string; commit: string; prompt: string; setup: string[]; checks: string[]; tools: string[]; network: boolean };
export type Suite = { name: string; description: string; tasks: Task[]; configs: Config[]; repetitions: number; scorers: string[]; judge?: string; limits: Limits };
export type Limits = { maxCostUsd: number; maxTurns: number; trialMinutes: number; checkMinutes: number; allowUnpriced: boolean; /** Lets teamwork and swarm configs run: their workers are not sandboxed. */ allowHostWorkers: boolean };

export const THINKING = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type Thinking = (typeof THINKING)[number];
export const TOOLS = ["read", "bash", "edit", "write", "grep", "find", "ls"] as const;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MODEL = /^[^/\s]+\/\S+$/;
const SHA = /^[0-9a-f]{40}$/;
export const MAX_TRIALS = 200, MAX_REPETITIONS = 10;

const fail = (where: string, why: string): never => { throw new Error(`${where}: ${why}`); };
const object = (value: unknown, where: string) => value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : fail(where, "must be a mapping");
function only(value: Record<string, unknown>, keys: string[], where: string) {
  for (const key of Object.keys(value)) if (!keys.includes(key)) fail(where, `unknown field ${key}`);
}
const text = (value: unknown, where: string, max = 100_000) => typeof value === "string" && value.trim() && value.length <= max ? value : fail(where, `must be a non-empty string of at most ${max} characters`);
const name = (value: unknown, where: string) => typeof value === "string" && NAME.test(value) ? value : fail(where, "must be a lowercase name: letters, digits, '.', '_', '-'");
const model = (value: unknown, where: string) => typeof value === "string" && MODEL.test(value) ? value : fail(where, "must be provider/model");
function bounded(value: unknown, where: string, min: number, max: number, fallback?: number) {
  if (value === undefined && fallback !== undefined) return fallback;
  return typeof value === "number" && Number.isFinite(value) && value >= min && value <= max ? value : fail(where, `must be a number from ${min} to ${max}`);
}
const list = (value: unknown, where: string) => Array.isArray(value) ? value : fail(where, "must be a list");

export function parseScorer(file: string, source: string): Scorer {
  const where = `scorer ${file}`;
  const match = /^\uFEFF?---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
  if (!match) fail(where, "must start with YAML frontmatter between --- lines");
  const meta = object(parse(match![1]!) ?? {}, where);
  only(meta, ["description", "judge"], where);
  return { name: name(basename(file, ".md"), `${where} file name`), description: text(meta.description, `${where} description`, 300), ...(meta.judge !== undefined ? { judge: model(meta.judge, `${where} judge`) } : {}), rubric: text(match![2]!.trim(), `${where} rubric`, 20_000) };
}

export function parseTask(file: string, source: string): Task {
  const where = `task ${file}`;
  const raw = object(parse(source), where);
  only(raw, ["repo", "commit", "prompt", "setup", "checks", "tools", "network"], where);
  if (raw.network !== undefined && typeof raw.network !== "boolean") fail(`${where} network`, "must be true or false");
  const repo = text(raw.repo, `${where} repo`, 4096);
  if (!isAbsolute(repo)) fail(where, "repo must be an absolute path");
  const commit = typeof raw.commit === "string" && SHA.test(raw.commit) ? raw.commit : fail(where, "commit must be a full 40-character lowercase SHA");
  const commands = (field: "setup" | "checks") => {
    const items = list(raw[field] ?? [], `${where} ${field}`).map((item, i) => text(item, `${where} ${field}[${i}]`, 2000));
    return items.length > 20 ? fail(where, `at most 20 ${field} commands`) : items;
  };
  const setup = commands("setup"), checks = commands("checks");
  const tools = raw.tools === undefined ? [...TOOLS] : list(raw.tools, `${where} tools`).map((tool, i) => (TOOLS as readonly unknown[]).includes(tool) ? tool as string : fail(`${where} tools[${i}]`, `must be one of ${TOOLS.join(", ")}`));
  if (!tools.length) fail(where, "tools must not be empty");
  return { name: name(basename(file, ".yaml"), `${where} file name`), repo, commit, prompt: text(raw.prompt, `${where} prompt`, 50_000), setup, checks, tools: [...new Set(tools)], network: raw.network === true };
}

export function parseSuite(suiteName: string, source: string, tasks: Map<string, Task>): Suite {
  const where = `suite ${suiteName}`;
  const raw = object(parse(source), where);
  only(raw, ["description", "tasks", "configs", "repetitions", "scorers", "judge", "limits"], where);
  const taskNames = raw.tasks === undefined ? [...tasks.keys()].sort() : list(raw.tasks, `${where} tasks`).map((item, i) => name(item, `${where} tasks[${i}]`));
  const picked = [...new Set(taskNames)].map((item) => tasks.get(item) ?? fail(where, `task ${item} has no tasks/${item}.yaml`));
  if (!picked.length) fail(where, "has no tasks");
  const configs = list(raw.configs, `${where} configs`).map((item, i) => {
    const at = `${where} configs[${i}]`, config = object(item, at);
    only(config, ["name", "model", "thinking", "maxCostUsd", "maxTokens", "mode", "extensions", "verifierModel"], at);
    const thinking = config.thinking === undefined ? "medium" : (THINKING as readonly unknown[]).includes(config.thinking) ? config.thinking as Thinking : fail(`${at} thinking`, `must be one of ${THINKING.join(", ")}`);
    const maxCostUsd = config.maxCostUsd === undefined ? undefined : bounded(config.maxCostUsd, `${at} maxCostUsd`, 0.01, 1000);
    const maxTokens = config.maxTokens === undefined ? undefined : bounded(config.maxTokens, `${at} maxTokens`, 1, 100_000_000);
    if (maxTokens !== undefined && !Number.isInteger(maxTokens)) fail(`${at} maxTokens`, "must be a whole number");
    const mode = config.mode === undefined ? undefined : (BENCH_MODES as readonly unknown[]).includes(config.mode) ? config.mode as BenchMode : fail(`${at} mode`, `must be one of ${BENCH_MODES.join(", ")}`);
    const extensions = config.extensions === undefined ? undefined : [...new Set(list(config.extensions, `${at} extensions`).map((ext, j) => text(ext, `${at} extensions[${j}]`, 4096)))];
    const verifierModel = config.verifierModel === undefined ? undefined : model(config.verifierModel, `${at} verifierModel`);
    return { name: name(config.name, `${at} name`), model: model(config.model, `${at} model`), thinking, ...(maxCostUsd !== undefined ? { maxCostUsd } : {}), ...(maxTokens !== undefined ? { maxTokens } : {}), ...(mode !== undefined ? { mode } : {}), ...(extensions !== undefined ? { extensions } : {}), ...(verifierModel !== undefined ? { verifierModel } : {}) };
  });
  if (!configs.length) fail(where, "needs at least one config");
  if (new Set(configs.map((config) => config.name)).size !== configs.length) fail(where, "config names must be unique");
  const limitsRaw = object(raw.limits, `${where} limits`);
  only(limitsRaw, ["maxCostUsd", "maxTurns", "trialMinutes", "checkMinutes", "allowUnpriced", "allowHostWorkers"], `${where} limits`);
  if (limitsRaw.allowUnpriced !== undefined && typeof limitsRaw.allowUnpriced !== "boolean") fail(`${where} limits.allowUnpriced`, "must be true or false");
  if (limitsRaw.allowHostWorkers !== undefined && typeof limitsRaw.allowHostWorkers !== "boolean") fail(`${where} limits.allowHostWorkers`, "must be true or false");
  const limits: Limits = {
    maxCostUsd: bounded(limitsRaw.maxCostUsd, `${where} limits.maxCostUsd`, 0.01, 1000),
    maxTurns: bounded(limitsRaw.maxTurns, `${where} limits.maxTurns`, 1, 500, 40),
    trialMinutes: bounded(limitsRaw.trialMinutes, `${where} limits.trialMinutes`, 1, 240, 20),
    checkMinutes: bounded(limitsRaw.checkMinutes, `${where} limits.checkMinutes`, 1, 60, 10),
    allowUnpriced: limitsRaw.allowUnpriced === true,
    allowHostWorkers: limitsRaw.allowHostWorkers === true,
  };
  const repetitions = bounded(raw.repetitions, `${where} repetitions`, 1, MAX_REPETITIONS, 1);
  if (!Number.isInteger(repetitions) || !Number.isInteger(limits.maxTurns)) fail(where, "repetitions and limits.maxTurns must be whole numbers");
  if (picked.length * configs.length * repetitions > MAX_TRIALS) fail(where, `plans more than ${MAX_TRIALS} trials`);
  const scorers = list(raw.scorers ?? [], `${where} scorers`).map((item, i) => name(item, `${where} scorers[${i}]`));
  return { name: suiteName, description: raw.description === undefined ? "" : text(raw.description, `${where} description`, 300), tasks: picked, configs, repetitions, scorers: [...new Set(scorers)], ...(raw.judge !== undefined ? { judge: model(raw.judge, `${where} judge`) } : {}), limits };
}

/** The six canonical A-F configs for comparing solo, budget-matched solo, teamwork, swarm, evidence-swarm and verified-swarm. */
export function swarmBenchmarkConfigs(
  modelSpec: string,
  thinking: Thinking = "medium",
  options: { matchedMaxTokens?: number; matchedMaxCostUsd?: number; teamworkExtension?: string; swarmExtension?: string; verifierModel?: string } = {},
): Config[] {
  const checkedModel = model(modelSpec, "swarmBenchmarkConfigs model");
  const checkedVerifier = options.verifierModel === undefined ? undefined : model(options.verifierModel, "swarmBenchmarkConfigs verifierModel");
  const swarmExt = options.swarmExtension ? { extensions: [options.swarmExtension] } : {};
  const teamworkExt = options.teamworkExtension ? { extensions: [options.teamworkExtension] } : {};
  return [
    { name: "a-solo", model: checkedModel, thinking, mode: "solo" },
    { name: "b-solo-budget", model: checkedModel, thinking, mode: "solo", ...(options.matchedMaxTokens !== undefined ? { maxTokens: options.matchedMaxTokens } : {}), ...(options.matchedMaxCostUsd !== undefined ? { maxCostUsd: options.matchedMaxCostUsd } : {}) },
    { name: "c-teamwork", model: checkedModel, thinking, mode: "teamwork", ...teamworkExt },
    { name: "d-swarm", model: checkedModel, thinking, mode: "swarm", ...swarmExt },
    { name: "e-swarm-evidence", model: checkedModel, thinking, mode: "swarm_evidence", ...swarmExt },
    { name: "f-swarm-verified", model: checkedModel, thinking, mode: "swarm_verified", ...swarmExt, ...(checkedVerifier !== undefined ? { verifierModel: checkedVerifier } : {}) },
  ];
}

async function entries(dir: string) {
  try { return await readdir(dir, { withFileTypes: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return []; throw error; }
}

export async function loadScorers(root: string): Promise<Map<string, Scorer>> {
  const dir = join(root, "scorers"), out = new Map<string, Scorer>();
  for (const item of await entries(dir)) if (item.isFile() && item.name.endsWith(".md")) {
    const scorer = parseScorer(item.name, await readFile(join(dir, item.name), "utf8"));
    out.set(scorer.name, scorer);
  }
  return out;
}

export async function listSuites(root: string): Promise<string[]> {
  return (await entries(join(root, "suites"))).filter((item) => item.isDirectory() && NAME.test(item.name)).map((item) => item.name).sort();
}

/** The suite `suites/<name>/suite.yaml` with its `tasks/*.yaml`, and the scorers it names, all validated; any error refuses the whole suite. */
export async function loadSuite(root: string, suiteName: string): Promise<{ suite: Suite; scorers: Scorer[] }> {
  name(suiteName, "suite name");
  const dir = join(root, "suites", suiteName);
  const source = await readFile(join(dir, "suite.yaml"), "utf8").catch((error) => error.code === "ENOENT" ? fail(`suite ${suiteName}`, `no ${join(dir, "suite.yaml")}`) : Promise.reject(error));
  const tasks = new Map<string, Task>();
  for (const item of await entries(join(dir, "tasks"))) if (item.isFile() && item.name.endsWith(".yaml")) {
    const task = parseTask(item.name, await readFile(join(dir, "tasks", item.name), "utf8"));
    tasks.set(task.name, task);
  }
  const suite = parseSuite(suiteName, source, tasks);
  const all = await loadScorers(root);
  return { suite, scorers: suite.scorers.map((item) => all.get(item) ?? fail(`suite ${suiteName}`, `scorer ${item} has no scorers/${item}.md`)) };
}
