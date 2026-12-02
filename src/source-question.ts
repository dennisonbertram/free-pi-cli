import { mkdir, writeFile } from "node:fs/promises";
import { ASKED_SIGNUP_SRCS } from "@freepi/shared";
import { getAttributionPath, saveAttribution } from "./attribution";
import { submitSignupSrc } from "./auth-flow";

export const SOURCE_TITLE = "How did you find free-pi? (optional)";
export const SOURCE_CHOICES = ["YouTube", "Search", "X", "Reddit", "Friend", "Other"] as const;
export const SOURCE_SKIP = "Skip";

/** "1".."6" -> `asked-<channel>`; anything else (skip, junk, EOF) -> undefined. */
export function parseSourceAnswer(raw: string | undefined): string | undefined {
  const n = Number((raw ?? "").trim());
  return Number.isInteger(n) ? ASKED_SIGNUP_SRCS[n - 1] : undefined;
}

/** Written when the question is shown, so it is asked once per device even if it was skipped. */
export const sourceAskedPath = (agentDir: string) => `${agentDir}/source-asked`;

/** The question closes itself after this long, so it can never hold up later agent_end handlers. */
const SOURCE_TIMEOUT_MS = 60_000;

interface SelectContext {
  ui: { select(title: string, options: string[], opts?: { signal?: AbortSignal }): Promise<string | undefined> };
}

/**
 * Asks "How did you find free-pi?" once, after the first answer that finished normally (agent_end whose last
 * assistant message stopped with "stop"), so a new user reaches value before any optional question. The answer
 * goes to attribution.json, the same file the sign-in calls read, and to POST /me/signup-src for the account that
 * already exists (set only when its source is empty). Registered before the guest sign-in extension: pi awaits
 * agent_end handlers in order, so a guest's sign-in starts after the answer and carries it.
 * Never throws: the question must never stop a session.
 */
export function createSourceQuestionExtension(opts: { agentDir: string; baseUrl?: string; getToken?: () => string; timeoutMs?: number }) {
  let asked = false;
  return {
    name: "free-pi-source-question",
    factory(pi: { on: (event: string, handler: (event: any, ctx: any) => unknown) => void }) {
      pi.on("agent_end", async (event, ctx: SelectContext) => {
        if (asked) return;
        const last = [...((event?.messages ?? []) as Array<{ role?: string; stopReason?: string }>)]
          .reverse()
          .find((m) => m.role === "assistant");
        if (last?.stopReason !== "stop") return;
        // Skip is first so Enter keeps the old default (skip). A dialog that another one (a Hive request) replaces
        // can stay pending, so our own timer aborts it and the handler moves on as if skipped.
        asked = true;
        await mkdir(opts.agentDir, { recursive: true })
          .then(() => writeFile(sourceAskedPath(opts.agentDir), ""))
          .catch(() => {});
        const timeout = opts.timeoutMs ?? SOURCE_TIMEOUT_MS;
        const abort = new AbortController();
        const timer = setTimeout(() => abort.abort(), timeout);
        try {
          const pick = await Promise.race([
            ctx.ui.select(SOURCE_TITLE, [SOURCE_SKIP, ...SOURCE_CHOICES], { signal: abort.signal }), // no pi countdown on screen
            new Promise<undefined>((resolve) => abort.signal.addEventListener("abort", () => resolve(undefined))),
          ]);
          const src = parseSourceAnswer(String(SOURCE_CHOICES.indexOf(pick as (typeof SOURCE_CHOICES)[number]) + 1));
          if (!src) return;
          await saveAttribution(getAttributionPath(opts.agentDir), { signup_src: src }).catch(() => {});
          if (opts.baseUrl && opts.getToken) await submitSignupSrc(opts.baseUrl, opts.getToken(), src).catch(() => {});
        } catch {
          // a failed prompt is a skip
        } finally {
          clearTimeout(timer);
        }
      });
    },
  };
}
