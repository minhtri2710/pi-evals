import { createReadStream } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { readDurableStore } from "@minhtri2710/pi-durable-shared/durable-store";

export type TrialMetrics = {
  falseCompletion: boolean;
  timeToVerifiedMs?: number;
  idleMs?: number;
  duplicateWork?: number;
  fixRounds?: number;
  usefulHandoffs?: number;
  workerTokens?: number;
  workerCostUsd?: number;
};

export type SessionMetrics = {
  workerTokens: number;
  workerCostUsd: number;
  workerInput: number;
  workerOutput: number;
  workerCacheRead: number;
  workerCacheWrite: number;
  idleMs?: number;
  duplicateWork?: number;
  fixRounds?: number;
  usefulHandoffs?: number;
};

export type TrialMetricsInput = {
  status: string;
  durationMs: number;
  lastStop?: string;
  error?: string;
  session?: Partial<SessionMetrics>;
};

const RESERVED_AUTHORS = new Set(["", "coordinator", "monitor", "user", "all"]);
const num = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;

const normalizePath = (value: string) => value.trim().replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
const pathsOverlap = (a: string, b: string) => {
  const left = normalizePath(a), right = normalizePath(b);
  if (!left || !right) return false;
  return left === right || left.startsWith(`${right}/`) || right.startsWith(`${left}/`);
};

function countOwnsOverlaps(groups: string[][]): number {
  let overlaps = 0;
  for (let i = 0; i < groups.length; i++) {
    for (let j = i + 1; j < groups.length; j++) {
      const seen = new Set<string>();
      for (const a of groups[i]!) {
        for (const b of groups[j]!) {
          if (pathsOverlap(a, b)) {
            const pair = `${normalizePath(a)}|${normalizePath(b)}`;
            if (!seen.has(pair)) { seen.add(pair); overlaps++; }
          }
        }
      }
    }
  }
  return overlaps;
}

const parseTimestamp = (value: unknown): number | undefined => {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string") {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
};

const groupOf = (name: string): string | undefined => /^(.+)-\d+$/.exec(name.toLowerCase())?.[1];
const mentionsInText = (text: string) => [...new Set((text.match(/(?<!\w)@[a-z0-9_-]+/gi) ?? []).map((item) => item.slice(1).toLowerCase()))];
const stripLeadingMentions = (text: string) => text.trim().replace(/^(?:@[a-z0-9_-]+\s+)+/i, "").trim();

function analyzeSwarmDoc(doc: Record<string, unknown>) {
  const workers = Array.isArray(doc.workers) ? doc.workers.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
  const rawMessages = Array.isArray(doc.messages) ? doc.messages.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
  const messages = rawMessages
    .map((msg, index) => ({
      seq: typeof msg.seq === "number" && Number.isFinite(msg.seq) ? msg.seq : index + 1,
      workerId: typeof msg.workerId === "string" ? msg.workerId.toLowerCase() : "",
      text: typeof msg.text === "string" ? msg.text : "",
      mentions: Array.isArray(msg.mentions) ? msg.mentions.filter((m): m is string => typeof m === "string").map((m) => m.toLowerCase()) : mentionsInText(typeof msg.text === "string" ? msg.text : ""),
      timestamp: parseTimestamp(msg.timestamp),
      kind: typeof msg.kind === "string" ? msg.kind.toLowerCase() : undefined,
      verdict: typeof msg.verdict === "string" ? msg.verdict.toLowerCase() : undefined,
      requestId: typeof msg.requestId === "string" ? msg.requestId : undefined,
    }))
    .sort((a, b) => a.seq - b.seq);

  let fixRounds = 0;
  let pendingReviewFail = false;
  const seenPosts = new Set<string>();
  let duplicateWork = countOwnsOverlaps(workers.map((w) => Array.isArray(w.owns) ? w.owns.filter((p): p is string => typeof p === "string") : []));
  let usefulHandoffs = 0;

  for (let i = 0; i < messages.length; i++) {
    const msg = messages[i]!;
    const isBrief = msg.kind === "brief" || msg.requestId?.startsWith("brief:") === true;
    const body = stripLeadingMentions(msg.text);
    const normalizedBody = body.replace(/\s+/g, " ").trim().toLowerCase();

    if (!isBrief && normalizedBody.length >= 12) {
      if (seenPosts.has(normalizedBody)) duplicateWork++;
      else seenPosts.add(normalizedBody);
    }

    if (!isBrief) {
      const explicitFix = msg.kind === "fix" || /\[fix\]/i.test(msg.text) || /^fix(?:\s*:|\s+)/i.test(body);
      const reviewFail = (msg.kind === "review" && msg.verdict === "fail") || (msg.kind === "verdict" && /\b(?:revise|fail)\b/i.test(body)) || /\bVERDICT:\s*(?:REVISE|FAIL)\b|\[(?:revise|fail)\]/i.test(msg.text);
      if (explicitFix) {
        fixRounds++;
        pendingReviewFail = false;
      } else if (reviewFail) {
        pendingReviewFail = true;
      } else if (pendingReviewFail && !RESERVED_AUTHORS.has(msg.workerId)) {
        fixRounds++;
        pendingReviewFail = false;
      }
    }

    if (!isBrief && !RESERVED_AUTHORS.has(msg.workerId)) {
      const targets = new Set(msg.mentions.filter((target) => !RESERVED_AUTHORS.has(target) && target !== msg.workerId));
      if (targets.size) {
        const answered = messages.slice(i + 1).some((later) => {
          if (later.kind === "brief" || later.requestId?.startsWith("brief:") || RESERVED_AUTHORS.has(later.workerId) || later.workerId === msg.workerId) return false;
          const group = groupOf(later.workerId);
          return targets.has(later.workerId) || (group !== undefined && targets.has(group));
        });
        if (answered) usefulHandoffs++;
      }
    }
  }

  const timestamps = messages.map((m) => m.timestamp).filter((ts): ts is number => ts !== undefined).sort((a, b) => a - b);
  let idleMs: number | undefined;
  if (timestamps.length >= 2) {
    idleMs = 0;
    for (let i = 1; i < timestamps.length; i++) {
      const gap = timestamps[i]! - timestamps[i - 1]!;
      if (gap > 0) idleMs += gap;
    }
  }

  return { fixRounds, usefulHandoffs, duplicateWork, idleMs };
}

function analyzeTeamworkDoc(doc: Record<string, unknown>) {
  const workflows = Array.isArray(doc.workflows) ? doc.workflows.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
  let duplicateWork = 0;
  let usefulHandoffs = 0;
  let gateNotes = 0;
  const timestamps: number[] = [];

  for (const wf of workflows) {
    const tasks = Array.isArray(wf.tasks) ? wf.tasks.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
    duplicateWork += countOwnsOverlaps(tasks.map((t) => Array.isArray(t.owns) ? t.owns.filter((p): p is string => typeof p === "string") : []));
    for (const task of tasks) {
      if (typeof task.gateNote === "string" && task.gateNote.trim()) gateNotes++;
    }
    const msgs = Array.isArray(wf.messages) ? wf.messages.filter((item): item is Record<string, unknown> => !!item && typeof item === "object") : [];
    for (let i = 0; i < msgs.length; i++) {
      const msg = msgs[i]!;
      const ts = parseTimestamp(msg.timestamp);
      if (ts !== undefined) timestamps.push(ts);
      const from = typeof msg.from === "string" ? msg.from.toLowerCase() : "";
      const to = typeof msg.to === "string" ? msg.to.toLowerCase() : "";
      if (!from || !to || from === to) continue;
      const replied = msgs.slice(i + 1).some((later) => {
        const laterFrom = typeof later.from === "string" ? later.from.toLowerCase() : "";
        return laterFrom && laterFrom !== from && (to === "all" || laterFrom === to);
      });
      if (replied) usefulHandoffs++;
    }
  }

  timestamps.sort((a, b) => a - b);
  let idleMs: number | undefined;
  if (timestamps.length >= 2) {
    idleMs = 0;
    for (let i = 1; i < timestamps.length; i++) {
      const gap = timestamps[i]! - timestamps[i - 1]!;
      if (gap > 0) idleMs += gap;
    }
  }

  return { duplicateWork, usefulHandoffs, gateNotes, idleMs };
}

type DurableBlock = { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown } | null;
/** A durable store entry as read here; untrusted JSON, so each field is checked where it is used. */
type DurableEntry = {
  kind?: unknown; conversationId?: unknown;
  model?: ({ content?: DurableBlock[] | unknown; toolCallId?: unknown; isError?: unknown; exitCode?: unknown; details?: { exitCode?: unknown; exit_code?: unknown } } | null)[];
};
/** A session file line as read here: only `usage` entries are kept. */
type UsageLine = { type?: unknown; id?: unknown; timestamp?: unknown; usage?: { input?: unknown; output?: unknown; cacheRead?: unknown; cacheWrite?: unknown; totalTokens?: unknown; cost?: { total?: unknown } } };

function countDuplicateFailingCalls(records: Iterable<string>): number {
  const openCalls = new Map<string, string>();
  const failingCounts = new Map<string, number>();
  for (const record of records) {
    let entry: DurableEntry | null;
    try { entry = JSON.parse(record); } catch { continue; }
    const message = entry?.model?.[0];
    if (!entry || !message || typeof message !== "object") continue;
    const conv = String(entry.conversationId ?? "");
    if (entry.kind === "pi.assistant" && Array.isArray(message.content)) {
      for (const block of message.content as DurableBlock[]) {
        if (block?.type === "toolCall" && typeof block.id === "string" && typeof block.name === "string") {
          let args = "";
          try { args = JSON.stringify(block.arguments ?? {}); } catch { args = String(block.arguments ?? ""); }
          openCalls.set(`${conv}:${block.id}`, `${block.name}:${args}`);
        }
      }
    } else if (entry.kind === "pi.tool-result" && typeof message.toolCallId === "string") {
      const key = openCalls.get(`${conv}:${message.toolCallId}`);
      openCalls.delete(`${conv}:${message.toolCallId}`);
      const exit = message.details?.exitCode ?? message.details?.exit_code ?? message.exitCode;
      const failed = message.isError === true || (Number.isInteger(exit) && exit !== 0);
      if (key && failed) failingCounts.set(key, (failingCounts.get(key) ?? 0) + 1);
    }
  }
  let duplicates = 0;
  for (const count of failingCounts.values()) if (count > 1) duplicates += count - 1;
  return duplicates;
}

async function listFiles(root: string): Promise<{ jsonl: string[]; sqlite: string[] }> {
  const jsonl: string[] = [], sqlite: string[] = [];
  const walk = async (dir: string) => {
    let items;
    try { items = await readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const item of items) {
      const full = join(dir, item.name);
      if (item.isDirectory()) await walk(full);
      else if (item.isFile() && item.name.endsWith(".jsonl")) jsonl.push(full);
      else if (item.isFile() && item.name.endsWith(".sqlite")) sqlite.push(full);
    }
  };
  await walk(root);
  return { jsonl: jsonl.sort(), sqlite: sqlite.sort() };
}

/**
 * Reads forwarded worker usage entries from session JSONL files (written via appendUsage) and optional durable SQLite
 * state (`swarm.state`, `teamwork.workflows`, `teamwork.gates.*`, `entries`). Missing or corrupt files are ignored.
 */
export async function collectSessionMetrics(sessionDir: string): Promise<SessionMetrics> {
  const { jsonl, sqlite } = await listFiles(sessionDir);
  let workerInput = 0, workerOutput = 0, workerCacheRead = 0, workerCacheWrite = 0, workerTokens = 0, workerCostUsd = 0;
  const seenUsageKeys = new Set<string>();

  for (const file of jsonl) {
    try {
      const rl = createInterface({ input: createReadStream(file, "utf8"), crlfDelay: Infinity });
      for await (const line of rl) {
        if (!line.trim()) continue;
        let entry: UsageLine | null;
        try { entry = JSON.parse(line); } catch { continue; }
        if (entry?.type !== "usage" || !entry.usage || typeof entry.usage !== "object") continue;
        const key = typeof entry.id === "string" && typeof entry.timestamp === "string" ? `${entry.id}|${entry.timestamp}|usage` : undefined;
        if (key) {
          if (seenUsageKeys.has(key)) continue;
          seenUsageKeys.add(key);
        }
        const u = entry.usage;
        const input = num(u.input), output = num(u.output), cacheRead = num(u.cacheRead), cacheWrite = num(u.cacheWrite);
        const total = num(u.totalTokens) || (input + output + cacheRead + cacheWrite);
        workerInput += input;
        workerOutput += output;
        workerCacheRead += cacheRead;
        workerCacheWrite += cacheWrite;
        workerTokens += total;
        workerCostUsd += num(u.cost?.total);
      }
    } catch { /* ignore unreadable session file */ }
  }

  let sawBoard = false;
  let fixRounds = 0;
  let usefulHandoffs = 0;
  let duplicateWork = 0;
  let gateDocRounds = 0;
  let gateNotes = 0;
  let swarmIdleMs: number | undefined;
  let teamworkIdleMs: number | undefined;
  let dupFailingCalls = 0;
  let sawEntries = false;

  for (const file of sqlite) {
    try {
      readDurableStore(file, (db) => {
        for (const doc of db.documents("swarm.state")) {
          sawBoard = true;
          const res = analyzeSwarmDoc(doc);
          fixRounds += res.fixRounds;
          usefulHandoffs += res.usefulHandoffs;
          duplicateWork += res.duplicateWork;
          if (res.idleMs !== undefined) swarmIdleMs = (swarmIdleMs ?? 0) + res.idleMs;
        }
        for (const doc of db.documents("teamwork.workflows")) {
          sawBoard = true;
          const res = analyzeTeamworkDoc(doc);
          usefulHandoffs += res.usefulHandoffs;
          duplicateWork += res.duplicateWork;
          gateNotes += res.gateNotes;
          if (res.idleMs !== undefined) teamworkIdleMs = (teamworkIdleMs ?? 0) + res.idleMs;
        }
        for (const doc of db.documents("teamwork.gates.rounds")) {
          sawBoard = true;
          gateDocRounds += num(doc.rounds);
        }
        for (const doc of db.documents("teamwork.gates.fixes")) {
          sawBoard = true;
          gateDocRounds += num(doc.fixes);
        }
        const records = db.entries();
        if (records) {
          sawEntries = true;
          dupFailingCalls += countDuplicateFailingCalls(records);
        }
      });
    } catch { /* ignore missing or corrupt SQLite file */ }
  }

  const out: SessionMetrics = { workerTokens, workerCostUsd, workerInput, workerOutput, workerCacheRead, workerCacheWrite };
  if (sawBoard || gateDocRounds > 0) out.fixRounds = fixRounds + (gateDocRounds > 0 ? gateDocRounds : gateNotes);
  if (sawBoard) out.usefulHandoffs = usefulHandoffs;
  if (sawBoard || sawEntries) out.duplicateWork = duplicateWork + dupFailingCalls;
  const idleMs = swarmIdleMs ?? teamworkIdleMs;
  if (idleMs !== undefined) out.idleMs = idleMs;
  return out;
}

/** Computes §7 trial metrics from trial outcome fields and optional collected session metrics. */
export function computeTrialMetrics(input: TrialMetricsInput): TrialMetrics {
  const out: TrialMetrics = { falseCompletion: input.lastStop === "stop" && !input.error && input.status === "failed" };
  if (input.status === "passed") out.timeToVerifiedMs = input.durationMs;
  const s = input.session;
  if (s) {
    if (s.idleMs !== undefined) out.idleMs = s.idleMs;
    if (s.duplicateWork !== undefined) out.duplicateWork = s.duplicateWork;
    if (s.fixRounds !== undefined) out.fixRounds = s.fixRounds;
    if (s.usefulHandoffs !== undefined) out.usefulHandoffs = s.usefulHandoffs;
    if (s.workerTokens !== undefined) out.workerTokens = s.workerTokens;
    if (s.workerCostUsd !== undefined) out.workerCostUsd = s.workerCostUsd;
  }
  return out;
}
