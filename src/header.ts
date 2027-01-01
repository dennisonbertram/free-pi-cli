// Replaces pi's built-in startup header (hidden via quietStartup, see
// pi-launch.ts) with a one-line free-pi header. The command list lives behind
// /help (registered here). A plain object component (render/invalidate),
// no @earendil-works/pi-tui dependency — same structural-typing approach as
// packages/pi-ads/src/style.ts.
import { THINKING_LABEL } from "./thinking-fold";
import { isByoModel } from "@freepi/pi-ads";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { matchesKey, sliceByColumn, Text, visibleWidth } from "@earendil-works/pi-tui";
import { readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { registerToolView, shortPath } from "./tool-view";
import { createWhatsNewCardComponent, type WhatsNewCardSpec } from "./whats-new";
import { CLI_VERSION } from "./version";

/** Structural subset of pi's `Theme` class actually used for styling. */
export interface ThemeLike {
  fg(color: string, text: string): string;
  bold(text: string): string;
}

type CommandRow = { name: string; description: string };

const NAME_COLUMN = 22; // longest name (20) + 2 spaces gap

/** The server puts this label on the free models' picker names (only while it serves them); the active model's label decides the header line. */
export const FREE_LABEL = "Free Unlimited: limited time";

export const STARTUP_NOTES_WIDGET = "freepi-startup-notes";
export const WHATS_NEW_WIDGET = "freepi-whats-new";

export const COMPACTION_NOTE =
  "◇ Long conversation: earlier steps were summarized to keep replies fast. Some models summarize sooner than others.";

export const CONSENT_NOTICE_LINE =
  "By using Freepi, you consent to our Terms (/tos) and Privacy Policy (/privacy-policy).";

/** Text for /help, grouped into scannable sections. */
export function helpLines(registered: ReadonlyArray<{ name: string; description?: string }> = []): string[] {
  const sections: Array<{ title: string; rows: CommandRow[] }> = [
    {
      title: "Core",
      rows: [
        { name: "/model", description: "switch models (\ud83d\udd25 = free, no credits)" },
        // Bring your own key is hidden unless FREEPI_BYO=1 (read at call time, like /hive).
        ...(process.env.FREEPI_BYO === "1" ? [{ name: "/connect", description: "use your own API key (no ads)" }] : []),
        { name: "/tools", description: "tool calls: compact (default), full, or hidden" },
        { name: "/copy-code", description: "copy a code block cleanly (Alt+C latest, Shift+Ctrl+X pick)" },
        { name: "/new", description: "start a new session" },
        { name: "/clear", description: "clear the conversation and start a new session" },
        { name: "/resume", description: "resume a different session" },
        { name: "/compact", description: "summarize the conversation to free up room" },
        { name: "/goal", description: "run a bounded autonomous goal: /goal <objective> [--steps N] [--minutes M]" },
        { name: "/import", description: "continue a Claude Code, Codex or OpenCode session" },
        { name: "/help", description: "show this list" },
        { name: "/quit", description: "quit Freepi" },
      ],
    },
    {
      title: "Account & Credits",
      rows: [
        { name: "/login", description: "sign in on freepi.ai for a free daily allowance" },
        { name: "/logout", description: "sign out" },
        { name: "/usage", description: "credits left today and refill time" },
        { name: "/buy-credits", description: "get more usage" },
        { name: "/redeem", description: "redeem a credit code" },
        { name: "/dashboard", description: "open your dashboard in the browser" },
        { name: "/invite", description: "invite a friend, you both get +5k credits/day" },
        { name: "/referrals", description: "your referral status" },
        { name: "/close-other-session", description: "free a stuck session on another machine" },
      ],
    },
    {
      title: "Shell & Other",
      rows: [
        { name: "!<command>", description: "run a shell command in this folder and share its output with the model" },
        { name: "!!<command>", description: "run a shell command without sending its output to the model" },
        { name: "/tasks", description: "watch, read, or cancel subagents (/tasks hide for less space)" },
        { name: "/jobs", description: "list, inspect, or stop background shell jobs" },
        { name: "/secret-shield", description: "toggle local secret redaction (on, off, status, clear)" },
        { name: "/agents", description: "list local external coding agents (dsh, opencode, claude, codex)" },
        ...(process.env.FREEPI_HIVE === "1" ? [{ name: "/hive", description: "share this session with friends" }] : []),
        { name: "/update", description: "get the latest Freepi" },
        { name: "/tos", description: "terms of service" },
        { name: "/privacy-policy", description: "privacy policy" },
      ],
    },
  ];

  const seen = new Set(sections.flatMap((s) => s.rows.map((r) => r.name)));
  const extra: CommandRow[] = [];
  for (const c of registered) {
    const name = c.name.startsWith("/") ? c.name : `/${c.name}`;
    if (name === "/hive" && process.env.FREEPI_HIVE !== "1") continue;
    if (!seen.has(name)) {
      seen.add(name);
      extra.push({ name, description: c.description ?? "" });
    }
  }
  if (extra.length > 0) sections.push({ title: "More", rows: extra });

  const formatRow = ({ name, description }: CommandRow) =>
    (name.length >= NAME_COLUMN ? `${name} ` : name.padEnd(NAME_COLUMN, " ")) + description;
  const out: string[] = [];
  for (let i = 0; i < sections.length; i++) {
    const s = sections[i]!;
    if (i > 0) out.push("");
    out.push(s.title);
    for (const r of s.rows) out.push(formatRow(r));
  }
  return out;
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
  const detail = `New version ${latest} is available. Run /whats-new or /update`;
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
  // Columns, not JS length: wide (CJK) characters and emoji count double, and an
  // over-wide header line makes pi's renderer throw.
  if (visibleWidth(text) <= maxWidth) return text;
  if (maxWidth <= 1) return sliceByColumn(text, 0, maxWidth, true);
  return `${sliceByColumn(text, 0, maxWidth - 1, true)}…`;
}

function wrapWords(text: string, maxWidth: number): string[] {
  if (maxWidth <= 0) return [];
  if (text.length <= maxWidth) return [text];
  const lines: string[] = [];
  let current = "";
  for (const word of text.split(" ")) {
    if (!current) {
      current = word.length <= maxWidth ? word : truncate(word, maxWidth);
    } else if (current.length + 1 + word.length <= maxWidth) {
      current += ` ${word}`;
    } else {
      lines.push(current);
      current = word.length <= maxWidth ? word : truncate(word, maxWidth);
    }
  }
  if (current) lines.push(current);
  return lines;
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
  const head = `${mark} Freepi v${version} · `;
  const plain = free ? `${head}🔥 ${free} · ${FREE_LABEL}` : `${head}${modelName}`;
  const line =
    visibleWidth(plain) > inner
      ? theme.fg("dim", truncate(plain, inner))
      : `${theme.fg("accent", mark)}${plain.slice(mark.length)}`.replace(
          FREE_LABEL,
          free ? theme.fg("warning", FREE_LABEL) : FREE_LABEL,
        );
  const lines = [line];
  // A long folder keeps its end (the project and branch), not its start.
  if (place && inner > 0) lines.push(theme.fg("dim", fitTail(place, inner)));
  if (inner > 0) {
    for (const noticeLine of wrapWords(CONSENT_NOTICE_LINE, inner)) {
      lines.push(theme.fg("dim", noticeLine));
    }
  }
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
export function placeLine(
  cwd: string,
  branch: string | undefined,
  home: string = homedir(),
  platform: NodeJS.Platform = process.platform,
): string {
  const folder = shortPath(cwd, home, platform);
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
  /** Framed What's New card shown prominently above startup notes until the first prompt. */
  whatsNewCard?: string;
  /** Structured What's New card spec so the TUI widget re-layouts cleanly on terminal resize. */
  whatsNewSpec?: WhatsNewCardSpec;
  /**
   * In-TUI pre-update What's New offer when a newer CLI version is available.
   * Shown once per release after the TUI loads (never before launch and never
   * doubled with the post-update whatsNewCard).
   */
  updateOffer?: {
    latest: string;
    card: string;
    /** Structured card spec for responsive terminal resize re-layout. */
    spec?: WhatsNewCardSpec;
    /** Called when the offer is actually displayed inside the TUI (marks it seen). */
    onShown?: () => void;
    onAccept: () => void;
    onDecline: () => Promise<{ version: string; status: "updated" | "skipped" | "failed" }> | undefined;
  };
  /**
   * Startup initial message (e.g. from `--import`) held back while `updateOffer` is pending
   * so the old version never starts running the prompt before the user picks "Keep working".
   */
  deferredInitialMessage?: string;
  /** Optional non-blocking background self-update promise; notifies quietly when staged. */
  backgroundUpdate?: Promise<{ version: string; status: "updated" | "skipped" | "failed" }>;
  /** Picker names by model id, so the title follows the session's active model (a resumed session may not be on the first listed one). */
  modelNameFor?: (id: string, provider?: string) => string | undefined;
}

/** Registers the `free-pi-header` inline extension: the header, /help, and the compaction note. */
export function createHeaderExtension(opts: CreateHeaderExtensionOptions): InlineExtension {
  // Launch-scoped one-shot state: Pi re-runs `factory` on `/new`, so keeping these here
  // guarantees the update offer, What's New card, startup notes, and background notification
  // fire at most once per CLI launch.
  let notes = opts.startupNotes;
  let whatsNewCard = opts.whatsNewCard;
  let whatsNewSpec = opts.whatsNewSpec;
  let updateOffer = opts.updateOffer;
  let deferredInitialMessage = opts.deferredInitialMessage;
  let bgUpdateAttached = false;

  return {
    name: "free-pi-header",
    factory(pi: ExtensionAPI) {
      if (opts.toolModePath) registerToolView(pi, opts.toolModePath);
      pi.registerCommand("help", {
        description: "List every Freepi command.",
        handler: async (_args, ctx) =>
          ctx.ui.notify(helpLines(pi.getCommands().filter((c) => c.source === "extension")).join("\n"), "info"),
      });
      // Auto-compaction only; a manual /compact was the user's own request.
      let noteTimer: ReturnType<typeof setTimeout> | undefined;
      let unsubWhatsNewEsc: (() => void) | undefined;
      const clearWhatsNewEsc = () => {
        if (!unsubWhatsNewEsc) return;
        const u = unsubWhatsNewEsc;
        unsubWhatsNewEsc = undefined;
        u();
      };
      let shutdown = false;
      pi.on("session_compact", (event, ctx) => {
        // pi rebuilds the chat when compaction ends, which would erase a note printed now; print just after.
        if (event.reason === "manual") return;
        clearTimeout(noteTimer);
        noteTimer = setTimeout(() => {
          if (shutdown) return;
          try {
            ctx.ui.notify(COMPACTION_NOTE, "info");
          } catch {
            // Session was disposed before the deferred note fired.
          }
        }, 250);
      });
      pi.on("session_shutdown", () => {
        shutdown = true;
        clearTimeout(noteTimer);
        clearWhatsNewEsc();
      });
      pi.on("agent_start", (_e, ctx) => {
        clearWhatsNewEsc();
        ctx.ui.setWidget(STARTUP_NOTES_WIDGET, undefined);
        ctx.ui.setWidget(WHATS_NEW_WIDGET, undefined);
      });
      const attachBackgroundNotify = (
        promise: Promise<{ version: string; status: "updated" | "skipped" | "failed" }> | undefined,
        notify: (message: string, level?: "info" | "warning" | "error") => void,
      ) => {
        if (!promise || bgUpdateAttached) return;
        bgUpdateAttached = true;
        void promise
          .then((res) => {
            if (res.status === "updated") {
              notify(`Freepi ${res.version} downloaded in the background — applies next launch.`, "info");
            }
          })
          .catch(() => {});
      };
      let place: string | undefined;
      let headerCwd: string | undefined;
      const refreshPlace = (cwd: unknown) => {
        headerCwd = typeof cwd === "string" ? cwd : headerCwd;
        place = headerCwd ? placeLine(headerCwd, gitBranch(headerCwd)) : undefined;
      };
      // Refresh branch on turn_end (reading .git/HEAD is a tiny file read, no subprocess) so a mid-session
      // `git checkout` or `git switch` updates the header immediately.
      pi.on("turn_end", (_event, ctx) => refreshPlace(ctx.cwd));
      pi.on("session_start", (_event, ctx) => {
        clearTimeout(noteTimer);
        if (updateOffer) {
          const offer = updateOffer;
          const pendingInitialMessage = deferredInitialMessage;
          updateOffer = undefined;
          deferredInitialMessage = undefined;
          whatsNewCard = undefined; // never show two What's New cards on the same launch
          whatsNewSpec = undefined;
          offer.onShown?.();
          ctx.ui.setWidget(WHATS_NEW_WIDGET, (_tui: unknown, theme: ThemeLike) =>
            createWhatsNewCardComponent(offer.spec ?? offer.card, theme),
          );
          const continueLabel = `Keep working on ${CLI_VERSION} (updates in background)`;
          const updateLabel = `Update to ${offer.latest} and start now`;
          const finishContinue = () => {
            attachBackgroundNotify(offer.onDecline(), (m, level) => ctx.ui.notify(m, level));
            if (pendingInitialMessage) {
              void Promise.resolve(pi.sendUserMessage(pendingInitialMessage)).catch(() => {});
            }
          };
          void ctx.ui
            .select(`Freepi ${offer.latest} is available`, [continueLabel, updateLabel])
            .then((picked) => {
              if (picked === updateLabel) {
                offer.onAccept();
                ctx.shutdown();
              } else {
                finishContinue();
              }
            })
            .catch(() => {
              finishContinue();
            });
        } else if (whatsNewSpec || whatsNewCard) {
          const cardSource = whatsNewSpec ?? whatsNewCard!;
          whatsNewSpec = undefined;
          whatsNewCard = undefined;
          ctx.ui.setWidget(WHATS_NEW_WIDGET, (_tui: unknown, theme: ThemeLike) =>
            createWhatsNewCardComponent(cardSource, theme),
          );
          clearWhatsNewEsc();
          if (typeof ctx.ui.onTerminalInput === "function") {
            unsubWhatsNewEsc = ctx.ui.onTerminalInput((data: string) => {
              if (data === "\x1b" || matchesKey(data, "escape")) {
                clearWhatsNewEsc();
                ctx.ui.setWidget(WHATS_NEW_WIDGET, undefined);
                return { consume: true };
              }
              return undefined;
            });
          }
        }
        if (notes?.length) {
          const text = notes.map((n) => n.replace(/^\n+|\n+$/g, "")).join("\n");
          notes = undefined;
          // A widget, not a notification: the next notify (/help, a model switch) would replace a notification.
          // It stays above the ad until the first prompt.
          ctx.ui.setWidget(STARTUP_NOTES_WIDGET, (_tui: unknown, theme: ThemeLike) => new Text(theme.fg("dim", text), 1, 0));
        }
        attachBackgroundNotify(opts.backgroundUpdate, (m, level) => ctx.ui.notify(m, level));
        // pi resets this label whenever it resets extension UI, so set it each session.
        ctx.ui.setHiddenThinkingLabel(THINKING_LABEL);
        refreshPlace(ctx.cwd);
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
