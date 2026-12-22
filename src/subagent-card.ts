// Typo-inspired inline launch header and rounded card for Freepi CLI subagents.
// One row per agent, in launch order, from queued to finished: a row never disappears while the swarm runs.
import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";

export interface SubagentCardTheme {
  fg(color: string, text: string): string;
  bold?(text: string): string;
}

export type SubagentRunStatus = "queued" | "running" | "completed" | "failed" | "aborted";

export interface SubagentToolCall {
  name: string;
  summary: string;
  status: "running" | "ok" | "error";
}

export interface SubagentRunEntry {
  name: string;
  agent: string;
  modelId?: string;
  status: SubagentRunStatus;
  elapsedMs?: number;
  /** A few words for the row; without one the task text itself is shown. */
  title?: string;
  task?: string;
  lastActivity?: string;
  preview?: string;
  error?: string;
  /** Uncached input plus output tokens so far. */
  tokens?: number;
  /** The agent's own checklist, and how many of its steps it has finished. */
  steps?: string[];
  stepsDone?: number;
  /** Every tool call made; `tools` keeps only the latest few. */
  toolCount?: number;
  tools?: SubagentToolCall[];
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

/** One printable line: agent and tool text is untrusted, so escape sequences and control characters are dropped. */
export function cleanLine(s: string | undefined): string {
  return (s ?? "")
    .replace(/\x1b\][\s\S]*?(?:\x07|\x1b\\)|\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\s+/g, " ")
    .replace(/[\x00-\x1f\x7f-\x9f]/g, "")
    .trim();
}

export function formatDuration(ms: number | undefined, live = false): string {
  if (ms === undefined || !Number.isFinite(ms) || ms < 0) return "";
  const s = ms / 1000;
  if (s < 60) return live ? `${Math.floor(s)}s` : `${s.toFixed(1)}s`;
  const whole = Math.floor(s);
  return `${Math.floor(whole / 60)}m ${whole % 60}s`;
}

export function formatTokens(n: number | undefined): string {
  if (!n) return "";
  return n < 1000 ? `${n} tok` : n < 1_000_000 ? `${(n / 1000).toFixed(n < 10_000 ? 1 : 0)}k tok` : `${(n / 1_000_000).toFixed(1)}M tok`;
}

/** The sentence that says what an agent did: replies open with a "## Completed" style heading, which says nothing. */
export function headline(text = ""): string {
  // A reply that skips the opening sentence and starts with a heading usually has a Summary further down.
  const summary = /^\s*#/.test(text) ? text.search(/^#{1,6}\s*Summary\b/im) : -1;
  for (const raw of text.slice(Math.max(0, summary)).split("\n")) {
    const line = cleanLine(raw);
    if (!line || /^(#{1,6}\s|```|[-=*_]{3,}$)/.test(line)) continue;
    const plain = line.replace(/^([-*+]|\d+[.)])\s+/, "").replace(/\*\*|`/g, "").trim();
    if (plain) return plain;
  }
  return "";
}

const SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

export function statusGlyph(status: SubagentRunStatus): { glyph: string; color: string } {
  switch (status) {
    case "queued":
      return { glyph: "○", color: "dim" };
    case "running":
      return { glyph: SPINNER[Math.floor(Date.now() / 100) % SPINNER.length]!, color: "accent" };
    case "completed":
      return { glyph: "✓", color: "success" };
    case "failed":
      return { glyph: "✗", color: "error" };
    case "aborted":
      return { glyph: "⊘", color: "warning" };
  }
}

/** "2 running · 3 done · 1 queued": only the states present, so the numbers always add up to the swarm. */
export function statusCounts(runs: readonly { status: SubagentRunStatus }[]): string {
  const n = (s: SubagentRunStatus) => runs.filter((r) => r.status === s).length;
  return ([["running", "running"], ["completed", "done"], ["failed", "failed"], ["aborted", "cancelled"], ["queued", "queued"]] as const)
    .filter(([s]) => n(s) > 0)
    .map(([s, label]) => `${n(s)} ${label}`)
    .join(" · ");
}

/** One segment per agent: finished first (red when failed), then running, then queued. Counts agents, never guesses a percentage. */
export function progressBar(runs: readonly { status: SubagentRunStatus }[], theme: SubagentCardTheme): string {
  const order: SubagentRunStatus[] = ["completed", "failed", "aborted", "running", "queued"];
  const finished = runs.filter((r) => r.status !== "running" && r.status !== "queued").length;
  const cells = order.map((s) => {
    const n = runs.filter((r) => r.status === s).length;
    return n ? theme.fg(statusGlyph(s).color, (s === "running" || s === "queued" ? "▱" : "▰").repeat(n)) : "";
  });
  return `${cells.join("")} ${finished}/${runs.length}`;
}

/** "▰▰▱▱ 2/4" from the agent's checklist; empty until it has one. */
export function stepBar(r: SubagentRunEntry): string {
  const total = r.steps?.length ?? 0;
  const done = Math.min(r.stepsDone ?? 0, total);
  return total ? `${"▰".repeat(done)}${"▱".repeat(total - done)} ${done}/${total}` : "";
}

export function padTo(text: string, width: number): string {
  const cut = truncateToWidth(text, Math.max(0, width), "…");
  return cut + " ".repeat(Math.max(0, width - visibleWidth(cut)));
}

/** Self-contained single-line launch header for a `subagent` tool call, modeled after Typo's `render_subagent_launch`. */
export function renderSubagentLaunch(args: Record<string, unknown>, theme: SubagentCardTheme, width: number): string {
  const maxW = Math.max(1, width - 1);
  const agentOf = (t: unknown) => cleanLine(typeof (t as { agent?: unknown } | null)?.agent === "string" ? (t as { agent: string }).agent : "worker");
  let prefix: string;
  let detail = "";

  if (Array.isArray(args.tasks) && args.tasks.length > 0) {
    const counts = new Map<string, number>();
    for (const t of args.tasks) counts.set(agentOf(t), (counts.get(agentOf(t)) ?? 0) + 1);
    prefix = `● Subagents · ${args.tasks.length} parallel [${[...counts].map(([a, n]) => (n > 1 ? `${n} ${a}s` : a)).join(", ")}]`;
  } else if (Array.isArray(args.chain) && args.chain.length > 0) {
    prefix = `● Subagent chain · ${args.chain.length} steps [${args.chain.map(agentOf).join(" → ")}]`;
  } else if (typeof args.workflow === "object" && args.workflow !== null) {
    prefix = "● Subagent workflow";
    detail = cleanLine(String((args.workflow as { goal?: unknown }).goal ?? ""));
  } else {
    prefix = `● Subagent · ${cleanLine(typeof args.agent === "string" ? args.agent : "") || "subagent"}`;
    detail = cleanLine(typeof args.task === "string" ? args.task : "");
  }

  const styledPrefix = theme.fg("accent", prefix);
  const budget = maxW - visibleWidth(prefix) - 2;
  if (!detail || budget < 12) return truncateToWidth(styledPrefix, maxW, "…");
  return `${styledPrefix}  ${theme.fg("dim", truncateToWidth(detail, budget, "…"))}`;
}

export interface SubagentCardOptions {
  expanded?: boolean;
  isPartial?: boolean;
  /** Most agent rows drawn while live. A card taller than the screen makes the terminal redraw everything on each tick. */
  maxRows?: number;
}

const EXPANDED_BODY_LINES = 40;

/** Which rows fit: running agents first, then failures, the latest finished, and queued ones last. Launch order is kept. */
function pickRows(runs: SubagentRunEntry[], max: number): SubagentRunEntry[] {
  if (runs.length <= max) return runs;
  const rank: Record<SubagentRunStatus, number> = { running: 0, failed: 1, completed: 2, aborted: 3, queued: 4 };
  const keep = new Set([...runs.keys()].sort((a, b) => rank[runs[a]!.status] - rank[runs[b]!.status] || (runs[a]!.status === "completed" ? b - a : a - b)).slice(0, max));
  return runs.filter((_, i) => keep.has(i));
}

/** Rounded card for live progress and for finished or expanded results. Never wider than `width`. */
export function renderSubagentCardLines(details: SubagentToolDetails, options: SubagentCardOptions, theme: SubagentCardTheme, width: number): string[] {
  const boxW = Math.min(width - 2, 108);
  const runs = details.runs;
  const live = Boolean(options.isPartial) || runs.some((r) => r.status === "running" || r.status === "queued");
  const counts = statusCounts(runs);
  if (boxW < 24) return [truncateToWidth(`Subagents: ${counts}`, Math.max(1, width), "…")]; // no room for a box

  const failed = runs.filter((r) => r.status === "failed").length;
  const aborted = runs.filter((r) => r.status === "aborted").length;
  const badge = live
    ? statusGlyph("running")
    : failed === runs.length
      ? statusGlyph("failed")
      : failed > 0
        ? { glyph: "⚠", color: "warning" }
        : statusGlyph(aborted > 0 ? "aborted" : "completed");

  // One model for the whole swarm is said once, in the title.
  const models = new Set(runs.map((r) => r.modelId).filter(Boolean));
  const sharedModel = models.size === 1 ? [...models][0]! : "";
  const border = (s: string) => theme.fg("dim", s);
  const name = runs.length === 1 ? "Freepi Subagent" : "Freepi Subagents";
  const meta = [runs.length === 1 ? runs[0]!.name : counts, formatDuration(details.elapsedMs, live), sharedModel].filter(Boolean).join(" · ");
  const bar = live && runs.length > 1 && boxW >= 70 ? `${progressBar(runs, theme)} ` : "";
  const title = truncateToWidth(`${theme.fg(badge.color, badge.glyph)} ${theme.fg("accent", name)} ${bar}${theme.fg("dim", `· ${cleanLine(meta)}`)}`, boxW - 6, "…");
  const lines = [`${border("╭─")} ${title} ${border(`${"─".repeat(Math.max(0, boxW - visibleWidth(title) - 5))}╮`)}`];

  const cw = boxW - 4;
  const row = (content: string) => lines.push(`${border("│")} ${padTo(content, cw)} ${border("│")}`);

  if (details.goal) row(theme.fg("dim", `Goal: ${cleanLine(details.goal)}`));

  const shown = live && !options.expanded && options.maxRows ? pickRows(runs, options.maxRows) : runs;
  const nameW = Math.min(16, Math.max(...shown.map((r) => visibleWidth(r.name)), 0));
  for (const r of shown) {
    const g = statusGlyph(r.status);
    const running = r.status === "running";
    const metaText = [
      ...(cw >= 60 && running ? [stepBar(r)] : []),
      ...(cw >= 60 && models.size > 1 && r.modelId ? [cleanLine(r.modelId)] : []),
      ...(cw >= 60 ? [formatTokens(r.tokens)] : []),
      r.status === "queued" ? "queued" : formatDuration(r.elapsedMs, running),
    ].filter(Boolean).join(" · ");
    const left = `${theme.fg(g.color, g.glyph)} ${padTo(cleanLine(r.name), nameW)}  `;
    const room = Math.max(0, cw - visibleWidth(left) - visibleWidth(metaText) - 2);
    const task = cleanLine(r.title || r.task);
    let text: string;
    if (running) {
      const activity = cleanLine(r.lastActivity) || "working…";
      const taskW = Math.min(visibleWidth(task), Math.floor(room * 0.5));
      text = task && room >= 40 ? `${truncateToWidth(task, taskW, "…")}${theme.fg("accent", ` › ${activity}`)}` : theme.fg("accent", activity);
    } else if (r.status === "queued") text = theme.fg("dim", task);
    else if (r.status === "completed") text = theme.fg("toolOutput", headline(r.preview) || "completed");
    else if (r.status === "failed") text = theme.fg(g.color, cleanLine(r.error) || "failed");
    else text = `${theme.fg(g.color, cleanLine(r.error) || "cancelled")}${task ? theme.fg("dim", ` · ${task}`) : ""}`;
    row(`${left}${padTo(text, room)}  ${theme.fg("dim", metaText)}`);

    if (!options.expanded) {
      // With few agents there is room for Typo's trail of the calls that led to the current one.
      const trail = (r.tools ?? []).filter((t) => t.status !== "running").slice(-3);
      if (running && runs.length <= 4 && cw >= 54 && trail.length > 0) {
        row(theme.fg("dim", `   ${trail.map((t) => `↳ ${t.status === "ok" ? "✓" : "✗"} ${truncateToWidth(cleanLine(`${t.name} ${t.summary}`), 26, "…")}`).join("  ")}`));
      }
      continue;
    }
    if (r.task) row(theme.fg("dim", `   Task: ${cleanLine(r.task)}`));
    const hidden = (r.toolCount ?? 0) - (r.tools?.length ?? 0);
    if (hidden > 0) row(theme.fg("dim", `   ↳ ${hidden} earlier tool call${hidden === 1 ? "" : "s"}`));
    for (const t of r.tools ?? []) row(theme.fg("dim", `   ↳ ${t.status === "ok" ? "✓" : t.status === "error" ? "✗" : "…"} ${cleanLine(`${t.name} ${t.summary}`)}`));
    if (r.status === "running" || r.status === "queued" || !r.preview?.trim()) continue;
    const body = r.preview.split("\n").flatMap((l) => wrapTextWithAnsi(cleanLine(l), cw - 3));
    for (const l of body.slice(0, EXPANDED_BODY_LINES)) row(`   ${theme.fg("toolOutput", l)}`);
    if (body.length > EXPANDED_BODY_LINES) row(theme.fg("dim", `   … ${body.length - EXPANDED_BODY_LINES} more lines · /tasks shows the full output`));
  }
  if (shown.length < runs.length) {
    row(theme.fg("dim", `  … ${runs.length - shown.length} more (${statusCounts(runs.filter((r) => !shown.includes(r)))})`));
  }

  const hint = truncateToWidth(live ? " /tasks inspect · esc cancel " : options.expanded ? " ctrl+o collapse · /tasks " : " ctrl+o expand · /tasks ", boxW - 4, "");
  lines.push(`${border(`╰${"─".repeat(boxW - visibleWidth(hint) - 3)}`)}${theme.fg("dim", hint)}${border("─╯")}`);
  return lines;
}

export function createSubagentLaunchComponent(args: Record<string, unknown>, theme: SubagentCardTheme): Component {
  return {
    render: (width) => [renderSubagentLaunch(args, theme, width)],
    invalidate() {},
  };
}

/** The one line a finished swarm leaves in the chat, and the one below the input while it runs, under `/tasks hide`. */
export function subagentsLine(runs: readonly SubagentRunEntry[], theme: SubagentCardTheme, width: number, elapsedMs?: number): string {
  const has = (s: SubagentRunStatus) => runs.some((r) => r.status === s);
  const live = has("running") || has("queued");
  const g = statusGlyph(live ? "running" : has("failed") ? "failed" : has("aborted") ? "aborted" : "completed");
  const meta = [statusCounts(runs), formatDuration(elapsedMs, live), live ? "/tasks" : "ctrl+o expand"].filter(Boolean).join(" · ");
  return truncateToWidth(` ${theme.fg(g.color, g.glyph)} ${runs.length} subagent${runs.length === 1 ? "" : "s"}${live && runs.length > 1 && width >= 70 ? ` ${progressBar(runs, theme)}` : ""}${theme.fg("dim", ` · ${meta}`)}`, Math.max(1, width), "…");
}

// Read on every draw, so /tasks hide and show also change the cards already on screen.
let cardsHidden = false;
export const subagentCardsHidden = (): boolean => cardsHidden;
export function setSubagentCardsHidden(hidden: boolean): void {
  cardsHidden = hidden;
}

export function createSubagentCardComponent(details: SubagentToolDetails, options: SubagentCardOptions, theme: SubagentCardTheme): Component & { card: Component } {
  const comp: Component = {
    render(width) {
      if (cardsHidden && !options.expanded) return options.isPartial ? [] : [subagentsLine(details.runs, theme, width, details.elapsedMs)];
      // The editor, footer, ad and notes take about 16 rows under the card.
      const maxRows = options.maxRows ?? Math.max(4, (process.stdout.rows || 40) - 16);
      return renderSubagentCardLines(details, { ...options, maxRows }, theme, width);
    },
    invalidate() {},
  };
  return Object.assign(comp, { card: comp });
}
