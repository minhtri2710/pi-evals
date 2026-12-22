import type { Api, AssistantMessage, Context, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import type { Thinking } from "./definitions.ts";
import type { SessionMetrics } from "./metrics.ts";

/** What the session in the VM is: `models` are all it can use, the first its own; `extensions` are paths in the guest. */
type GuestSpec = { prompt: string; instructions: string; tools: string[]; thinking: Thinking; extensions: string[]; models: Model<Api>[] };
/** The lines guest.ts reads and writes. */
export type ToGuest = { type: "spec"; spec: GuestSpec } | { type: "reply"; id: number; message: AssistantMessage } | { type: "stop" };
export type FromGuest =
  | { type: "request"; id: number; provider: string; model: string; context: Context; options: SimpleStreamOptions }
  | { type: "abort"; id: number }
  | { type: "turn"; stopReason: string; error?: string }
  | { type: "tool"; isError: boolean }
  | { type: "end"; messages: unknown[]; metrics: SessionMetrics; error?: string };

/**
 * What a guest may choose of a request. Where it goes and with which credentials is the host's to say, so a key,
 * header, URL or environment is not among them; neither are the callbacks and recorders that cannot cross.
 */
const OPTIONS = ["temperature", "samplingParams", "maxTokens", "cacheRetention", "sessionId", "disableContinuation", "toolChoice", "reasoning", "thinkingBudgets"] as const;
/** Read by the guest to send and again by the host, which trusts nothing the guest sent. */
export function requestOptions(options: unknown): SimpleStreamOptions {
  const given = (options && typeof options === "object" ? options : {}) as Record<string, unknown>;
  const kept = Object.fromEntries(OPTIONS.filter((key) => given[key] !== undefined && given[key] !== null).map((key) => [key, given[key]]));
  if (!(typeof kept.maxTokens === "number" && kept.maxTokens > 0)) delete kept.maxTokens;
  return kept as SimpleStreamOptions;
}
