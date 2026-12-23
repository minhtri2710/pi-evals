import { type Api, type AssistantMessage, createAssistantMessageEventStream, type Context, type Model, type SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { capRequest, refusal } from "@minhtri2710/pi-durable-shared/budget";

type Stream = (model: Model<Api>, context: Context, options?: SimpleStreamOptions) => ReturnType<typeof createAssistantMessageEventStream>;
export type TrialBudget = {
  /** The context a request's cost is estimated from, where that is not the one sent. */
  weigh?: (context: Context) => Context;
  /** Dollars left, without what requests in flight may still cost. */
  remaining: () => number;
  /** Why no request may be sent any more, once the trial has stopped. */
  stopped: () => string | undefined;
  /** Called with each response as it ends, before its caller sees the end. */
  settled: (model: Model<Api>, message: AssistantMessage) => void;
  refused: (reason: string) => void;
};

/** The response adapters that either omit the cap by configuration or reject it for ChatGPT sign-in. */
export async function outputCapProblem(runtime: ModelRuntime, model: Model<Api>, options?: SimpleStreamOptions): Promise<string | undefined> {
  if (model.api !== "openai-responses" && model.api !== "openai-codex-responses") return;
  if ((model.compat as { supportsMaxOutputTokens?: boolean } | undefined)?.supportsMaxOutputTokens === false) return "its adapter disables the output cap";
  if (model.api !== "openai-responses" || model.provider !== "openai") return;
  const resolved = await runtime.getAuth(model, { apiKey: options?.apiKey, env: options?.env, signal: options?.signal });
  const apiKey = options?.apiKey ?? resolved?.auth.apiKey;
  if ((resolved?.auth.baseUrl ?? model.baseUrl) === "https://api.openai.com/v1" && !apiKey?.startsWith("sk-")) {
    return "ChatGPT sign-in does not support the output cap; use an OpenAI API key";
  }
}

/**
 * `runtime` with every chat request, of the session and of the workers its extensions start (they reach models through the
 * session's registry, which is this runtime), first fitted into the budget. Requests run side by side, so the most each may
 * cost is set aside until it ends; one that does not fit beside them waits for one to end, and is refused only when alone.
 */
export function budgetedRuntime(runtime: ModelRuntime, budget: TrialBudget): ModelRuntime {
  let reserved = 0, inFlight = 0, waiting: (() => void)[] = [];
  const admit = async (model: Model<Api>, context: Context, options: SimpleStreamOptions | undefined) => {
    const problem = await outputCapProblem(runtime, model, options);
    if (problem) return { refused: problem };
    const weighed = budget.weigh?.(context) ?? context, whole = capRequest(model, weighed, options, Number.MAX_SAFE_INTEGER);
    for (;;) {
      const stopped = budget.stopped();
      if (stopped) return { refused: stopped };
      const capped = capRequest(model, weighed, options, budget.remaining() - reserved);
      const fits = "options" in capped && "options" in whole && capped.maxCostUsd >= whole.maxCostUsd;
      if (fits || !inFlight || options?.signal?.aborted) {
        // Set aside here, with no await since the check: a request admitted meanwhile would count on the same dollars.
        if ("options" in capped) { reserved += capped.maxCostUsd; inFlight++; }
        return capped;
      }
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
  };
  const guard = (stream: Stream): Stream => (model, context, options) => {
    const out = createAssistantMessageEventStream();
    const end = (message: AssistantMessage) => { out.push({ type: "error", reason: "error", error: message }); out.end(message); };
    void (async () => {
      const capped = await admit(model, context, options);
      if ("refused" in capped) { if (!budget.stopped()) budget.refused(capped.refused); return end(refusal(model, capped.refused)); }
      let open = true;
      const settle = (message?: AssistantMessage) => {
        if (!open) return;
        open = false;
        reserved -= capped.maxCostUsd;
        inFlight--;
        if (message) budget.settled(model, message);
        for (const next of waiting.splice(0)) next();
      };
      try {
        const inner = stream(model, context, capped.options);
        for await (const event of inner) {
          if (event.type === "done") settle(event.message); else if (event.type === "error") settle(event.error);
          out.push(event);
        }
        const message = await inner.result();
        settle(message);
        out.end(message);
      } finally { settle(); }
    })().catch((error) => end(refusal(model, error instanceof Error ? error.message : String(error))));
    return out;
  };
  const streamSimple = guard(((model, context, options) => runtime.streamSimple(model, context, options)) as Stream);
  const stream = guard(((model, context, options) => runtime.stream(model, context, options as never)) as Stream);
  const own: Record<PropertyKey, unknown> = {
    streamSimple, stream,
    completeSimple: (...args: Parameters<Stream>) => streamSimple(...args).result(),
    complete: (...args: Parameters<Stream>) => stream(...args).result(),
  };
  // The runtime's own methods run on the runtime, so a request it routes to another model is not fitted twice.
  return new Proxy(runtime, { get: (target, key) => {
    if (Object.hasOwn(own, key)) return own[key];
    const value = Reflect.get(target, key, target);
    return typeof value === "function" ? value.bind(target) : value;
  } });
}
