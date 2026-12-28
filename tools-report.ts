#!/usr/bin/env node
import { join } from "node:path";
import { parseArgs } from "node:util";
import { usePiModules } from "@minhtri2710/pi-durable-shared/pi-modules";
import type { Group } from "./analytics.ts";

/**
 * pi-evals-tools: tool telemetry outside a Pi session, for a host command such as a factory's inputs. It indexes the
 * session files the same way eval_read does and prints the rows of view tools, bash command shapes and the tools called
 * fewer than --below times: numbers and names only, never message text, arguments or output.
 * Exits 0 with the report, 2 on bad arguments or a failed index.
 */
const USAGE = "Usage: pi-evals-tools [--period 7d] [--tools a,b] [--group tool|model|extension|worker] [--below 5] [--limit 50] [--format json|text]";
const GROUPS: Group[] = ["tool", "model", "extension", "worker"];
const count = (value: string | undefined, fallback: number, flag: string) => {
  if (value === undefined) return fallback;
  if (!/^\d{1,6}$/.test(value)) throw new Error(`${flag} must be a whole number`);
  return Number(value);
};
const controller = new AbortController();
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => controller.abort());
try {
  const { values } = parseArgs({
    options: {
      period: { type: "string" },
      tools: { type: "string" },
      group: { type: "string" },
      below: { type: "string" },
      limit: { type: "string" },
      format: { type: "string" }
    },
    strict: true,
    allowPositionals: false
  });
  const group = (values.group ?? "tool") as Group;
  if (!GROUPS.includes(group)) throw new Error(`--group must be one of ${GROUPS.join(", ")}`);
  const format = values.format ?? "json";
  if (format !== "json" && format !== "text") throw new Error("--format must be json or text");
  const below = count(values.below, 5, "--below"), limit = count(values.limit, 50, "--limit");
  const names = values.tools === undefined ? undefined : values.tools.split(",").map((name) => name.trim());
  if (names && (!names.length || names.some((name) => !name))) throw new Error("--tools must be a comma-separated list of tool names");
  usePiModules();
  const { getAgentDir, SettingsManager } = await import("@earendil-works/pi-coding-agent");
  const { commandStats, formatCommands, formatLowUse, formatTools, indexSessions, lowUseTools, toolStats } = await import("./analytics.ts");
  const { evalsDir, periodFilter, sessionsRoot } = await import("./index.ts");
  const { withStore, withStoreAsync } = await import("./store.ts");
  const filter = periodFilter(values.period, undefined);
  const settings = SettingsManager.create(process.cwd(), undefined, { projectTrusted: false });
  const setting: unknown = settings.getGlobalSettings().sessionDir;
  if (setting && typeof setting !== "string" && !process.env.PI_CODING_AGENT_SESSION_DIR) throw new Error(`sessionDir in ${join(getAgentDir(), "settings.json")} must be a string`);
  const root = sessionsRoot({ sessionDir: typeof setting === "string" ? settings.getSessionDir() : undefined });
  await withStoreAsync(evalsDir(), (db) => indexSessions(db, root, controller.signal));
  const wanted = names && new Set(names), keep = (tool: string) => !wanted || wanted.has(tool);
  const { rows, commands, lowUse } = withStore(evalsDir(), (db) => ({
    rows: toolStats(db, filter, group).filter((row) => keep(row.tool)),
    commands: commandStats(db, filter).slice(0, limit),
    lowUse: lowUseTools(db, filter, below).filter((row) => keep(row.name)),
  }));
  console.log(format === "text"
    ? [`Tools · ${filter.label}${names ? ` · ${names.join(", ")}` : ""}`, formatTools(rows), "", formatCommands(commands), "", formatLowUse(lowUse, below)].join("\n")
    : JSON.stringify({ period: filter.label, since: filter.sinceMs ?? null, group, tools: names ?? null, below, rows, commands, lowUse }, null, 2));
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  console.error(USAGE);
  process.exit(2);
}
