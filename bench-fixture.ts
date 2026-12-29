import { execFileSync } from "node:child_process";
import { mkdtemp, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type AssistantMessage, calculateCost, createAssistantMessageEventStream, createProvider, fauxAssistantMessage, fauxProvider, fauxToolCall, InMemoryCredentialStore } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@earendil-works/pi-ai/utils/estimate";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { Suite, Task } from "./definitions.ts";
/** Boots a Gondolin microVM, which cannot nest: skipped only inside the sandbox's guest, marked by the variable only it sets. */
export const vm = { skip: process.env.PI_SANDBOX_GUEST === "1" && "boots a Gondolin microVM, which cannot nest inside the sandbox guest; runs on the host" };

/**
 * A faux provider whose every response costs `cost` dollars, so budgets can be tested, and a "metered" model ($100 per
 * million tokens) that bills the estimated input and its whole output cap, the most a request may cost, recording each cap.
 */
export async function setup(cost = 0.01) {
  const faux = fauxProvider({ provider: "faux", models: [{ id: "a", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, { id: "b", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, { id: "judge", cost: { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } }, { id: "metered", cost: { input: 100, output: 100, cacheRead: 100, cacheWrite: 100 } }] });
  const caps: number[] = [];
  const priced = (model: any, context: any, options: any, message: AssistantMessage): AssistantMessage => {
    if (model.id !== "metered") return { ...message, usage: { ...message.usage, cost: { ...message.usage.cost, total: cost } } };
    caps.push(options.maxTokens);
    const usage = { input: estimateContextTokens(context).tokens, output: options.maxTokens, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
    calculateCost(model, usage);
    return { ...message, usage };
  };
  const streamSimple: typeof faux.provider.streamSimple = (model, context, options) => {
    const inner = faux.provider.streamSimple(model, context, options), outer = createAssistantMessageEventStream();
    void (async () => { for await (const event of inner) outer.push(event.type === "done" ? { ...event, message: priced(model, context, options, event.message) } : event.type === "error" ? { ...event, error: priced(model, context, options, event.error) } : event); })();
    return outer;
  };
  const runtime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  runtime.registerNativeProvider(createProvider({ id: "faux", auth: { apiKey: { name: "Faux", resolve: async () => ({ auth: {} }) } }, models: faux.models, api: { stream: streamSimple, streamSimple } }));
  const root = await mkdtemp(join(tmpdir(), "evals-bench-"));
  const repo = join(root, "repo"), data = join(root, "evals"), work = join(root, "work");
  await mkdir(repo); await mkdir(work);
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.email=t@t", "-c", "user.name=t", "-c", "commit.gpgsign=false", "-c", "core.hooksPath=/dev/null", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  git("add", "."); git("commit", "-qm", "one");
  const first = git("rev-parse", "HEAD");
  await writeFile(join(repo, "a.txt"), "two\n");
  git("commit", "-qam", "two");
  const reported: { model: string; cost: number }[] = [];
  return { faux, caps, runtime, root, repo, data, work, first, reported, deps: { dataDir: data, runtime, workRoot: work, report: (provider: string, model: string, usage: any) => reported.push({ model: `${provider}/${model}`, cost: usage.cost.total }) } };
}
// The trial clock runs while the microVM boots, and no test is of it: ten minutes keeps it out of play on a loaded host.
export const limits = { maxCostUsd: 10, maxTurns: 10, trialMinutes: 10, checkMinutes: 1, allowUnpriced: false };
export const task = (repo: string, commit: string, extra: Partial<Task> = {}): Task => ({ name: "t1", repo, commit, prompt: "make out.txt", setup: [], checks: ["test -f out.txt", "grep -qx one a.txt"], tools: ["read", "write"], network: false, ...extra });
export const suite = (tasks: Task[], extra: Partial<Suite> = {}): Suite => ({ name: "s", description: "", tasks, configs: [{ name: "a", model: "faux/a", thinking: "off" }, { name: "b", model: "faux/b", thinking: "off" }], repetitions: 1, scorers: [], limits, ...extra });
export const writes = () => fauxAssistantMessage([fauxToolCall("write", { path: "out.txt", content: "x" })], { stopReason: "toolUse" });
