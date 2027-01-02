// Restart UX (feat/deploy-ux). On SIGTERM the server writes an SSE comment
// (`: freepi_notice ...`) into live completion streams, and Caddy holds new
// requests while the backend restarts. This module surfaces both to the user:
//  - the notice, when a stream carries it, and
//  - a hint when a completions request has no response headers after 8 s.
// It wraps globalThis.fetch (pi's openai client uses it) for completions URLs
// only, and passes the response body through byte for byte. SSE parsers drop
// comment lines, so pi and the model never see the notice; only ctx.ui.notify does.
// It also waits out a "concurrent" refusal here, below pi's own retry, so the wait does not use up pi's three
// connection retries and Esc stops it like any running request.
import { setTimeout as pause } from "node:timers/promises";
import type { ExtensionAPI, InlineExtension } from "@earendil-works/pi-coding-agent";
import { completionsBaseUrl } from "./provider";

// The server writes the same marker; keep them in sync.
export const UPGRADE_NOTICE_MARKER = ": freepi_notice";
// The server sends this only when it receives SIGTERM, i.e. it is restarting (usually a deploy).
export const UPGRADE_NOTICE_TEXT = "Freepi is restarting — short delay. Your request will continue automatically.";
/** Connection refused/reset, or a 502/503/504 from the proxy with no server error body. */
export const UNREACHABLE_NOTICE =
  "Can't reach Freepi right now. It may be restarting, or your connection may be down. Retrying automatically.";
/** Shown after an unreachable notice, once a request gets through again (pi keeps notices in the chat). */
export const RECONNECTED_NOTICE = "Reconnected to Freepi.";
/** No response headers yet; we do not know why. */
export const slowServerHint = (seconds: number): string =>
  `Still waiting for Freepi's first response (${seconds}s). Nothing has failed yet; your request is still running.`;
export const SLOW_HEADERS_MS = 16000;
/** pi retries a failed request up to 3 times; show each message at most once per window. */
export const UPGRADE_NOTICE_DEDUPE_MS = 60_000;

/** Another chat on the account, or this chat's own dropped request that the server has not closed yet: the code does not say which. */
export const CONCURRENT_WAIT_NOTICE = "Another Freepi reply on your account is still running. Waiting for it to finish… (Esc to stop)";
/** Total of the pauses. Longer than the server's 90 s stream lease, which is how long a slot can outlive a crashed server process. */
export const CONCURRENT_WAIT_MS = 5 * 60_000;
export const CONCURRENT_GAVE_UP =
  'Another Freepi reply on your account is still running after 5 minutes, so this one stopped. This chat is saved: when the other reply is done, send "continue" to go on.';

/** A header is untrusted text: strip control characters, cap length. */
const headerText = (raw: string): string => raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, 200).trim();

/** The text of a switch header, with the retry sentence if the server omitted it. */
export function switchNoticeText(raw: string): string {
  const text = headerText(raw);
  if (!text || /again in a little while/i.test(text)) return text;
  const from = /capacity for (.+?)\. Switched you to /.exec(text)?.[1];
  return `${text} Try ${from ?? "your model"} again in a little while.`;
}

interface WrapOptions {
  /** Exact completions endpoint, e.g. https://api.freepi.ai/v1/chat/completions. */
  completionsUrl: string;
  onNotice: () => void;
  onSlow: () => void;
  onUnreachable: () => void;
  /** A request got a non-error response (headers received). */
  onRecovered?: () => void;
  /** Every completions response: the x-freepi-notice header text, or null when absent. */
  onSwitched?: (header: string | null) => void;
  /** The server left the oldest pictures of a long chat out (x-freepi-image-note). Every such response. */
  onImageNote?: (text: string) => void;
  /** The server refused the request because another reply is running, and it is about to be sent again. Once per request. */
  onConcurrentWait?: () => void;
  slowMs?: number;
  /** Test seam for the pauses between concurrent refusals. */
  sleep?: (ms: number, signal?: AbortSignal | null) => Promise<unknown>;
}

/** True only for the server's 429 `concurrent`; every other refusal (caps, ceilings, credits) is left to its usual handling. */
async function isConcurrentRefusal(res: Response): Promise<boolean> {
  if (res.status !== 429 || !(res.headers.get("content-type") ?? "").includes("json")) return false;
  try {
    const body = (await res.clone().json()) as { error?: { code?: unknown } } | null;
    return body?.error?.code === "concurrent";
  } catch {
    return false;
  }
}

/** Same input forms native fetch accepts (Request, URL, or anything with toString); never throws. */
function isCompletionsCall(input: unknown, completionsUrl: string): boolean {
  try {
    const raw = input instanceof Request ? input.url : String(input);
    const got = new URL(raw);
    const want = new URL(completionsUrl);
    return got.origin === want.origin && got.pathname === want.pathname;
  } catch {
    return false;
  }
}

export function wrapFetchForUpgrade(base: typeof fetch, opts: WrapOptions): typeof fetch {
  const sleep = opts.sleep ?? ((ms, signal) => pause(ms, undefined, { signal: signal ?? undefined }));
  const send = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]): Promise<Response> => {
    const timer = setTimeout(opts.onSlow, opts.slowMs ?? SLOW_HEADERS_MS);
    try {
      return await base(input, init);
    } catch (err) {
      const aborted = init?.signal?.aborted || (err as Error | undefined)?.name === "AbortError";
      if (!aborted) opts.onUnreachable();
      throw err;
    } finally {
      clearTimeout(timer);
    }
  };
  return (async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    if (!isCompletionsCall(input, opts.completionsUrl)) return base(input, init);
    let res = await send(input, init);
    // Chat requests only: background calls (dream, import summary) send no session id and have their own short limits.
    if (typeof init?.body === "string" && new Headers(init.headers).has("x-session-id")) {
      for (let waited = 0, next = 2_000; await isConcurrentRefusal(res); next = Math.min(next * 2, 30_000)) {
        if (waited >= CONCURRENT_WAIT_MS) {
          // 409, not 429: pi retries any error text with "429" in it, and each retry would wait the whole time again.
          return Response.json({ error: { message: CONCURRENT_GAVE_UP, code: "concurrent", type: "free_pi_error" } }, { status: 409 });
        }
        if (waited === 0) opts.onConcurrentWait?.();
        const ms = Math.min(next, CONCURRENT_WAIT_MS - waited);
        await sleep(ms, init.signal);
        waited += ms;
        res = await send(input, init);
      }
    }
    // A proxy answering for a down backend sends no JSON; free-pi's own errors are JSON and read elsewhere.
    if ([502, 503, 504].includes(res.status) && !(res.headers.get("content-type") ?? "").includes("json")) opts.onUnreachable();
    opts.onSwitched?.(res.ok ? res.headers.get("x-freepi-notice") : null);
    if (!res.body || !(res.headers.get("content-type") ?? "").includes("text/event-stream")) return res;
    if (res.ok) opts.onRecovered?.();
    // Last, and not beside a switch notice: pi shows one status at a time, so the later one replaces the earlier. The next reply carries the note again.
    const imageNote = res.headers.has("x-freepi-notice") ? "" : headerText(res.headers.get("x-freepi-image-note") ?? "");
    if (imageNote) opts.onImageNote?.(imageNote);
    const decoder = new TextDecoder();
    let tail = "\n"; // stream start counts as a line start
    let seen = false;
    const reader = res.body.getReader();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      async pull(ctl) {
        try {
          const { done, value } = await reader.read();
          if (done) return ctl.close();
          ctl.enqueue(value);
          if (seen) return;
          const text = tail + decoder.decode(value, { stream: true });
          // Only a comment line that starts with the marker; model text mid-line must not match.
          if (text.includes(`\n${UPGRADE_NOTICE_MARKER}`)) {
            seen = true;
            opts.onNotice();
          } else tail = text.slice(-UPGRADE_NOTICE_MARKER.length);
        } catch (err) {
          // A socket failure mid-stream is an outage; a user abort is not (cancel() does not reach here).
          if (!cancelled && !init?.signal?.aborted && (err as Error | undefined)?.name !== "AbortError") opts.onUnreachable();
          ctl.error(err);
        }
      },
      cancel(reason) {
        cancelled = true;
        return reader.cancel(reason);
      },
    });
    return new Response(body, { status: res.status, statusText: res.statusText, headers: res.headers });
  }) as typeof fetch;
}

// pi builds a runtime per folder (resume/new/fork), so the factory can run more than
// once; the notify target and dedupe state live here and fetch is wrapped only once.
/** Switch and outage notices. A different switch shows; a repeat does not; a normal response resets. A switch that
 *  arrives while the outage notice is pending is combined with the reconnect line, because pi replaces the status in place. */
export function createNoticeState(notify: (m: string) => void) {
  let down = false;
  let lastSwitch = "";
  return {
    unreachable: () => { down = true; },
    switched(header: string | null): void {
      const text = header ? switchNoticeText(header) : "";
      if (text && text !== lastSwitch) {
        if (down) { down = false; notify(`${RECONNECTED_NOTICE} ${text}`); } else notify(text);
      }
      lastSwitch = text;
    },
    recovered(): void {
      if (!down) return;
      down = false;
      notify(RECONNECTED_NOTICE);
    },
  };
}

let notify: ((m: string) => void) | undefined;
let imageNoteShown = false; // once per chat: the server sends the note with every reply
const lastAt = new Map<string, number>();
const WRAPPED = Symbol.for("free-pi.upgrade-notice");

export function createUpgradeNoticeExtension(opts: { baseUrl: string; slowMs?: number; now?: () => number }): InlineExtension {
  const now = opts.now ?? Date.now;
  const show = (message: string): void => {
    const t = now();
    if (t - (lastAt.get(message) ?? -Infinity) < UPGRADE_NOTICE_DEDUPE_MS) return;
    lastAt.set(message, t);
    notify?.(message);
  };
  const state = createNoticeState((m) => notify?.(m));
  return {
    name: "free-pi-upgrade-notice",
    factory(pi: ExtensionAPI) {
      pi.on("session_start", (_event, ctx) => {
        notify = (m) => ctx.ui.notify(m, "info");
        imageNoteShown = false;
      });
      if ((globalThis.fetch as unknown as Record<symbol, boolean>)[WRAPPED]) return;
      const wrapped = wrapFetchForUpgrade(globalThis.fetch, {
        completionsUrl: `${completionsBaseUrl(opts.baseUrl)}/chat/completions`,
        slowMs: opts.slowMs,
        onNotice: () => show(UPGRADE_NOTICE_TEXT),
        onSlow: () => show(slowServerHint(Math.round((opts.slowMs ?? SLOW_HEADERS_MS) / 1000))),
        onUnreachable: () => {
          state.unreachable();
          show(UNREACHABLE_NOTICE);
        },
        onConcurrentWait: () => notify?.(CONCURRENT_WAIT_NOTICE), // every wait: a silent one would look like a hang
        onSwitched: (header) => state.switched(header),
        onImageNote: (text) => {
          if (imageNoteShown) return;
          imageNoteShown = true;
          notify?.(text);
        },
        onRecovered: () => state.recovered(),
      });
      (wrapped as unknown as Record<symbol, boolean>)[WRAPPED] = true;
      globalThis.fetch = wrapped;
    },
  };
}
