import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import type { Fact } from "./analytics.ts";

export type Outcome = "ok" | "error" | "cancelled" | "nonzero" | "missing" | "unknown";
const RECEIPT = "pi-evals:tools";
const list = (v: unknown): any[] => Array.isArray(v) ? v : [];
const nameOf = (v: unknown) => typeof v === "string" && v.length && v.length <= 256 && !/[\x00-\x1f\x7f-\x9f]/.test(v) ? v : undefined;
const duration = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0 ? v : undefined;

type Receipt = { id: string; source?: string; exit?: number; skills?: { name: string; reference?: string }[] };

/** Native nested receipts omit structured results and tool origin. Keep just the missing metadata per outer call. */
export function observeTools(pi: ExtensionAPI) {
  const pending = new Map<string, Receipt[]>();
  let sources: Map<string, string> | undefined;
  pi.on("agent_end", () => { pending.clear(); sources = undefined; });
  pi.on("tool_result", (e) => {
    sources ??= new Map(pi.getAllTools().map(({ name, sourceInfo }) => {
      const file = basename(sourceInfo.path);
      const pkg = file === "index.ts" || file === "index.js" ? basename(dirname(sourceInfo.path)) : file;
      return [name, sourceInfo.source === "builtin" ? "builtin" : "extension:" + pkg];
    }));
    const receipt: Receipt = { id: e.toolCallId, source: sources.get(e.toolName) };
    const value = e.structuredContent;
    if (e.toolName === "bash" && value && typeof value === "object" && "exit_code" in value && typeof value.exit_code === "number") receipt.exit = value.exit_code;
    if (e.parentToolCallId && e.toolName === "skill_search" && !e.isError) {
      receipt.skills = list((e.details as any)?.skillReads).flatMap(item => {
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

function outcome(call: any, receipt?: Receipt): Outcome {
  if (call.status === "cancelled") return "cancelled";
  if (call.status === "unfinished" || call.status === "running") return "missing";
  const exit = receipt?.exit ?? call.details?.exitCode ?? call.details?.exit_code ?? call.exitCode;
  if (Number.isInteger(exit) && exit !== 0) return "nonzero";
  if (call.isError === true || call.status === "error") return "error";
  if (call.isError === false || call.status === "ok") return "ok";
  return "unknown";
}

/** A native receipt and a Code Mode row can describe the same execution. Only the latter knows cancellation. */
function children(message: any) {
  const calls = new Map<string, any>();
  for (const call of list(message.nestedCalls?.calls)) if (call && typeof call.id === "string") calls.set(call.id, call);
  if (message.toolName === "codemode") {
    const rows = list(message.details?.calls);
    // A cancellation before executeTool returns leaves a /? placeholder, never the native ID.
    const resolved = new Set(rows.map(row => row?.id));
    const unfinished = [...calls.values()].filter(c => c.status === "unfinished" && !resolved.has(c.id) && c.id.slice(0, c.id.lastIndexOf("/")) === message.toolCallId);
    for (const [i, call] of rows.entries()) {
      if (!call || typeof call.name !== "string") continue;
      const placeholder = call.id == null || String(call.id).endsWith("/?");
      const match = placeholder && call.status === "cancelled" ? unfinished.findIndex(c => c.name === call.name) : -1;
      const id = match >= 0 ? unfinished.splice(match, 1)[0].id : placeholder ? "?" + i : String(call.id);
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
 * `resume` continues from a saved state: an open call's fact from before comes from `fact` by key, and `touched` lists those it changed.
 */
export function toolEvidence(facts: Fact[], worker?: string, resume?: { state: EvidenceState; fact: (key: string) => Fact }) {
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
  const observe = (entry: any, key: string, at: number) => {
    if (entry.type === "custom" && entry.customType === RECEIPT) {
      for (const item of list(entry.data?.records)) if (typeof item?.id === "string") receipts.set(item.id, item);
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
    let pending = entry.parentId === undefined ? latest : branches.get(entry.parentId) ?? [];
    if (message?.role === "assistant") {
      pending = [];
      for (const [i, block] of list(message.content).entries()) {
        if (block?.type !== "toolCall" || typeof block.id !== "string") continue;
        const fact: Fact = { key: key + ":call:" + i, kind: "tool", at, layer: "direct", outcome: "missing", worker,
          tool: nameOf(block.name) ?? "?", provider: nameOf(message.provider), model: nameOf(message.responseModel ?? message.model) };
        facts.push(fact);
        pending.push({ id: block.id, key: fact.key, fact });
      }
    } else if (message?.role === "toolResult") {
      const match = pending.find((p) => p.id === message.toolCallId);
      if (match) pending = pending.filter((p) => p !== match);
      const direct: Fact = match ? factOf(match) : { key, kind: "tool", at, layer: "direct", worker };
      if (!match) facts.push(direct);
      const apply = (fact: Fact, call: any, id: string) => {
        const receipt = receipts.get(id);
        receipts.delete(id);
        fact.source = nameOf(receipt?.source);
        fact.outcome = outcome(call, receipt);
        fact.error = fact.outcome === "error";
        fact.duration = duration(call.durationMs);
        fact.tool = nameOf(call.toolName ?? call.name) ?? "?";
        if (fact.tool === "skill_search" && fact.outcome === "ok") {
          const reads = fact.layer === "direct" ? call.details?.skillReads : receipt?.skills;
          for (const [i, item] of list(reads).entries()) skillFact(item?.name, "loaded", fact.key + ":skill:" + i, item?.reference);
        }
      };
      apply(direct, message, message.toolCallId);
      for (const [i, [id, child]] of [...children(message)].entries()) {
        const nested: Fact = { kind: "tool", key: direct.key + ":nested:" + i, at: direct.at, provider: direct.provider, model: direct.model, layer: "nested", worker };
        apply(nested, child, id);
        facts.push(nested);
      }
    }
    branches.set(entry.id, pending);
    latest = pending;
  };
  return Object.assign(observe, { save, touched: () => [...touched] });
}

/** Worker usage already arrives via appendUsage. Only index tool evidence from matching durable sessions. */
export function workerPaths(path: string, id: string, files: Map<string, string>) {
  const hash = createHash("sha256").update(id).digest("hex").slice(0, 24);
  return ["pi-orchestrator", "pi-teamwork", "pi-swarm", "pi-workflow"].flatMap(worker => {
    const file = join(dirname(path), worker + "-" + hash + ".sqlite");
    return files.has(file) ? [{ worker, file, stamp: files.get(file) + ":" + files.get(file + "-wal") }] : [];
  });
}

export function workerFacts(file: string, worker: string, facts: Fact[], signal?: AbortSignal) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const conversations = new Map<number, ReturnType<typeof toolEvidence>>();
    db.exec("PRAGMA trusted_schema=OFF; PRAGMA query_only=ON");
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='entries'").get()) return;
    for (const row of db.prepare("SELECT record FROM entries ORDER BY id").iterate()) {
      signal?.throwIfAborted();
      const e = JSON.parse(String(row.record));
      if (e.kind !== "pi.tool-result" && e.kind !== "pi.assistant") continue;
      const message = e.model?.[0];
      if (!Number.isFinite(message?.timestamp)) continue;
      let observe = conversations.get(e.conversationId);
      if (!observe) conversations.set(e.conversationId, observe = toolEvidence(facts, worker));
      observe({ type: "message", id: e.id, message }, basename(file) + ":" + e.id, message.timestamp);
    }
  } finally { db.close(); }
}
