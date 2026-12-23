import { mkdir } from "node:fs/promises";
import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { usePiModules } from "@minhtri2710/pi-durable-shared/pi-modules";
import { readLines } from "@minhtri2710/pi-durable-shared/sandbox";
import type { FromGuest, ToGuest } from "./guest-protocol.ts";

/**
 * Runs inside a trial's microVM (guest-session.ts starts it there): one Pi session with the mode's extensions, whose
 * workers, git and checks so run in the VM too. It has no credentials and no network: every model request goes to the
 * host over stdout and its answer comes back over stdin.
 */
const write = process.stdout.write.bind(process.stdout);
// stdout carries the protocol, so what an extension prints goes to stderr.
process.stdout.write = process.stderr.write.bind(process.stderr) as typeof process.stdout.write;
const send = (message: FromGuest) => new Promise<void>((resolve) => { write(`${JSON.stringify(message)}\n`, () => resolve()); });
const text = (error: unknown) => error instanceof Error ? error.message : String(error);

// Before anything that imports a Pi package, as guest-protocol.ts does: an installed pi-evals has none of its own.
usePiModules();
const { requestOptions } = await import("./guest-protocol.ts");
const { createAssistantMessageEventStream, createProvider, InMemoryCredentialStore } = await import("@earendil-works/pi-ai");
const { createAgentSession, DefaultResourceLoader, getAgentDir, ModelRuntime, SessionManager, SettingsManager } = await import("@earendil-works/pi-coding-agent");
const { collectSessionMetrics } = await import("./metrics.ts");

const waiting = new Map<number, (message: AssistantMessage) => void>();
/** The one session of this process, as the host's lines steer it. */
const guest = { requests: 0, stopped: false, abort: () => {} };
const streamSimple = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => {
  const stream = createAssistantMessageEventStream(), id = ++guest.requests;
  const onAbort = () => void send({ type: "abort", id });
  waiting.set(id, (message) => {
    waiting.delete(id);
    options?.signal?.removeEventListener("abort", onAbort);
    if (message.stopReason === "error" || message.stopReason === "aborted") stream.push({ type: "error", reason: message.stopReason, error: message });
    else stream.push({ type: "done", reason: message.stopReason as "stop", message });
    stream.end(message);
  });
  void send({ type: "request", id, provider: model.provider, model: model.id, context, options: requestOptions(options) });
  if (options?.signal?.aborted) onAbort(); else options?.signal?.addEventListener("abort", onAbort, { once: true });
  return stream;
};

async function run({ spec }: Extract<ToGuest, { type: "spec" }>) {
  const cwd = process.cwd(), agentDir = getAgentDir(), sessionDir = `${agentDir}/sessions`;
  await mkdir(sessionDir, { recursive: true });
  const modelRuntime = await ModelRuntime.create({ credentials: new InMemoryCredentialStore(), modelsPath: null, refreshOnCreate: false });
  for (const id of new Set(spec.models.map((model) => model.provider))) {
    modelRuntime.registerNativeProvider(
      createProvider({
        id,
        auth: { apiKey: { name: "The host", resolve: async () => ({ auth: {} }) } },
        models: spec.models.filter((model) => model.provider === id),
        api: { stream: streamSimple, streamSimple }
      }));
  }
  const resourceLoader = new DefaultResourceLoader({
    cwd,
    agentDir,
    noExtensions: true,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
    additionalExtensionPaths: spec.extensions,
    appendSystemPrompt: [spec.instructions]
  });
  await resourceLoader.reload();
  const { extensions, errors } = resourceLoader.getExtensions();
  if (errors.length) throw new Error(`an extension does not load in the sandbox: ${errors.map((item) => `${item.path}: ${item.error}`).join("; ")}`);
  const offered = new Set([...spec.tools, ...extensions.flatMap((extension) => [...extension.tools.keys()])]);
  const settingsManager = SettingsManager.inMemory({ compaction: { enabled: false }, retry: { enabled: true, maxRetries: 2 }, cacheWarming: "off" } as Parameters<typeof SettingsManager.inMemory>[0]);
  const { session } = await createAgentSession({
    cwd,
    agentDir,
    model: modelRuntime.getModel(spec.models[0]!.provider, spec.models[0]!.id)!,
    thinkingLevel: spec.thinking,
    modelRuntime,
    resourceLoader,
    tools: [...offered],
    sessionManager: SessionManager.create(cwd, sessionDir),
    settingsManager
  });
  let error: string | undefined;
  try {
    const extra = session.getAllTools().map((tool) => tool.name).filter((name) => !offered.has(name));
    if (extra.length) throw new Error(`the session offers tools the task does not allow: ${extra.join(", ")}`);
    session.subscribe((event) => {
      if (event.type === "message_end" && event.message.role === "assistant") void send({ type: "turn", stopReason: event.message.stopReason, ...(event.message.errorMessage ? { error: event.message.errorMessage } : {}) });
      else if (event.type === "tool_execution_end" && !event.parentToolCallId) void send({ type: "tool", isError: event.isError });
    });
    guest.abort = () => void session.abort();
    await session.bindExtensions({});
    if (!guest.stopped) await session.prompt(spec.prompt);
  } catch (cause) { error = text(cause); }
  // Sent first, so an extension that is slow to stop does not lose it.
  await send({ type: "transcript", messages: session.messages });
  // Extensions stop their workers and report their usage here: dispose() alone tells them nothing.
  await session.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
  session.dispose();
  await send({ type: "end", metrics: await collectSessionMetrics(sessionDir), ...(error ? { error } : {}) });
}

for await (const line of readLines(process.stdin)) {
  const message = JSON.parse(line) as ToGuest;
  if (message.type === "reply") waiting.get(message.id)?.(message.message);
  else if (message.type === "stop") { guest.stopped = true; guest.abort(); }
  else void run(message).then(() => process.exit(0), (error) => { console.error(text(error)); process.exit(1); });
}
