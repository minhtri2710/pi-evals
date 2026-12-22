import type { Api, AssistantMessage, Context, Message, Model, SimpleStreamOptions } from "@earendil-works/pi-ai";
import { estimateContextTokens } from "@minhtri2710/pi-durable-shared/token-estimate";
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
  | { type: "transcript"; messages: unknown[] }
  | { type: "end"; metrics: SessionMetrics; error?: string };

const LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"];
/**
 * What a guest may choose of a request, each only in the form the budget can reckon with. Where it goes and with which
 * credentials is the host's to say, so a key, header, URL or environment is not among them; neither are samplingParams,
 * which pi-ai lays over the whole request body, its model and output limit included, thinkingBudgets, which move that
 * limit, nor the callbacks and recorders that cannot cross.
 */
const OPTIONS: Record<string, (value: unknown) => boolean> = {
  temperature: Number.isFinite,
  maxTokens: (value) => Number.isInteger(value) && (value as number) > 0,
  cacheRetention: (value) => ["none", "short", "long"].includes(value as string),
  sessionId: (value) => typeof value === "string",
  disableContinuation: (value) => typeof value === "boolean",
  toolChoice: (value) => typeof value === "string" || (typeof value === "object" && value !== null),
  reasoning: (value) => LEVELS.includes(value as string),
};
/** Read by the guest to send and again by the host, which trusts nothing the guest sent. */
export function requestOptions(options: unknown): SimpleStreamOptions {
  const given = (options && typeof options === "object" ? options : {}) as Record<string, unknown>;
  return Object.fromEntries(Object.entries(OPTIONS).filter(([key, valid]) => valid(given[key])).map(([key]) => [key, given[key]])) as SimpleStreamOptions;
}

const NO_USAGE = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
/** What an image may be: a provider can take another type, such as a PDF or plain text, for a document and bill all of it. */
const IMAGES = ["image/png", "image/jpeg", "image/gif", "image/webp"];
/** The content blocks pi-ai's types give each role. An adapter may send any other as a file, which no estimate here covers. */
const BLOCKS: Record<Message["role"], readonly string[]> = { system: ["text"], user: ["text", "image"], assistant: ["text", "thinking", "toolCall"], toolResult: ["text", "image"] };
const COUNTS = ["input", "output", "cacheRead", "cacheWrite", "totalTokens"] as const;
/**
 * The messages of a guest's request; the prompt and the tools are in them, and anything beside them is dropped. pi-ai
 * works the output limit out from their size and drops a limit that is not a number, so a usage that is not all counts
 * is replaced and messages whose size is not a number are refused.
 */
export function requestContext(context: unknown): Context {
  const given = (context as Context | null)?.messages;
  if (!Array.isArray(given)) throw new Error("the request has no messages");
  for (const { role, content } of given as Message[]) {
    if (!Object.hasOwn(BLOCKS, role)) throw new Error("the request holds a message of an unknown role");
    if (typeof content === "string" && (role === "user" || role === "system")) continue;
    if (!Array.isArray(content) || !content.every((block) => BLOCKS[role].includes(block?.type) && (block.type !== "image" || IMAGES.includes(block.mimeType)))) throw new Error(`the request holds ${role} content of an unknown type`);
  }
  const messages = (given as Message[]).map((message) => message.role === "assistant" && !COUNTS.every((key) => Number.isFinite(message.usage?.[key]) && message.usage[key] >= 0) ? { ...message, usage: NO_USAGE } : message);
  if (!Number.isFinite(estimateContextTokens(messages.map((message) => message.role === "assistant" ? { ...message, usage: NO_USAGE } : message)).tokens)) throw new Error("the request's messages are malformed");
  return { messages };
}
/**
 * `context` as the budget should weigh one a guest sent: the length of all it says, whatever its form. The usage it
 * reports for earlier answers could make a long conversation look short, and text hidden in a field pi-ai's estimate
 * does not count would be sent uncounted. An image counts as in that estimate; a tool result's details are not sent.
 */
export function weighed(context: Context): Context {
  const image = "i".repeat(4800);
  // Only where a provider sends an image: an object that calls itself one elsewhere, as in a tool call's arguments, is sent as text.
  const content = (message: Message) => (message.role === "user" || message.role === "toolResult") && Array.isArray(message.content) ? message.content.map((block) => block?.type === "image" ? image : block) : message.content;
  const text = JSON.stringify(context.messages.map((message) => ({ ...message, content: content(message), usage: undefined, details: undefined })));
  return { messages: [{ role: "user", content: text, timestamp: 0 }] };
}
