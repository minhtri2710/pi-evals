import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { readDurableStore } from "@minhtri2710/pi-durable-shared/durable-store";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Fact, Usage } from "./analytics.ts";
import { causeOf, errorMessage, relays, type Fingerprint } from "./causes.ts";

export type Outcome = "ok" | "error" | "cancelled" | "nonzero" | "missing" | "unknown";
const RECEIPT = "pi-evals:tools";
/** The items of a JSON array, typed as the shape they are read as; each field is still checked where it is used. */
const list = <T extends object = Record<string, unknown>>(v: unknown): (T | null | undefined)[] => Array.isArray(v) ? v : [];
const nameOf = (v: unknown) => typeof v === "string" && v.length && v.length <= 256 && !/[\x00-\x1f\x7f-\x9f]/.test(v) ? v : undefined;
const duration = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

type Receipt = { id: string; source?: string; exit?: number; skills?: { name: string; reference?: string }[] };

/**
 * Untrusted JSON of a session file or durable store, as the analytics read it: a tool call block, a Code Mode call row,
 * or a tool result. Fields typed `unknown` are checked where they are read.
 */
export type RawCall = {
  type?: unknown; id?: unknown; name?: unknown; toolName?: unknown; status?: unknown; isError?: unknown; exitCode?: unknown; durationMs?: unknown;
  args?: unknown; error?: unknown; arguments?: { command?: unknown; code?: unknown };
  details?: { exitCode?: unknown; exit_code?: unknown; skillReads?: unknown; calls?: unknown };
};
export type RawMessage = RawCall & {
  role?: unknown; content?: unknown; provider?: string; model?: string; responseModel?: string; usage?: Usage; stopReason?: unknown; errorMessage?: unknown;
  toolName?: string; toolCallId?: string; timestamp?: unknown; toolsAdded?: unknown; sections?: { codemode?: unknown }; nestedCalls?: { calls?: unknown };
};
/** A session file entry; `id` is checked to be a string before it is observed. */
export type RawEntry = {
  id: string; parentId?: string | null; type?: unknown; timestamp?: unknown; message?: RawMessage; customType?: unknown;
  kind?: unknown; provider?: string; model?: string; usage?: Usage;
  data?: { records?: unknown; names?: unknown };
  details?: { skill?: unknown; from?: unknown; to?: unknown; worker?: unknown };
};
/** One record of a durable store's entries: a conversation's message, wrapped. */
export type DurableRecord = { id: string; kind?: unknown; conversationId?: unknown; model?: (RawMessage | null)[] };

/** Programs whose first plain word is a subcommand worth counting (git diff, npm run, npx tsc); for others it may be a file name. */
const SUBCOMMANDS = new Set(["git", "npm", "npx", "pnpm", "yarn", "bun", "bunx", "cargo", "go", "docker", "kubectl", "gh", "brew", "pip", "uv"]);
const PREFIX = new Set(["if", "while", "until", "then", "do", "else", "elif", "!", "time"]);
const SKIP = new Set(["cd", "for", "case", "fi", "done", "esac", "in"]);
const PROGRAM = /^[a-z][a-z0-9._+-]{0,39}$/, WORD = /^[a-z][a-z0-9-]{0,29}$/;

/**
 * The shapes of a shell command: per simple command, the program's basename, plus its first word for SUBCOMMANDS
 * (`cd x && git diff --stat; sed -n 1p f` -> ["git diff", "sed"]). Quoted text, $(...), ${...}, backticks, comments
 * and heredoc bodies are dropped before splitting, and only plain lowercase names are kept, so no argument, path,
 * flag value or other text of the command comes out. Conservative: what it cannot read as a plain name it skips.
 */
export function commandShapes(command: unknown): string[] {
  if (typeof command !== "string" || command.length > 200_000) return [];
  let text = "", end: string | undefined;
  let simplePrefix = true;
  for (const line of command.split("\n")) {
    if (end !== undefined) { if (line === end) end = undefined; continue; }
    if (line.includes("<<")) {
      // Resume only after an exact delimiter on a simple, self-contained command. For constructs we cannot
      // classify (including multiple redirections), no part of this script is safe to mine for names.
      const simple = simplePrefix && /^([a-z][a-z0-9./ _>-]*)<<[ \t]*'([A-Za-z_][A-Za-z0-9_-]*)'[ \t]*$/.exec(line);
      if (!simple) return [];
      text += simple[1] + "\n";
      end = simple[2];
      continue;
    }
    text += line + "\n";
    if (/['"`\\(){}]/.test(line)) simplePrefix = false;
  }
  if (end !== undefined) return [];
  let skeleton = "", i = 0;
  const close = (open: string, shut: string) => { let depth = 0; do { if (text[i] === open) depth++; else if (text[i] === shut) depth--; else if (text[i] === "\\") i++; i++; } while (depth > 0 && i < text.length); };
  while (i < text.length) {
    const c = text[i]!;
    if (c === "\\") { i += 2; skeleton += "Q"; }
    else if (c === "'") { const j = text.indexOf("'", i + 1); i = j < 0 ? text.length : j + 1; skeleton += "Q"; }
    else if (c === '"' || c === "`") { let j = i + 1; while (j < text.length && text[j] !== c) j += text[j] === "\\" ? 2 : 1; i = j + 1; skeleton += "Q"; }
    else if (c === "$" && (text[i + 1] === "(" || text[i + 1] === "{")) { i++; close(text[i]!, text[i] === "(" ? ")" : "}"); skeleton += "Q"; }
    else if (c === "#" && (i === 0 || /[\s;&|(]/.test(text[i - 1]!))) { const j = text.indexOf("\n", i); i = j < 0 ? text.length : j; }
    else { skeleton += ";&|\n(){}".includes(c) ? "\n" : c; i++; }
  }
  const shapes: string[] = [];
  for (const segment of skeleton.split("\n")) {
    const words = segment.split(/\s+/).filter(Boolean);
    let k = 0;
    while (k < words.length && (PREFIX.has(words[k]!) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[k]!))) k++;
    const word = words[k];
    if (!word || SKIP.has(word)) continue;
    const program = word.slice(word.lastIndexOf("/") + 1);
    if (!PROGRAM.test(program)) continue;
    const sub = words[k + 1];
    shapes.push(SUBCOMMANDS.has(program) && sub && WORD.test(sub) ? program + " " + sub : program);
    if (shapes.length >= 100) break;
  }
  return shapes;
}
const NAME = /^[A-Za-z0-9_.:-]{1,128}$/;
/** A tool name as stored and shown. A model or an MCP server can make one up, so anything but a plain name is "?". */
export const toolName = (v: unknown) => typeof v === "string" && NAME.test(v) ? v : "?";
/**
 * The namespace names a Code Mode section lists, from the lines after "Namespaces of tools scripts can call" up to the
 * section's end: "- <name>: description" or "- <name> (connecting...)". Only the names, never the descriptions.
 */
export function offeredNamespaces(section: unknown): string[] {
  if (typeof section !== "string") return [];
  const lines = section.split("\n");
  const start = lines.indexOf('Namespaces of tools scripts can call; a namespace is not a tool, api("<namespace>") shows its tools:');
  if (start < 0) return [];
  const names: string[] = [];
  let declaration: string | undefined, inSignature = false;
  for (const [i, line] of lines.entries()) {
    if (i <= start) continue;
    if (line === "</codemode>") break;
    if (declaration) {
      if (inSignature && line === "```") { declaration = undefined; inSignature = false; }
      else if (line === "codemode tool declaration:" && lines[i + 1] === "```ts"
        && lines[i + 2]?.startsWith('declare const tools: { ' + declaration + '(')) inSignature = true;
      continue;
    }
    if (line.startsWith("### ")) {
      declaration = /^### `([A-Za-z_$][\w$]*)`/.exec(line)?.[1];
      if (!declaration) break;
      continue;
    }
    const found = /^- ([A-Za-z0-9_.-]{1,64})(?=:| \(|$)/.exec(line);
    if (found) names.push(found[1]!);
  }
  return names;
}
/**
 * The names a Code Mode script asks api() about: api("a"), api("a", "b") and api({ namespace: "a" }). Only quoted plain
 * names directly in the call count; a query text, a variable or anything else is skipped.
 */
export function discoveredNames(code: unknown): string[] {
  if (typeof code !== "string" || code.length > 500_000) return [];
  const names = new Set<string>();
  for (const call of code.matchAll(/\bapi\(\s*([^()]{0,400})\)/g)) {
    const args = call[1]!;
    const quoted = /^(?:(['"`])[A-Za-z0-9_.-]{1,64}\1\s*(?:,\s*)?)+$/.test(args) ? [...args.matchAll(/(['"`])([A-Za-z0-9_.-]{1,64})\1/g)].map((m) => m[2]!) : [];
    const field = /\bnamespace\s*:\s*(['"`])([A-Za-z0-9_.-]{1,64})\1/.exec(args)?.[2];
    for (const name of [...quoted, ...field ? [field] : []]) names.add(name);
  }
  return [...names];
}

/** The command of a bash call: a native call's arguments, or a Code Mode row's JSON args. */
function commandOf(call: RawCall) {
  if (typeof call?.arguments?.command === "string") return call.arguments.command;
  if (typeof call?.args !== "string") return undefined;
  try { return (JSON.parse(call.args) as { command?: unknown } | null)?.command; } catch { return undefined; }
}

/** Native nested receipts omit structured results and tool origin. Keep just the missing metadata per outer call. */
export function observeTools(pi: ExtensionAPI) {
  const pending = new Map<string, Receipt[]>();
  let sources: Map<string, string> | undefined;
  const loadSources = () => new Map(pi.getAllTools().map(({ name, sourceInfo }) => {
    const file = basename(sourceInfo.path);
    const pkg = file === "index.ts" || file === "index.js" ? basename(dirname(sourceInfo.path)) : file;
    return [name, sourceInfo.source === "builtin" ? "builtin" : "extension:" + pkg];
  }));
  pi.on("agent_end", () => { pending.clear(); sources = undefined; });
  pi.on("tool_result", (e) => {
    sources ??= loadSources();
    let source = sources.get(e.toolName);
    if (source === undefined) {
      sources = loadSources();
      source = sources.get(e.toolName);
    }
    const receipt: Receipt = { id: e.toolCallId, source };
    const value = e.structuredContent;
    if (e.toolName === "bash" && value && typeof value === "object" && "exit_code" in value && typeof value.exit_code === "number") receipt.exit = value.exit_code;
    if (e.parentToolCallId && e.toolName === "skill_search" && !e.isError) {
      receipt.skills = list((e.details as RawCall["details"])?.skillReads).flatMap(item => {
        const name = nameOf(item?.name), reference = nameOf(item?.reference);
        return name ? [{ name, ...(reference ? { reference } : {}) }] : [];
      });
    }
    const records = pending.get(e.toolCallId) ?? [];
    pending.delete(e.toolCallId);
    records.push(receipt);
    const parent = e.parentToolCallId;
    if (parent) {
      const siblings = pending.get(parent) ?? [];
      siblings.push(...records);
      pending.set(parent, siblings);
    } else pi.appendEntry(RECEIPT, { records });
  });
}

const exitOf = (call: RawCall, receipt?: Receipt) => receipt?.exit ?? call.details?.exitCode ?? call.details?.exit_code ?? call.exitCode;

function outcome(call: RawCall, receipt?: Receipt): Outcome {
  if (call.status === "cancelled") return "cancelled";
  if (call.status === "unfinished" || call.status === "running") return "missing";
  const exit = exitOf(call, receipt);
  if (Number.isInteger(exit) && exit !== 0) return "nonzero";
  if (call.isError === true || call.status === "error") return "error";
  if (call.isError === false || call.status === "ok") return "ok";
  return "unknown";
}

/** A native receipt and a Code Mode row can describe the same execution. Only the latter knows cancellation. */
function children(message: RawMessage) {
  const calls = new Map<string, RawCall>();
  for (const call of list<RawCall>(message.nestedCalls?.calls)) if (call && typeof call.id === "string") calls.set(call.id, call);
  if (message.toolName === "codemode") {
    const rows = list<RawCall>(message.details?.calls);
    // A cancellation before executeTool returns leaves a /? placeholder, never the native ID.
    const resolved = new Set(rows.map(row => row?.id));
    const unfinished = [...calls].filter(([id, c]) => c.status === "unfinished" && !resolved.has(id) && id.slice(0, id.lastIndexOf("/")) === message.toolCallId);
    for (const [i, call] of rows.entries()) {
      if (!call || typeof call.name !== "string") continue;
      const own = typeof call.id === "string" ? call.id : undefined;
      const placeholder = own === undefined || own.endsWith("/?");
      const match = placeholder && call.status === "cancelled" ? unfinished.findIndex(([, c]) => c.name === call.name) : -1;
      const id = match >= 0 ? unfinished.splice(match, 1)[0]![0] : placeholder ? "?" + i : own;
      const native = calls.get(id);
      calls.set(id, { ...call, durationMs: native?.durationMs ?? call.durationMs });
    }
  }
  return calls;
}

type Pending = { id: string; key: string; fact?: Fact };
type Open = [id: string, key: string][];
/** The open calls and unmatched receipts after a prefix of a session file: enough to continue it without reading the prefix. */
export type EvidenceState = { branches: [string, Open][]; latest: Open; receipts: Receipt[] };

/**
 * Each entry inherits its branch's open calls. Do not join to the latest model or to an unrelated branch.
 * A failed call gets its cause; one that only passes on a failed nested call gets none, so that failure counts once.
 * `resume` continues from a saved state: an open call's fact from before comes from `fact` by key, and `touched` lists those it changed.
 */
export function toolEvidence(facts: Fact[], print: Fingerprint, worker?: string, resume?: { state: EvidenceState; fact: (key: string) => Fact }) {
  const restore = (open: Open): Pending[] => open.map(([id, key]) => ({ id, key }));
  const dump = (open: Pending[]): Open => open.map(p => [p.id, p.key]);
  const branches = new Map<string, Pending[]>(resume?.state.branches.map(([id, open]) => [id, restore(open)]));
  const receipts = new Map<string, Receipt>(resume?.state.receipts.map(r => [r.id, r]));
  let latest: Pending[] = resume ? restore(resume.state.latest) : [];
  const loaded = new Map<string, Fact>(), touched = new Set<Fact>();
  const factOf = (p: Pending) => {
    if (p.fact) return p.fact;
    let fact = loaded.get(p.key);
    if (!fact) loaded.set(p.key, fact = resume!.fact(p.key));
    touched.add(fact);
    return fact;
  };
  const save = (): EvidenceState => ({
    branches: [...branches].flatMap(([id, open]) => open.length ? [[id, dump(open)] as [string, Open]] : []),
    latest: dump(latest),
    receipts: [...receipts.values()].map(({ id, source, exit, skills }) => ({ id, source, exit, skills })),
  });
  const commands = (call: Fact, source: RawCall) => {
    for (const [i, command] of [...new Set(commandShapes(commandOf(source)))].entries()) facts.push({ key: call.key + ":cmd:" + i, kind: "command", at: call.at, tool: "bash", command, layer: call.layer, worker: call.worker });
  };
  const observe = (entry: RawEntry, key: string, at: number) => {
    const system = entry.type === "message" && entry.message?.role === "system" ? entry.message : undefined;
    if (system) {
      // What the model was offered at this point: direct tools by name and the Code Mode namespaces its section lists.
      for (const [i, tool] of list(system.toolsAdded).entries()) if (typeof tool?.name === "string" && NAME.test(tool.name)) facts.push({ key: key + ":offered:" + i, kind: "offered", source: "tool", at, tool: tool.name, worker });
      for (const [i, name] of offeredNamespaces(system.sections?.codemode).entries()) facts.push({ key: key + ":namespace:" + i, kind: "offered", source: "namespace", at, tool: name, worker });
    }
    if (entry.type === "custom" && entry.customType === RECEIPT) {
      for (const item of list<Receipt>(entry.data?.records)) if (typeof item?.id === "string") receipts.set(item.id, item);
    }
    const skillFact = (skill: unknown, source: string, identity: string, reference?: unknown) => {
      const name = nameOf(skill), ref = nameOf(reference);
      if (name && (reference === undefined || ref)) facts.push({ kind: "skill", key: identity, at, skill: name, source, reference: ref, worker });
    };
    if (entry.type === "custom_message" && entry.customType === "skill-autoload") skillFact(entry.details?.skill, "autoload", key);
    if (entry.type === "custom" && entry.customType === "skill-invocation") {
      for (const [i, name] of list(entry.data?.names).entries()) skillFact(name, "explicit", key + ":" + i);
    }
    const message = entry.type === "message" ? entry.message : undefined;
    let pending = entry.parentId === undefined ? latest : entry.parentId === null ? [] : branches.get(entry.parentId) ?? [];
    if (message?.role === "assistant") {
      pending = [];
      for (const [i, block] of list<RawCall>(message.content).entries()) {
        if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
        const fact: Fact = { key: key + ":call:" + i, kind: "tool", at, layer: "direct", outcome: "missing", worker,
          tool: toolName(block.name), provider: nameOf(message.provider), model: nameOf(message.responseModel ?? message.model) };
        facts.push(fact);
        if (fact.tool === "bash") commands(fact, block);
        if (fact.tool === "codemode") for (const [j, name] of discoveredNames(block.arguments?.code).entries()) facts.push({ key: fact.key + ":api:" + j, kind: "discovery", at, tool: name, worker });
        pending.push({ id: block.id, key: fact.key, fact });
      }
    } else if (message?.role === "toolResult") {
      const match = pending.find((p) => p.id === message.toolCallId);
      if (match) pending = pending.filter((p) => p !== match);
      const direct: Fact = match ? factOf(match) : { key, kind: "tool", at, layer: "direct", worker };
      if (!match) facts.push(direct);
      const apply = (fact: Fact, call: RawCall, id: string | undefined, text: (tool: string) => string | undefined) => {
        const receipt = id === undefined ? undefined : receipts.get(id);
        if (id !== undefined) receipts.delete(id);
        fact.source = nameOf(receipt?.source);
        fact.outcome = outcome(call, receipt);
        fact.error = fact.outcome === "error";
        fact.duration = duration(call.durationMs);
        const tool = fact.tool = toolName(call.toolName ?? call.name);
        fact.cause = fact.outcome === "error" || fact.outcome === "nonzero" ? causeOf(tool, fact.outcome, exitOf(call, receipt), text(tool), print) : undefined;
        if (fact.tool === "skill_search" && fact.outcome === "ok") {
          const reads = fact.layer === "direct" ? call.details?.skillReads : receipt?.skills;
          for (const [i, item] of list(reads).entries()) skillFact(item?.name, "loaded", fact.key + ":skill:" + i, item?.reference);
        }
      };
      const said = list<{ type?: unknown; text?: unknown }>(message.content).flatMap((block) => block?.type === "text" && typeof block.text === "string" ? [block.text] : []).join("\n");
      apply(direct, message, message.toolCallId, (tool) => errorMessage(tool, said));
      const failures: unknown[] = [];
      for (const [i, [id, child]] of [...children(message)].entries()) {
        const nested: Fact = { kind: "tool", key: direct.key + ":nested:" + i, at: direct.at, provider: direct.provider, model: direct.model, layer: "nested", worker };
        apply(nested, child, id, (tool) => errorMessage(tool, typeof child.error === "string" ? child.error : ""));
        if (nested.cause !== undefined) failures.push(child.error);
        facts.push(nested);
        if (nested.tool === "bash") commands(nested, child);
      }
      if (direct.cause !== undefined && relays(errorMessage(direct.tool!, said), failures)) direct.cause = undefined;
    }
    branches.set(entry.id, pending);
    latest = pending;
  };
  return Object.assign(observe, { save, touched: () => [...touched] });
}

/** Where the workers of session `id` keep their stores: beside its file `path`. */
export function workerStores(path: string, id: string) {
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 24);
  return ["pi-orchestrator", "pi-teamwork", "pi-swarm", "pi-workflow"].map(worker => ({ worker, file: join(dirname(path), worker + "-" + hash + ".sqlite") }));
}

/** Worker usage already arrives via appendUsage. Only index tool evidence from matching durable sessions. */
export function workerPaths(path: string, id: string, files: Map<string, string>) {
  return workerStores(path, id).flatMap(({ worker, file }) => {
    return files.has(file) ? [{ worker, file, stamp: files.get(file) + ":" + files.get(file + "-wal") }] : [];
  });
}

export function workerFacts(file: string, worker: string, facts: Fact[], print: Fingerprint, signal?: AbortSignal) {
  readDurableStore(file, (store) => {
    const conversations = new Map<unknown, ReturnType<typeof toolEvidence>>();
    for (const record of store.entries() ?? []) {
      signal?.throwIfAborted();
      const e = JSON.parse(record) as DurableRecord;
      if (e.kind !== "pi.tool-result" && e.kind !== "pi.assistant" && e.kind !== "pi.system") continue;
      const message = e.model?.[0];
      const at = message?.timestamp;
      if (!message || typeof at !== "number" || Number.isNaN(new Date(at).getTime())) continue;
      let observe = conversations.get(e.conversationId);
      if (!observe) conversations.set(e.conversationId, observe = toolEvidence(facts, print, worker));
      observe({ type: "message", id: e.id, message }, basename(file) + ":" + e.id, at);
    }
  });
}
