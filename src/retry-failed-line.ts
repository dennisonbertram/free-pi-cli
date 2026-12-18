import { isByoModel } from "@freepi/pi-ads";
import { createLineClamp } from "./footer-align";
// pi prints "Error: Retry failed after N attempts: <cause>" when automatic retries run out, directly under the
// inline error it already showed for the last attempt. The cause is always kept: the tool view cuts error rows at
// terminal width, so the first line may not have shown all of it.
const RETRY_FAILED = /^Retry failed after (\d+) attempts?: ([\s\S]*)$/;
// This file also rewords pi's own warnings that name "pi" (users run free-pi-cli and have no pi binary).
const CRASH_WARNING = /^\S+ crashed on /;
const PRODUCT = "free-pi-cli";

type Child = { build?: () => string };
type Mode = {
  showError: (msg: string) => void;
  showWarning: (msg: string) => void;
  renderProjectTrustWarningIfNeeded?: () => void;
  suggestBugReport?: () => void;
  chatContainer?: { children?: Child[] };
  session?: { model?: { provider?: string } };
};

export function installRetryFailedLine(mode: object): void {
  const m = mode as Mode;
  const original = m.showError.bind(m);
  m.showError = (msg: string) => {
    const hit = typeof msg === "string" ? RETRY_FAILED.exec(msg) : null;
    if (!hit) return original(msg);
    const [, n, cause = ""] = hit;
    if (cause === "Retry cancelled") return m.showWarning("Retry cancelled.");
    const tries = `${n} ${n === "1" ? "try" : "tries"}`;
    m.showWarning(`Gave up after ${tries}: ${cause}`);
  };

  const warn = m.showWarning.bind(m);
  m.showWarning = (msg: string) => warn(typeof msg === "string" ? msg.replace(CRASH_WARNING, `${PRODUCT} crashed on `) : msg);

  // These notices are added straight to the chat (not through showWarning); reword the new line's text builder.
  for (const name of ["renderProjectTrustWarningIfNeeded", "suggestBugReport"] as const) {
    const orig = m[name]?.bind(m);
    if (!orig) continue;
    m[name] = () => {
      // An error from the user's own provider (their key, their account) is not a free-pi bug: no "/bug" hint.
      if (name === "suggestBugReport" && isByoModel(m.session?.model)) return;
      const before = m.chatContainer?.children?.length ?? 0;
      orig();
      for (const child of m.chatContainer?.children?.slice(before) ?? []) {
        const build = child.build;
        if (typeof build === "function") child.build = () => reword(build.call(child));
      }
    };
  }
}

function reword(text: string): string {
  return text.replace(/restart pi\./, `restart ${PRODUCT}.`).replace(/looks like a pi bug/, "looks like a Freepi bug");
}

// pi prints one "Error: <cause>" row per failed attempt while it retries, so one outage shows the same line four
// times. Display only: the chat keeps every message, and pi's retry decisions are untouched. A run of failed
// assistant messages with the same error (nothing else between them but blank spacers) is drawn once, as its last
// row with a dim "×N".
type ErrorLike = { lastMessage?: { stopReason?: string; errorMessage?: string; content?: Array<{ type: string; text?: string }> } };
type Drawable = { render(w: number): string[] };

/** The error a child shows when it is a failed assistant message with nothing else in it; undefined otherwise. */
function bareError(child: unknown): string | undefined {
  const msg = (child as ErrorLike).lastMessage;
  if (!msg || msg.stopReason !== "error") return undefined;
  // Same as pi's view: empty text and empty thinking blocks draw nothing.
  const visible = (msg.content ?? []).some((c) =>
    c.type === "text" ? (c.text ?? "").trim() !== "" : c.type === "thinking" ? ((c as { thinking?: string }).thinking ?? "").trim() !== "" : true,
  );
  return visible ? undefined : msg.errorMessage || "Unknown error";
}

/** Children to draw: repeated identical bare errors collapse into the run's last one, paired with the run length. */
export function collapseRepeatedErrors<T>(children: T[], isSpacer: (c: T) => boolean): Array<{ child: T; count: number }> {
  const out: Array<{ child: T; count: number }> = [];
  let run: { err: string; count: number; index: number } | undefined; // index into `out` of the run's error row
  let pending: T[] = []; // spacers after the run's last error, held until we know whether the run goes on
  for (const child of children) {
    if (run && isSpacer(child)) {
      pending.push(child);
      continue;
    }
    const err = bareError(child);
    if (run && err !== undefined && err === run.err) {
      run.count++;
      out[run.index] = { child, count: run.count };
      pending = [];
      continue;
    }
    for (const s of pending) out.push({ child: s, count: 1 });
    pending = [];
    run = err !== undefined ? { err, count: 1, index: out.length } : undefined;
    out.push({ child, count: 1 });
  }
  for (const s of pending) out.push({ child: s, count: 1 });
  return out;
}

/** Appends a dim "×N" to the last non-empty line, or on its own line when it would not fit the width. */
export function withCount(lines: string[], count: number, width: number, fits: (line: string) => number): string[] {
  const mark = `\x1b[2m×${count}\x1b[22m`;
  const i = lines.map((l) => l.replace(/\x1b\[[0-9;]*m/g, "").trim() !== "").lastIndexOf(true);
  if (i < 0) return lines;
  const line = lines[i]!.replace(/\s+$/, "");
  if (fits(line) + 1 + String(count).length + 1 <= width) return [...lines.slice(0, i), `${line} ${mark}`, ...lines.slice(i + 1)];
  return [...lines.slice(0, i + 1), ` ${mark}`, ...lines.slice(i + 1)];
}

/** Optional per-child cache key (chat-cache.ts): equal keys mean equal lines; undefined means draw it every frame. */
export type CacheKey = { key(child: object): unknown[] | undefined; same(a: unknown[], b: unknown[]): boolean };

export interface RetryCollapseHandle {
  /** Marks the cached transcript snapshot dirty so the next render re-evaluates children. */
  markDirty(): void;
  /** Enables O(1) reuse of the last rendered chat transcript while clean (spinner-only frames). */
  enableCleanTracking(): void;
}

export function installRetryErrorCollapse(
  mode: object,
  isSpacer: (c: unknown) => boolean,
  widthOf: (line: string) => number,
  cache?: CacheKey,
): RetryCollapseHandle | undefined {
  const c = (mode as {
    chatContainer?: Drawable & {
      children: unknown[];
      mouseLayout?: unknown;
      invalidate?: () => void;
      addChild?: (child: unknown) => void;
      removeChild?: (child: unknown) => void;
      clear?: () => void;
    };
  }).chatContainer;
  if (!c) return undefined;
  let drawn = new WeakMap<object, { key: unknown[]; count: number; lines: string[] }>();
  let lastWidth = -1;
  let trackClean = false;
  let clean = false;
  let cachedLines: string[] = [];
  let cachedLayout: Array<{ component: unknown; height: number }> = [];
  let lastChildCount = -1;
  const markDirty = () => {
    clean = false;
  };
  for (const fn of ["invalidate", "addChild", "removeChild", "clear"] as const) {
    const orig = c[fn];
    if (typeof orig === "function") {
      c[fn] = function (this: unknown, ...args: unknown[]) {
        clean = false;
        return (orig as (...a: unknown[]) => unknown).apply(this, args);
      } as never;
    }
  }
  // Uncached children (a spinner row, a custom message) are drawn every frame; their stable lines are measured once.
  const { clamp } = createLineClamp();
  c.render = (w: number) => {
    const all = c.children;
    if (trackClean && clean && w === lastWidth && all.length === lastChildCount) {
      c.mouseLayout = { width: w, children: cachedLayout };
      return cachedLines;
    }
    if (w !== lastWidth) drawn = new WeakMap(); // a resize redraws everything
    lastWidth = w;
    const beforeLen = all.length;
    const plan = collapseRepeatedErrors(all, isSpacer);
    // Children folded into a later row of their run. A child added while the chat draws is not in the plan and is drawn.
    const counts = new Map(plan.map((p) => [p.child, p.count]));
    const hidden = new Set(all.filter((x) => !counts.has(x)));
    // Draw like pi's Container.render over the live child list. A hidden child takes no rows; the mouse layout keeps
    // every child, so clicks still reach the right one.
    const lines: string[] = [];
    const layout: Array<{ component: unknown; height: number }> = [];
    for (const child of all) {
      let out: string[] = [];
      if (!hidden.has(child)) {
        const count = counts.get(child) ?? 1;
        const o = child as object & Drawable;
        const key = cache?.key(o);
        const hit = key && drawn.get(o);
        if (hit && hit.count === count && cache!.same(hit.key, key!)) out = hit.lines;
        else {
          // Clamped here, per child, so a cached child is not measured again every frame (footer-align skips the chat).
          out = clamp(count > 1 ? withCount(o.render(w), count, w, widthOf) : o.render(w), w);
          // Keyed after the draw: the draw itself may change what the key reads (the fold adopts and counts rows).
          const after = cache?.key(o);
          if (after) drawn.set(o, { key: after, count, lines: out });
          else drawn.delete(o);
        }
      }
      layout.push({ component: child, height: out.length });
      for (const l of out) lines.push(l);
    }
    c.mouseLayout = { width: w, children: layout };
    cachedLines = lines;
    cachedLayout = layout;
    lastChildCount = all.length;
    if (trackClean && all.length === beforeLen) clean = true;
    return lines;
  };
  (c.render as { clampsWidth?: boolean }).clampsWidth = true;
  return {
    markDirty,
    enableCleanTracking: () => {
      trackClean = true;
    },
  };
}
