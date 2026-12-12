// One-time "your year in Freepi" startup card. Fetch never blocks launch:
// session_start fires the GET and returns immediately. Failures are silent.
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { Text } from "@earendil-works/pi-tui";
import type { YearRecapResponse } from "@freepi/shared";
import type { ThemeLike } from "./header";

export const YEAR_RECAP_WIDGET = "freepi-year-recap";
export const YEAR_RECAP_FETCH_MS = 4_000;
export const YEAR_RECAP_QUIT_MS = 60_000;

export interface YearRecapFetchOpts {
  baseUrl: string;
  getToken: () => string;
  sessionId: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

export async function fetchYearRecap(opts: YearRecapFetchOpts): Promise<YearRecapResponse | null> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? YEAR_RECAP_FETCH_MS);
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${opts.baseUrl.replace(/\/$/, "")}/me/year-recap`, {
      headers: { authorization: `Bearer ${opts.getToken()}` },
      signal: ctrl.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as YearRecapResponse;
    return body && typeof body.show === "boolean" ? body : null;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export async function postYearRecapEvent(
  opts: YearRecapFetchOpts,
  event: "shown" | "dismissed" | "quit" | "launch",
): Promise<void> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs ?? YEAR_RECAP_FETCH_MS);
  try {
    await (opts.fetchImpl ?? fetch)(`${opts.baseUrl.replace(/\/$/, "")}/me/year-recap/event`, {
      method: "POST",
      headers: { authorization: `Bearer ${opts.getToken()}`, "content-type": "application/json" },
      body: JSON.stringify({ event, session_id: opts.sessionId }),
      signal: ctrl.signal,
    });
  } catch {
    // fail silent
  } finally {
    clearTimeout(timer);
  }
}

export function yearRecapWidgetText(card: NonNullable<YearRecapResponse["card"]>): string {
  return [card.title, ...card.lines, card.dismiss_hint].join("\n");
}

export function createYearRecapExtension(opts: {
  baseUrl: string;
  getToken: () => string;
  sessionId: string;
  guest?: boolean;
  fetchImpl?: typeof fetch;
  now?: () => number;
}): InlineExtension {
  return {
    name: "free-pi-year-recap",
    factory(pi: ExtensionAPI) {
      if (opts.guest) return;
      let shownAt: number | undefined;
      let launchedAt: number | undefined;
      let dismissed = false;
      const fetchOpts: YearRecapFetchOpts = {
        baseUrl: opts.baseUrl,
        getToken: opts.getToken,
        sessionId: opts.sessionId,
        fetchImpl: opts.fetchImpl,
      };
      const clock = opts.now ?? Date.now;

      let stopped = false;
      // Register before pi builds autocomplete (that snapshot is taken once at
      // bindCurrentSessionExtensions). A late registerCommand never appears in /d.
      pi.registerCommand("d", {
        description: "dismiss the year in Freepi card",
        handler: async (_args, c) => {
          if (dismissed || shownAt === undefined) return;
          dismissed = true;
          c.ui.setWidget(YEAR_RECAP_WIDGET, undefined);
          void postYearRecapEvent(fetchOpts, "dismissed");
        },
      });

      pi.on("session_start", (_event, ctx) => {
        void (async () => {
          const body = await fetchYearRecap(fetchOpts);
          // A reply that arrives after /new, /reload or exit must not touch the old context.
          if (!body || stopped) return;
          if (body.variant === "control") {
            launchedAt = clock();
            void postYearRecapEvent(fetchOpts, "launch");
            return;
          }
          if (!body.show || !body.card) return;
          const text = yearRecapWidgetText(body.card);
          shownAt = clock();
          ctx.ui.setWidget(YEAR_RECAP_WIDGET, (_tui: unknown, theme: ThemeLike) => new Text(theme.fg("dim", text), 1, 0));
          void postYearRecapEvent(fetchOpts, "shown");
        })().catch(() => {
          // fail silent: the card is optional and must never take the CLI down
        });
      });

      pi.on("session_shutdown", (event) => {
        stopped = true;
        // /new, /resume and /fork also emit session_shutdown. Those are not quits.
        if (event.reason !== "quit") return;
        const t = clock();
        // Dismiss and quit are independent: a user who hits /d and then exits
        // within 60s still counts toward the quit guardrail, same as control.
        if (shownAt !== undefined && t - shownAt <= YEAR_RECAP_QUIT_MS) {
          return postYearRecapEvent(fetchOpts, "quit");
        }
        if (launchedAt !== undefined && shownAt === undefined && t - launchedAt <= YEAR_RECAP_QUIT_MS) {
          return postYearRecapEvent(fetchOpts, "quit");
        }
      });
    },
  };
}
