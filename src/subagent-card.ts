// Typo-inspired inline launch header and 4-sided rounded card for Freepi CLI subagents.
// Keeps parallel subagents visually clean (single-line launch headers + self-contained rounded
// summary/progress cards) without ever interleaving broken box borders.
import { truncateToWidth, visibleWidth, type Component } from "@earendil-works/pi-tui";

export interface SubagentCardTheme {
  fg(color: string, text: string): string;
  bold?(text: string): string;
}

export type SubagentRunStatus = "running" | "completed" | "failed";

export interface SubagentRunEntry {
  name: string;
  agent: string;
  modelId?: string;
  status: SubagentRunStatus;
  elapsedMs?: number;
  task?: string;
  lastActivity?: string;
  preview?: string;
  error?: string;
}

export interface SubagentToolDetails {
  kind: "freepi_subagent";
  mode: "single" | "parallel" | "chain" | "workflow";
  goal?: string;
  elapsedMs?: number;
  runs: SubagentRunEntry[];
}

export function isSubagentToolDetails(v: unknown): v is SubagentToolDetails {
  return (
    typeof v === "object" &&
    v !== null &&
    (v as Record<string, unknown>).kind === "freepi_subagent" &&
    Array.isArray((v as Record<string, unknown>).runs)
  );
}

function cleanLine(s: string | undefined): string {
  return (s ?? "").replace(/\x1b\[[0-9;]*[a-zA-Z]/g, "").replace(/\s+/g, " ").trim();
}

function formatDuration(ms: number | undefined): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const s = ms / 1000;
  return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m ${Math.round(s % 60)}s`;
}

function padTo(text: string, width: number): string {
  const truncated = truncateToWidth(text, width);
  const w = visibleWidth(truncated);
  return w < width ? truncated + " ".repeat(width - w) : truncated;
}

/**
 * Self-contained single-line launch header for a `subagent` tool call,
 * modeled after Typo's `render_subagent_launch`.
 */
export function renderSubagentLaunch(
  args: Record<string, unknown>,
  theme: SubagentCardTheme,
  width: number,
): string {
  const maxW = Math.max(36, width - 1);
  let prefix: string;
  let detail = "";

  if (Array.isArray(args.tasks) && args.tasks.length > 0) {
    const agents = args.tasks
      .map((t) => (typeof t === "object" && t && typeof (t as { agent?: unknown }).agent === "string" ? (t as { agent: string }).agent : "worker"))
      .slice(0, 4)
      .join(", ");
    prefix = `● Subagents · ${args.tasks.length} parallel [${agents}${args.tasks.length > 4 ? ", …" : ""}]`;
  } else if (Array.isArray(args.chain) && args.chain.length > 0) {
    const agents = args.chain
      .map((t) => (typeof t === "object" && t && typeof (t as { agent?: unknown }).agent === "string" ? (t as { agent: string }).agent : "worker"))
      .join(" → ");
    prefix = `● Subagent chain · ${args.chain.length} steps [${agents}]`;
  } else if (typeof args.workflow === "object" && args.workflow !== null) {
    prefix = "● Subagent workflow";
    detail = cleanLine(String((args.workflow as { goal?: unknown }).goal ?? ""));
  } else {
    const agent = cleanLine(typeof args.agent === "string" ? args.agent : "subagent") || "subagent";
    prefix = `● Subagent · ${agent}`;
    detail = cleanLine(typeof args.task === "string" ? args.task : "");
  }

  const styledPrefix = theme.fg("accent", prefix);
  if (!detail) return truncateToWidth(styledPrefix, maxW);
  const prefixW = visibleWidth(prefix);
  const budget = maxW - prefixW - 2;
  if (budget < 12) return truncateToWidth(styledPrefix, maxW);
  return `${styledPrefix}  ${theme.fg("dim", truncateToWidth(detail, budget))}`;
}

/**
 * Complete, self-contained 4-sided rounded card for Freepi CLI subagents
 * (both live progress updates and completed/expanded results).
 */
export function renderSubagentCardLines(
  details: SubagentToolDetails,
  options: { expanded?: boolean; isPartial?: boolean },
  theme: SubagentCardTheme,
  width: number,
): string[] {
  const boxW = Math.min(Math.max(width - 2, 36), 108);
  const innerW = boxW - 2;
  const runs = details.runs;
  const runningCount = runs.filter((r) => r.status === "running").length;
  const failedCount = runs.filter((r) => r.status === "failed").length;
  const completedCount = runs.filter((r) => r.status === "completed").length;

  const isRunning = options.isPartial || runningCount > 0;
  const badgePlain = isRunning ? "▶" : failedCount > 0 && completedCount === 0 ? "✗" : failedCount > 0 ? "⚠" : "✓";
  const badgeColor = isRunning ? "accent" : failedCount > 0 && completedCount === 0 ? "error" : failedCount > 0 ? "warning" : "success";
  const badgeStyled = theme.fg(badgeColor, badgePlain);

  const countLabel =
    runs.length === 1
      ? `${runs[0]!.name}`
      : isRunning
        ? `${runningCount}/${runs.length} running`
        : `${completedCount}/${runs.length} done${failedCount > 0 ? `, ${failedCount} failed` : ""}`;
  const dur = formatDuration(details.elapsedMs);
  const titleText = ` ${badgePlain} Freepi Subagent${runs.length === 1 ? "" : "s"} · ${countLabel}${dur ? ` · ${dur}` : ""} `;
  const titleStyled = ` ${badgeStyled} ${theme.fg("accent", `Freepi Subagent${runs.length === 1 ? "" : "s"}`)} ${theme.fg("dim", `· ${countLabel}${dur ? ` · ${dur}` : ""}`)} `;

  const border = (s: string) => theme.fg("dim", s);
  const topDashes = Math.max(1, innerW - visibleWidth(titleText) - 1);
  const lines: string[] = [];
  lines.push(`${border("╭─")}${titleStyled}${border("─".repeat(topDashes) + "╮")}`);

  const row = (content: string) => `${border("│")} ${padTo(content, innerW - 2)} ${border("│")}`;

  if (details.goal) {
    lines.push(row(theme.fg("dim", `Goal: ${cleanLine(details.goal)}`)));
  }

  for (const r of runs) {
    const icon =
      r.status === "running"
        ? theme.fg("accent", "▶")
        : r.status === "failed"
          ? theme.fg("error", "✗")
          : theme.fg("success", "✓");
    const rDur = formatDuration(r.elapsedMs);
    const modelTag = r.modelId ? theme.fg("dim", ` [${r.modelId}]`) : "";
    const meta = rDur ? theme.fg("dim", ` · ${rDur}`) : "";

    if (r.status === "running") {
      const activity = cleanLine(r.lastActivity) || "working…";
      lines.push(row(`${icon} ${r.name}${modelTag}  ${theme.fg("dim", activity)}`));
    } else if (r.status === "failed") {
      const err = cleanLine(r.error) || "failed";
      lines.push(row(`${icon} ${r.name}${modelTag}${meta}  ${theme.fg("error", err)}`));
    } else {
      const firstLine = r.preview?.split("\n").find((l) => l.trim().length > 0);
      const summary = cleanLine(firstLine) || "completed";
      lines.push(row(`${icon} ${r.name}${modelTag}${meta}  ${theme.fg("toolOutput", summary)}`));
      if (options.expanded && r.preview && r.preview.includes("\n")) {
        const extraLines = r.preview.split("\n").slice(1, 12);
        for (const l of extraLines) {
          lines.push(row(`   ${theme.fg("toolOutput", cleanLine(l))}`));
        }
      }
    }
  }

  if (!isRunning && !options.expanded) {
    const footerHint = " ctrl+o expand ";
    const botDashes = Math.max(1, innerW - visibleWidth(footerHint) - 1);
    lines.push(`${border("╰" + "─".repeat(botDashes))}${theme.fg("dim", footerHint)}${border("─╯")}`);
  } else {
    lines.push(border(`╰${"─".repeat(innerW)}╯`));
  }

  return lines;
}

export function createSubagentLaunchComponent(
  args: Record<string, unknown>,
  theme: SubagentCardTheme,
): Component {
  return {
    render(width: number): string[] {
      return [renderSubagentLaunch(args, theme, width)];
    },
    invalidate() {},
  };
}

export function createSubagentCardComponent(
  details: SubagentToolDetails,
  options: { expanded?: boolean; isPartial?: boolean },
  theme: SubagentCardTheme,
): Component & { card: Component } {
  const comp: Component = {
    render(width: number): string[] {
      return renderSubagentCardLines(details, options, theme, width);
    },
    invalidate() {},
  };
  return Object.assign(comp, { card: comp });
}
