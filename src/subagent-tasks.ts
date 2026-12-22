// The `/tasks` browser (alias /subagents), after Typo's TASK BROWSER: every subagent of this session on the left, the
// selected one's details and live output on the right. It opens while a swarm runs, so one agent can be read or
// cancelled without stopping the others.
import { decodeKittyPrintable, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component } from "@earendil-works/pi-tui";
import { cleanLine, formatDuration, formatTokens, padTo, statusCounts, statusGlyph, type SubagentCardTheme, type SubagentRunEntry } from "./subagent-card";

export interface SubagentTask extends SubagentRunEntry {
  /** Tool calls and replies so far, oldest first. */
  transcript(): string[];
  /** Stops this agent only. False when it is not running or queued. */
  cancel(): boolean;
}

const FILTERS = ["all", "running", "done"] as const;
type Filter = (typeof FILTERS)[number];
const isLive = (t: SubagentRunEntry) => t.status === "running" || t.status === "queued";

export function createTasksBrowser(
  tasks: () => SubagentTask[],
  tui: { requestRender(): void; terminal: { rows: number } },
  theme: SubagentCardTheme,
  done: (r: undefined) => void,
): Component & { handleInput(data: string): void; dispose(): void } {
  let filter: Filter = "all";
  // By name, not by index: under a filter the list shifts as agents finish.
  let selected = (tasks().find((t) => t.status === "running") ?? tasks().at(-1))?.name;
  let full = false;
  /** Lines scrolled up from the end; 0 follows live output. */
  let back = 0;
  let maxBack = 0;
  let banner = "";
  let confirm: string | undefined;

  const visible = () => tasks().filter((t) => filter === "all" || isLive(t) === (filter === "running"));
  // tasks() hands out fresh copies on every call, so agents are matched by name, never by identity.
  // The full view stays on its agent even when that agent leaves the filter by finishing.
  const current = (list = full ? tasks() : visible()) => {
    return list.find((t) => t.name === selected) ?? list[0];
  };
  const timer = setInterval(() => tasks().some(isLive) && tui.requestRender(), 250);

  const border = (s: string) => theme.fg("dim", s);
  const box = (title: string, body: string[], w: number, h: number): string[] => {
    const t = truncateToWidth(title, w - 5, "…");
    return [
      `${border("╭─")} ${theme.fg("accent", t)} ${border(`${"─".repeat(Math.max(0, w - visibleWidth(t) - 5))}╮`)}`,
      ...Array.from({ length: Math.max(0, h - 2) }, (_, i) => `${border("│")}${padTo(body[i] ?? "", w - 2)}${border("│")}`),
      border(`╰${"─".repeat(w - 2)}╯`),
    ];
  };

  const listBody = (w: number, h: number): string[] => {
    const list = visible();
    if (list.length === 0) return [theme.fg("dim", ` No ${filter} subagents (tab: change filter)`)];
    const at = list.indexOf(current(list)!);
    const start = Math.max(0, Math.min(at - Math.floor(h / 2), list.length - h));
    return list.slice(start, start + h).map((t, i) => {
      const on = start + i === at;
      const g = statusGlyph(t.status);
      const meta = t.status === "queued" ? "queued " : `${formatDuration(t.elapsedMs, isLive(t))} `;
      const name = padTo(cleanLine(t.title ? `${t.name}  ${t.title}` : t.name), Math.max(1, w - 5 - visibleWidth(meta)));
      return `${on ? theme.fg("accent", "› ") : "  "}${theme.fg(g.color, g.glyph)} ${on ? theme.fg("accent", name) : name} ${theme.fg("dim", meta)}`;
    });
  };

  const detailBody = (t: SubagentTask, w: number, h: number): string[] => {
    const status = t.status === "aborted" ? "cancelled" : t.status;
    const usage = [formatDuration(t.elapsedMs, isLive(t)), formatTokens(t.tokens), `${t.toolCount ?? 0} tool call${t.toolCount === 1 ? "" : "s"}`].filter(Boolean).join(" · ");
    const steps = t.steps ?? [];
    const at = t.stepsDone ?? 0;
    // Keep the current step and at least one line of the task inside the box.
    const room = Math.max(1, Math.min(steps.length, h - 3 - (t.status === "running" ? 1 : 0) - (t.error ? 1 : 0)));
    const from = Math.max(0, Math.min(at - Math.floor(room / 2), steps.length - room));
    return [
      ` ${theme.fg("dim", "Status")}  ${theme.fg(statusGlyph(t.status).color, status)} · ${usage}`,
      ` ${theme.fg("dim", "Agent")}   ${t.agent}${t.modelId ? theme.fg("dim", ` on ${cleanLine(t.modelId)}`) : ""}`,
      ...(t.status === "running" ? [` ${theme.fg("dim", "Now")}     ${theme.fg("accent", cleanLine(t.lastActivity) || "working…")}`] : []),
      ...(t.error ? [` ${theme.fg("dim", "Error")}   ${theme.fg("error", cleanLine(t.error))}`] : []),
      ...steps.slice(from, from + room).map((s, k) => {
        const i = from + k;
        const done = i < at;
        const now = t.status === "running" && i === at;
        const text = `${done ? "✓" : now ? "▸" : "○"} ${cleanLine(s)}`;
        return ` ${theme.fg("dim", k ? "       " : "Steps  ")} ${now ? theme.fg("accent", text) : theme.fg(done ? "success" : "dim", text)}`;
      }),
      ...wrapTextWithAnsi(cleanLine(t.task), Math.max(1, w - 10)).map((l, i) => ` ${theme.fg("dim", i ? "       " : "Task   ")} ${l}`),
    ];
  };

  const outputBody = (t: SubagentTask, w: number, h: number): string[] => {
    const lines = t.transcript().flatMap((l) => wrapTextWithAnsi(cleanLine(l), Math.max(1, w - 2)).map((x) => ` ${/^↳/.test(l) ? theme.fg("dim", x) : x}`));
    if (lines.length === 0) return [theme.fg("dim", t.status === "queued" ? " Waiting for a free slot." : " No output yet.")];
    maxBack = Math.max(0, lines.length - h);
    back = Math.min(back, maxBack);
    const end = lines.length - back;
    return lines.slice(Math.max(0, end - h), end);
  };

  const render = (width: number): string[] => {
    const w = Math.max(24, width);
    const height = Math.max(12, tui.terminal.rows);
    const bodyH = height - 2;
    const t = current();
    maxBack = 0;
    const out = [theme.fg("accent", padTo(` SUBAGENTS  ${statusCounts(tasks())}`, w))];
    const outputTitle = () => `Output${back > 0 ? ` · ${back} lines up` : ""}`;
    if (!t) out.push(...box(`Tasks [${filter}]`, listBody(w - 2, bodyH - 2), w, bodyH));
    else if (full) {
      const d = detailBody(t, w - 2, Math.floor(bodyH / 2) - 2);
      const dh = Math.min(d.length + 2, Math.floor(bodyH / 2));
      out.push(...box(cleanLine(t.name), d, w, dh));
      const o = outputBody(t, w - 2, bodyH - dh - 2);
      out.push(...box(outputTitle(), o, w, bodyH - dh));
    } else if (w >= 80) {
      const lw = Math.min(38, Math.floor(w / 3));
      const rw = w - lw;
      const most = Math.max(7, Math.floor(bodyH / 3));
      const d = detailBody(t, rw - 2, most - 2);
      const dh = Math.min(d.length + 2, most);
      const o = outputBody(t, rw - 2, bodyH - dh - 2);
      const right = [...box(cleanLine(t.name), d, rw, dh), ...box(outputTitle(), o, rw, bodyH - dh)];
      out.push(...box(`Tasks [${filter}]`, listBody(lw - 2, bodyH - 2), lw, bodyH).map((l, i) => l + (right[i] ?? "")));
    } else {
      const lh = Math.max(4, Math.min(visible().length + 2, Math.floor(bodyH / 2)));
      out.push(...box(`Tasks [${filter}]`, listBody(w - 2, lh - 2), w, lh));
      const o = outputBody(t, w - 2, bodyH - lh - 2);
      out.push(...box(`${cleanLine(t.name)} · ${outputTitle()}`, o, w, bodyH - lh));
    }
    const hint = full ? "↑↓ scroll · x cancel agent · esc back" : "↑↓ select · enter full output · tab filter · x cancel agent · esc close";
    out.push(banner ? theme.fg("warning", padTo(` ${banner}`, w)) : theme.fg("dim", padTo(` ${hint}`, w)));
    return out.slice(0, tui.terminal.rows).map((l) => truncateToWidth(l, width, ""));
  };

  return {
    render,
    invalidate() {},
    dispose: () => clearInterval(timer),
    handleInput(data) {
      const ch = (decodeKittyPrintable(data) ?? data).toLowerCase();
      const key = (...ids: Parameters<typeof matchesKey>[1][]) => ids.some((id) => matchesKey(data, id));
      const asked = confirm;
      confirm = undefined;
      banner = "";
      if (key("escape", "ctrl+c") || ch === "q") {
        if (!full) return done(undefined);
        full = false;
        back = 0;
      } else if (ch === "x") {
        const t = current();
        if (!t || !isLive(t)) banner = t ? `${t.name} is not running` : "";
        else if (asked === t.name) banner = t.cancel() ? `Cancelled ${t.name}` : `${t.name} is not running`;
        else {
          confirm = t.name;
          banner = `Press x again to cancel ${t.name}`;
        }
      } else if (key("pageUp") || (full && (key("up") || ch === "k"))) back = Math.min(maxBack, back + (key("pageUp") ? 10 : 1));
      else if (key("pageDown") || (full && (key("down") || ch === "j"))) back = Math.max(0, back - (key("pageDown") ? 10 : 1));
      else if (!full && (key("up", "down") || ch === "k" || ch === "j")) {
        const list = visible();
        const step = key("up") || ch === "k" ? -1 : 1;
        if (list.length > 0) selected = list[(list.indexOf(current(list)!) + step + list.length) % list.length]!.name;
        back = 0;
      } else if (!full && key("tab")) {
        filter = FILTERS[(FILTERS.indexOf(filter) + 1) % FILTERS.length]!;
        back = 0;
      } else if (key("enter") && current()) {
        selected = current()!.name;
        full = true;
      }
      tui.requestRender();
    },
  };
}
