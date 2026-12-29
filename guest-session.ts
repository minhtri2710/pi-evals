import { existsSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import type { Api, AssistantMessage, Model } from "@earendil-works/pi-ai";
import { getAgentDir, getPackageDir, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { refusal } from "@minhtri2710/pi-durable-shared/budget";
import { Sandbox, type Workspace } from "@minhtri2710/pi-durable-shared/sandbox";
import type { Thinking } from "./definitions.ts";
import { type FromGuest, heldBytes, requestContext, requestOptions, type ToGuest } from "./guest-protocol.ts";
import type { SessionMetrics } from "./metrics.ts";

const MACHINE = { memory: "4G", cpus: 4, disk: "16G" };
/** How long a stopped session may take to end before its VM is closed under it. */
const STOP_GRACE_MS = 20_000;
const SETUP_MS = 5 * 60_000;
/**
 * How much of the guest's requests may wait for an answer at once; one beyond it is refused. A swarm has at most 16
 * workers. The count also bounds what a guest could overspend with requests that cost more than the budget weighed.
 */
const MAX_OPEN_BYTES = 1024 * 1024 * 1024, MAX_OPEN_REQUESTS = 32;
/** The most memory one line of the guest may take (see heldBytes); a longer one ends the session before it is parsed. */
const MAX_LINE_BYTES = 256 * 1024 * 1024;
/** A guest's value as short text; String() would trip over the toString of an object it sent. */
const short = (value: unknown) => (typeof value === "string" ? value : JSON.stringify(value) ?? "").slice(0, 2000);

/**
 * The host directory the guest needs for the package `path` is in, and where `path` then is in the guest, under
 * `at`: the package's root or, for one npm installed, the outermost node_modules, where its dependencies may be.
 */
export function packageMount(path: string, at: string): { mounts: Record<string, string>; path: string } {
  const real = realpathSync(path), start = statSync(real).isDirectory() ? real : dirname(real);
  let root = start;
  while (!existsSync(join(root, "package.json")) && dirname(root) !== root) root = dirname(root);
  if (!existsSync(join(root, "package.json"))) throw new Error(`${path} is in no package of its own`);
  const parts = root.split(sep), modules = parts.indexOf("node_modules");
  const dir = modules < 0 ? root : parts.slice(0, modules + 1).join(sep), guest = modules < 0 ? at : `${at}/node_modules`;
  const contains = (parent: string, child: string) => {
    const rel = relative(parent, child);
    return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
  };
  const protectedDirs = [homedir(), getAgentDir(), join(homedir(), ".pi", "agent")];
  for (const path of protectedDirs) {
    const protectedDir = existsSync(path) ? realpathSync(path) : resolve(path);
    if (contains(dir, protectedDir)) throw new Error(`${path} is in no package of its own: the sandbox would see ${dir}`);
  }
  const inside = relative(dir, real).split(sep).join("/");
  return { mounts: { [guest]: dir }, path: inside ? `${guest}/${inside}` : guest };
}

/** The read-only directories a sandboxed session needs: this package, the running Pi and the extensions; throws where one cannot be shown to the guest. */
export function guestPackages(extensions: string[]) {
  const evals = packageMount(fileURLToPath(new URL("guest.ts", import.meta.url)), "/packages/evals"), pi = packageMount(getPackageDir(), "/packages/pi");
  const own = extensions.map((path, index) => packageMount(path, `/packages/extension-${index}`));
  return { mounts: Object.assign({}, evals.mounts, pi.mounts, ...own.map((item) => item.mounts)) as Record<string, string>, entry: evals.path, pi: pi.path, extensions: own.map((item) => item.path) };
}

const METRICS = ["workerTokens", "workerCostUsd", "workerInput", "workerOutput", "workerCacheRead", "workerCacheWrite", "idleMs", "duplicateWork", "fixRounds", "usefulHandoffs"] as const;
const metricsOf = (value: unknown) =>
  Object.fromEntries(
    METRICS.flatMap((key) => {
      const n = (value as Record<string, unknown> | null)?.[key];
      return typeof n === "number" && Number.isFinite(n) && n >= 0 ? [[key, n]] : [];
    })
  ) as SessionMetrics;

export type GuestRun = {
  workspace: Workspace;
  /** Answers the session's requests, its workers' included; the budget is enforced here, on the host. */
  runtime: Pick<ModelRuntime, "streamSimple">;
  models: Model<Api>[];
  extensions: string[];
  prompt: string; instructions: string; tools: string[]; thinking: Thinking;
  onTurn: (stopReason: string, error?: string) => void;
  onTool: (isError: boolean) => void;
  /** Ends the session early; what it did so far stays in the workspace. */
  stop: AbortSignal;
};
export type GuestOutcome = { messages: readonly unknown[]; metrics?: SessionMetrics; error?: string };

/**
 * Runs a session and everything it starts in one offline microVM over `workspace`, edited in place. The guest gets a
 * writable copy of the git metadata on its own disk, for worktrees and commits; the host's stays as it was. What the
 * guest says is untrusted: it names a model of `models`, never an address, and its numbers and texts are only recorded.
 */
export async function runGuestSession(run: GuestRun): Promise<GuestOutcome> {
  const packages = guestPackages(run.extensions), box = new Sandbox(run.workspace, { network: false, mounts: packages.mounts, machine: MACHINE });
  let openBytes = 0, messages: unknown[] = [];
  const flights = new Map<number, AbortController>(), models = new Map(run.models.map((model) => [`${model.provider}/${model.id}`, model]));
  let grace: ReturnType<typeof setTimeout> | undefined, onStop = () => {};
  try {
    // usePiModules finds Pi through a `pi` command on PATH, as outside a sandbox.
    const ready = await box.run(
      `cp -a /workspace/.git /trial.git && mount --bind /trial.git /workspace/.git && mkdir -p /trial/bin && ln -s ${packages.pi}/package.json /trial/bin/pi && git config --global user.name pi-evals && git config --global user.email\
 pi-evals@localhost && git status --short >/dev/null`,
      { signal: run.stop, timeoutMs: SETUP_MS });
    if (ready.code !== 0) throw new Error(`the sandbox could not be prepared (exit ${ready.code}): ${ready.output.slice(-500)}`);
    const guest = await box.start(["node", packages.entry], { PATH: "/trial/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin", PI_CODING_AGENT_DIR: "/trial/agent", PI_OFFLINE: "1" });
    // A write to a guest that has ended fails; `ended` says so.
    const send = (message: ToGuest) => guest.write(`${JSON.stringify(message)}\n`).catch(() => undefined);
    onStop = () => {
      void send({ type: "stop" });
      for (const flight of flights.values()) flight.abort();
      grace = setTimeout(() => void box.close().catch(() => undefined), STOP_GRACE_MS);
    };
    const answer = async ({ id, context, options }: Extract<FromGuest, { type: "request" }>, model: Model<Api>, bytes: number) => {
      const flight = new AbortController();
      flights.set(id, flight);
      openBytes += bytes;
      let message: AssistantMessage;
      try {
        message = await run.runtime.streamSimple(model, requestContext(context, model), { ...requestOptions(options), signal: flight.signal }).result();
        // What an aborted request had written so far comes without its usage: the guest does not get it uncounted.
        if (flight.signal.aborted) message = { ...refusal(model, "aborted"), stopReason: "aborted" };
      } catch (error) { message = refusal(model, short(error instanceof Error ? error.message : error)); }
      await send({ type: "reply", id, message });
      flights.delete(id);
      openBytes -= bytes;
    };
    /** Why a request is not made. */
    const refused = (request: Extract<FromGuest, { type: "request" }>, bytes: number) =>
      !models.has(`${short(request.provider)}/${short(request.model)}`) ? `${short(request.provider)}/${short(request.model)} is not a model of this config`
        : flights.has(request.id) ? "the request's id is in use"
        : flights.size >= MAX_OPEN_REQUESTS || openBytes + bytes > MAX_OPEN_BYTES ? "too many requests at once" : undefined;
    // The host's addresses and headers stay on the host: a header may hold a key.
    void send({
      type: "spec",
      spec: {
        prompt: run.prompt,
        instructions: run.instructions,
        tools: run.tools,
        thinking: run.thinking,
        extensions: packages.extensions,
        models: run.models.map(({ headers: _headers, ...model }) => ({ ...model, baseUrl: "https://host.invalid" }))
      }
    });
    if (run.stop.aborted) onStop(); else run.stop.addEventListener("abort", onStop, { once: true });
    for await (const line of guest.lines) {
      const bytes = heldBytes(line);
      if (bytes > MAX_LINE_BYTES) throw new Error("the sandboxed session sent a message that is too large");
      let message: FromGuest;
      try { message = JSON.parse(line); } catch { continue; }
      if (message?.type === "request") {
        const reason = refused(message, bytes);
        // Waiting for the refusal to be taken keeps a guest that only asks from filling the host's memory with them.
        if (reason) await send({ type: "reply", id: message.id, message: refusal(run.models[0]!, reason) });
        else void answer(message, models.get(`${message.provider}/${message.model}`)!, bytes);
      }
      else if (message?.type === "abort") flights.get(message.id)?.abort();
      else if (message?.type === "turn") run.onTurn(short(message.stopReason), message.error === undefined ? undefined : short(message.error));
      else if (message?.type === "tool") run.onTool(message.isError === true);
      else if (message?.type === "transcript") messages = Array.isArray(message.messages) ? message.messages : [];
      else if (message?.type === "end") return { messages, metrics: metricsOf(message.metrics), ...(message.error ? { error: short(message.error) } : {}) };
    }
    const { code, stderr } = await guest.ended;
    return { messages, error: `the sandboxed session ended early (exit ${code}): ${stderr.trim().slice(-1000)}` };
  } finally {
    clearTimeout(grace);
    run.stop.removeEventListener("abort", onStop);
    for (const flight of flights.values()) flight.abort();
    // Ends every worker and command left before the checks and host git read the workspace.
    await box.close();
  }
}
