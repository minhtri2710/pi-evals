import type { DatabaseSync } from "node:sqlite";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key, matchesKey, replaceControlCharacters, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { paneFrame } from "@minhtri2710/pi-durable-shared/pane-frame";
import { compact, money, ms, rate, skillStats, summary, toolReports, type Group, type Filter, type UsageRow } from "./analytics.ts";

type Row = { label: string; value: number; detail: string };
type Page = { title: string; unit: string; rows: Row[] };
const usage = (r: UsageRow): Row => ({
  label: r.name, value: r.input + r.output + r.cacheRead + r.cacheWrite,
  detail: `${money(r.cost)} estimated · ${compact(r.input)} in / ${compact(r.output)} out · cache ${compact(r.cacheRead)} read / ${compact(r.cacheWrite)} written`,
});

export function snapshot(db: DatabaseSync, filter: Filter) {
  const s = summary(db, filter);
  const pages: Page[] = [
    { title: "Models", unit: "tokens", rows: s.byModel.map(usage) },
    { title: "Sources", unit: "tokens", rows: s.bySource.map(usage) },
  ];
  const groups: Group[] = ["tool", "model", "extension", "worker"];
  for (const [i, report] of toolReports(db, filter, groups).entries()) {
    const group = groups[i];
    const rows = report.map(r => ({
      label: [r.layer, r.tool, r.group].filter(Boolean).join(" · "), value: r.calls,
      detail: `${r.ok} ok · ${r.errors} error (${rate(r)}) · ${r.nonzero} nonzero · ${r.cancelled} cancelled · ${r.missing} missing · ${r.unknown} unknown · p50/p95 ${ms(r.p50)}/${ms(r.p95)} ms (${r.timed} timed)`,
    }));
    pages.push({ title: group === "tool" ? "Tools" : "By " + group, unit: "calls", rows });
  }
  pages.push({ title: "Skills", unit: "receipts", rows: skillStats(db, filter).map(r => ({
    label: [r.skill, r.reference].filter(Boolean).join(" / "), value: r.count, detail: r.source + " · " + r.worker + " · pages included, not proof of use",
  })) });
  return { pages, headline: `${s.sessions} sessions · ${money(s.totals.cost)} est. · direct ${s.tools.errors}/${s.tools.calls} errors · nested ${s.nested.errors}/${s.nested.calls} errors` };
}

export async function dashboard(ctx: ExtensionContext, { pages, headline }: ReturnType<typeof snapshot>, scope: string) {
  await ctx.ui.custom<void>((tui, theme, keys, done) => {
    let tab = 0, index = 0;
    const height = () => Math.max(1, Math.min(16, tui.terminal.rows - 11));
    const peaks = pages.map(page => page.rows.reduce((max, r) => Math.max(max, r.value), 1));
    const GAP = "  ", MORE = "… ";
    // Every tab title, the active one accented; tabs before it drop off (marked "…") until it fits, the row cuts the rest.
    const tabBar = (room: number) => {
      const span = (from: number) => (from ? visibleWidth(MORE) : 0) + pages.slice(from, tab + 1).reduce((sum, page) => sum + visibleWidth(page.title) + GAP.length, -GAP.length);
      let first = 0;
      while (first < tab && span(first) > room) first++;
      const titles = pages.slice(first).map((page, i) => i + first === tab ? theme.bold(theme.fg("accent", page.title)) : theme.fg("dim", page.title));
      return (first ? theme.fg("dim", MORE) : "") + titles.join(GAP);
    };
    return {
      capturesViewportInput: true,
      invalidate() {},
      handleInput(data) {
        if (keys.matches(data, "tui.select.cancel") || matchesKey(data, "q")) return done();
        if (matchesKey(data, Key.tab) || matchesKey(data, Key.right) || matchesKey(data, Key.left)) {
          tab = (tab + (matchesKey(data, Key.left) ? -1 : 1) + pages.length) % pages.length;
          index = 0;
        } else {
          const delta = keys.matches(data, "tui.select.up") ? -1 : keys.matches(data, "tui.select.down") ? 1
            : matchesKey(data, Key.pageUp) ? -height() : matchesKey(data, Key.pageDown) ? height() : 0;
          if (!delta) return;
          index = Math.max(0, Math.min(index + delta, pages[tab].rows.length - 1));
        }
        tui.requestRender();
      },
      render(width) {
        if (width < 1) return [];
        const { unit, rows } = pages[tab], selected = rows[index];
        const frame = paneFrame(width, theme), { inner } = frame;
        const lines = [frame.top("Pi evals · " + replaceControlCharacters(scope)), frame.row(headline), frame.row(tabBar(inner)),
          frame.rule(`${unit} · ${selected ? index + 1 : 0}/${rows.length}`)];
        const start = Math.floor(index / height()) * height(), size = Math.min(18, Math.floor(inner / 5));
        for (const [i, row] of rows.slice(start, start + height()).entries()) {
          const bar = "▇".repeat(row.value ? Math.max(1, Math.round(size * row.value / peaks[tab])) : 0).padEnd(size);
          const current = i + start === index;
          const line = (current ? "› " : "  ") + compact(row.value).padStart(6) + " " + bar + "  " + replaceControlCharacters(row.label);
          lines.push(current ? frame.row(theme.fg("accent", line), { selected: true }) : frame.row(line));
        }
        lines.push(frame.rule());
        if (!selected) lines.push(frame.row("No recorded " + unit + " in this scope."));
        else lines.push(...wrapTextWithAnsi(replaceControlCharacters(selected.label + " · " + selected.detail), inner).slice(0, 4).map(line => frame.row(line)));
        lines.push(frame.row(theme.fg("dim", "←/→ Tab: view · ↑/↓: detail · PgUp/PgDn · Esc: close")), frame.bottom());
        // The frame is exactly `width` from 5 columns up; narrower, its lines are cut.
        return lines.map(line => truncateToWidth(line, width));
      },
    };
  }, { blocked: { kind: "question", message: "Review evals dashboard" } });
}
