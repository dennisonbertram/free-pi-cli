// Replaces pi's built-in startup header (hidden via quietStartup, see
// pi-launch.ts) with a one-line free-pi header. The command list lives behind
// /help (registered here). A plain object component (render/invalidate),
// no @earendil-works/pi-tui dependency — same structural-typing approach as
// packages/pi-ads/src/style.ts.
import { THINKING_LABEL } from "./thinking-fold";
import { isByoModel } from "@freepi/pi-ads";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Text, visibleWidth } from "@earendil-works/pi-tui";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve, sep } from "node:path";
import { registerToolView } from "./tool-view";
import { CLI_VERSION } from "./version";

/** Structural subset of pi's `Theme` class actually used for styling. */
export interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

// Command list shown by /help, in order, with descriptions.
const ALL_COMMANDS: ReadonlyArray<{ name: string; description: string }> = [
  { name: "/login", description: "sign in on freepi.ai for a free daily allowance" },
  { name: "/usage", description: "credits left today and refill time" },
  { name: "/dashboard", description: "open your dashboard in the browser" },
  { name: "/import", description: "continue a Claude Code or Codex session" },
  { name: "/hive", description: "share this session with friends" },
  { name: "/tos", description: "terms of service" },
  { name: "/privacy-policy", description: "privacy policy" },
  { name: "/buy-credits", description: "get more usage" },
  { name: "/close-other-session", description: "free a stuck session on another machine" },
  { name: "/invite", description: "invite a friend, you both get +5k credits/day" },
  { name: "/referrals", description: "your referral status" },
  { name: "/redeem", description: "redeem a credit code" },
  { name: "/update", description: "get the latest free-pi" },
  { name: "/tools", description: "tool calls: compact (default), full, or hidden" },
];

// Hive mode is hidden unless FREEPI_HIVE=1 (dev escape hatch); read at call time so tests can toggle it.
const commands = () => ALL_COMMANDS.filter((c) => c.name !== "/hive" || process.env.FREEPI_HIVE === "1");

const NAME_COLUMN = 22; // longest name (20) + 2 spaces gap

/** The server puts this label on the free models' picker names (only while it serves them); the active model's label decides the header line. */
export const FREE_LABEL = "Free Unlimited: limited time";

export const STARTUP_NOTES_WIDGET = "freepi-startup-notes";

export const COMPACTION_NOTE =
  "◇ Long conversation: earlier steps were summarized to keep replies fast. Some models summarize sooner than others.";

/** Text for /help: every command, since the startup screen no longer lists them. */
// pi built-ins users rely on (pi has no way to list them for an extension).
const PI_BUILTINS: ReadonlyArray<{ name: string; description: string }> = [
  { name: "/new", description: "start a new session" },
  { name: "/resume", description: "resume a different session" },
  { name: "/compact", description: "summarize the conversation to free up room" },
  { name: "/logout", description: "sign out" },
  { name: "/quit", description: "quit free-pi" },
  { name: "!<command>", description: "run a shell command in this folder and share its output with the model" },
  { name: "!!<command>", description: "run a shell command without sending its output to the model" },
];

/** `registered`: every command pi reports as registered, so a new command shows up here without editing this file. */
export function helpLines(registered: ReadonlyArray<{ name: string; description?: string }> = []): string[] {
  const rows: Array<{ name: string; description: string }> = [
    { name: "/model", description: "switch models (\ud83d\udd25 = free, no credits)" },
    // Bring your own key is hidden unless FREEPI_BYO=1 (read at call time, like /hive).
    ...(process.env.FREEPI_BYO === "1" ? [{ name: "/connect", description: "use your own API key (no ads)" }] : []),
    ...commands(),
    ...PI_BUILTINS,
    { name: "/help", description: "show this list" },
  ];
  const seen = new Set(rows.map((r) => r.name));
  for (const c of registered) {
    const name = c.name.startsWith("/") ? c.name : `/${c.name}`;
    if (name === "/hive" && process.env.FREEPI_HIVE !== "1") continue;
    if (!seen.has(name)) {
      seen.add(name);
      rows.push({ name, description: c.description ?? "" });
    }
  }
  return rows.map(({ name, description }) => (name.length >= NAME_COLUMN ? `${name} ` : name.padEnd(NAME_COLUMN, " ")) + description);
}

/** "Particle · 🔥 Free Unlimited: limited time" -> "Particle"; undefined for a model that is not free. */
export function freeModelBase(pickerName: string | undefined): string | undefined {
  if (!pickerName?.includes(FREE_LABEL)) return undefined;
  return pickerName.split(" · ")[0]!.trim() || undefined;
}

/**
 * The update notice, in the same boxed shape pi uses for its own "Update
 * Available" banner — but for free-pi-cli's version, pointing at /update.
 * pi's own banner is suppressed (PI_SKIP_VERSION_CHECK, see pi-launch.ts)
 * because it names `pi update`, a command our users don't have.
 */
const UPDATE_BORDER_CHAR = "─";
const UPDATE_MAX_WIDTH = 100;

export function updateBannerLines(theme: ThemeLike, latest: string, width: number): string[] {
  const headline = "Update Available";
  const detail = `New version ${latest} is available. Run /update`;
  // One column is reserved for the left margin the caller adds.
  const inner = Math.max(0, Math.min(width - 1, UPDATE_MAX_WIDTH));
  if (inner <= 0) return [];
  const border = theme.fg("warning", UPDATE_BORDER_CHAR.repeat(inner));
  return [
    "",
    border,
    theme.bold(theme.fg("warning", truncate(headline, inner))),
    theme.fg("dim", truncate(detail, inner)),
    border,
  ];
}

function truncate(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return "";
  if (text.length <= maxWidth) return text;
  if (maxWidth <= 1) return text.slice(0, maxWidth);
  return `${text.slice(0, maxWidth - 1)}…`;
}

/**
 * One-line header: `›π free-pi v0.6.15 · 🔥 Particle · Free Unlimited: limited time`, or
 * `›π free-pi v0.6.15 · Claude Haiku 5.5` for a model that is not free. `width` is applied
 * to the plain text before styling; a line that does not fit is shown dim and truncated.
 */
export function headerLines(
  theme: ThemeLike,
  modelName: string,
  width: number = Number.POSITIVE_INFINITY,
  version: string = CLI_VERSION,
  /** Newer free-pi-cli version, when the server reported one. Renders the update banner. */
  updateLatest?: string,
  /** The folder and git branch ("~/proj (main)"), shown dim under the title. */
  place?: string,
): string[] {
  const inner = width - 1; // one column is reserved for the left margin added below
  const free = freeModelBase(modelName);
  const mark = "›π";
  const head = `${mark} free-pi v${version} · `;
  const plain = free ? `${head}🔥 ${free} · ${FREE_LABEL}` : `${head}${modelName}`;
  const line =
    plain.length > inner
      ? theme.fg("dim", truncate(plain, inner))
      : `${theme.fg("accent", mark)}${plain.slice(mark.length)}`.replace(
          FREE_LABEL,
          free ? theme.fg("warning", FREE_LABEL) : FREE_LABEL,
        );
  const lines = [line];
  // A long folder keeps its end (the project and branch), not its start.
  if (place && inner > 0) lines.push(theme.fg("dim", fitTail(place, inner)));
  if (updateLatest) lines.push(...updateBannerLines(theme, updateLatest, width));
  // pi indents its own header and widget lines by one column; match it.
  return lines.map((l) => (l === "" ? l : ` ${l}`));
}

const graphemes = new Intl.Segmenter(undefined, { granularity: "grapheme" });

/** `text` cut to `cols` terminal columns from the left ("…/app (main)"), by whole characters; control characters become "?". */
export function fitTail(text: string, cols: number): string {
  const clean = text.replace(/[\x00-\x1f\x7f-\x9f]/g, "?");
  if (visibleWidth(clean) <= cols) return clean;
  const parts = [...graphemes.segment(clean)].map((g) => g.segment);
  let out = "";
  let w = 1; // the ellipsis
  for (let i = parts.length - 1; i >= 0; i--) {
    const pw = visibleWidth(parts[i]!);
    if (w + pw > cols) break;
    out = parts[i]! + out;
    w += pw;
  }
  return cols >= 1 ? `…${out}` : "";
}

/** The checked-out branch for `cwd`, read from .git/HEAD (no git process); undefined outside a repo or on a detached HEAD. */
// ponytail: a bare repository nested inside a checkout is not detected (the walk looks for .git only); it shows the outer branch.
export function gitBranch(cwd: string): string | undefined {
  try {
    for (let dir = resolve(cwd); ; dir = dirname(dir)) {
      const dotGit = join(dir, ".git");
      let st: ReturnType<typeof statSync> | undefined;
      try {
        st = statSync(dotGit);
      } catch {
        st = undefined;
      }
      if (st) {
        // A linked worktree or submodule has a .git file pointing at the real git dir. Read regular files only (a FIFO would block).
        const pointer = st.isFile() ? /^gitdir: (.+)$/m.exec(readFileSync(dotGit, "utf8"))?.[1]?.trim() : undefined;
        const gitDir = st.isDirectory() ? dotGit : pointer ? resolve(dir, pointer) : undefined;
        if (!gitDir || !statSync(join(gitDir, "HEAD")).isFile()) return undefined;
        const branch = /^ref: refs\/heads\/(.+)$/m.exec(readFileSync(join(gitDir, "HEAD"), "utf8"))?.[1]?.trim();
        // Reftable repositories keep a placeholder HEAD; the real branch is elsewhere.
        return branch === ".invalid" ? undefined : branch;
      }
      if (dirname(dir) === dir) return undefined;
    }
  } catch {
    return undefined;
  }
}

/** "~/develop/app (main)": the folder, home shortened to ~, then the branch when there is one. */
export function placeLine(cwd: string, branch: string | undefined, home: string = homedir()): string {
  const folder = cwd === home ? "~" : cwd.startsWith(home + sep) ? `~${cwd.slice(home.length)}` : cwd;
  return branch ? `${folder} (${branch})` : folder;
}

export interface CreateHeaderExtensionOptions {
  modelName: string;
  /** Newer free-pi-cli version reported by /client-version, when one exists. */
  updateLatest?: string;
  /** Where /tools remembers its choice. Absent: tool rendering is left to pi. */
  toolModePath?: string;
  /** Startup results shown once, as one info notification, on the first session start. */
  startupNotes?: string[];
  /** Picker names by model id, so the title follows the session's active model (a resumed session may not be on the first listed one). */
  modelNameFor?: (id: string, provider?: string) => string | undefined;
}

/** Registers the `free-pi-header` inline extension: the header, /help, and the compaction note. */
export function createHeaderExtension(opts: CreateHeaderExtensionOptions): InlineExtension {
  return {
    name: "free-pi-header",
    factory(pi: ExtensionAPI) {
      if (opts.toolModePath) registerToolView(pi, opts.toolModePath);
      pi.registerCommand("help", {
        description: "List every free-pi command.",
        handler: async (_args, ctx) =>
          ctx.ui.notify(helpLines(pi.getCommands().filter((c) => c.source === "extension")).join("\n"), "info"),
      });
      // Auto-compaction only; a manual /compact was the user's own request.
      let noteTimer: ReturnType<typeof setTimeout> | undefined;
      pi.on("session_compact", (event, ctx) => {
        // pi rebuilds the chat when compaction ends, which would erase a note printed now; print just after.
        if (event.reason === "manual") return;
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => ctx.ui.notify(COMPACTION_NOTE, "info"), 250);
      });
      pi.on("session_shutdown", () => clearTimeout(noteTimer));
      pi.on("agent_start", (_e, ctx) => ctx.ui.setWidget(STARTUP_NOTES_WIDGET, undefined));
      let notes = opts.startupNotes;
      pi.on("session_start", (_event, ctx) => {
        clearTimeout(noteTimer);
        if (notes?.length) {
          const text = notes.map((n) => n.replace(/^\n+|\n+$/g, "")).join("\n");
          notes = undefined;
          // A widget, not a notification: the next notify (/help, a model switch) would replace a notification.
          // It stays above the ad until the first prompt.
          ctx.ui.setWidget(STARTUP_NOTES_WIDGET, (_tui: unknown, theme: ThemeLike) => new Text(theme.fg("dim", text), 1, 0));
        }
        // pi resets this label whenever it resets extension UI, so set it each session.
        ctx.ui.setHiddenThinkingLabel(THINKING_LABEL);
        // Read once per session: a branch switched mid-session shows on the next start.
        const place = typeof ctx.cwd === "string" ? placeLine(ctx.cwd, gitBranch(ctx.cwd)) : undefined;
        ctx.ui.setHeader((_tui: unknown, theme: ThemeLike) => ({
          render(width: number): string[] {
            // The ACTIVE model decides: a resumed session on another model must not say it is free.
            const active = ctx.model?.id;
            // A model on the user's own key has its own title; it must not fall back to the startup (free) model's name.
            const titled = active ? opts.modelNameFor?.(active, ctx.model?.provider) : undefined;
            const name = titled || (isByoModel(ctx.model) ? active! : opts.modelName);
            return headerLines(theme, name, width, CLI_VERSION, opts.updateLatest, place);
          },
          invalidate(): void {},
        }));
      });
    },
  };
}
