import { createHash } from "node:crypto";
// Thin fetch layer shared by banner/inline/meter. Never throws: every ad or
// budget fetch failure resolves to `undefined` so the caller can clear the
// widget and move on — nothing here may block or delay the chat turn.
import { arch } from "node:os";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { currentTurnId } from "./turn";
import { isByoProvider } from "./byo";
import { AD_CONTEXT_HEADER, AD_CONTEXT_OPT_OUT, AD_CONTEXT_MAX_CHARS, GRAVITY_CONTEXT_HEADER, type AdNextResponse, type AdSlot, type MeResponse } from "@freepi/shared";

/** What made the client ask for an ad; sent as x-ad-trigger so the server can compare click-through by trigger. */
export type AdTrigger = "launch" | "user_message" | "turn_end";

export interface AdsDeps {
  baseUrl: string;
  getToken: () => string | Promise<string>;
  /** Stable logical session id; omitted by older harness-only callers. */
  sessionId?: string;
  fetchImpl?: typeof fetch;
  /** Base64url Gravity context (already size-checked); sent on /ads/next only. Undefined = send nothing. */
  getGravityContext?: () => string | undefined;
  /**
   * Present only after the user accepted the current consent version (the same gate as the Gravity pixel). When set,
   * /ads/next carries the session's latest user and assistant text. `redact` is applied to each text before it is sent.
   */
  adContext?: { redact: (text: string) => string };
  /** True while the chat holds private text the user has not chosen to send elsewhere: no text of it goes along, the prompt included. */
  isPrivateChat?: (ctx: ExtensionContext) => boolean;
  /** CLI version, sent on /ads/next with the OS and arch so the server can describe the device to the ad network. */
  clientVersion?: string;
  /** Optional: CLI caches /me for the treatment counter (startup + /model). */
  onMe?: (me: MeResponse) => void;
  /** Whether stdout is a real terminal; defaults to `process.stdout.isTTY === true`. Tests override it. */
  isTTY?: () => boolean;
}

// "Never block the chat turn" needs a clock, not just a catch: a hung socket
// resolves neither way. Every caller below already maps a thrown error to
// `undefined`, so a timeout abort lands on the same path as any other failure.
// Above the server's 4 s Gravity wait (apps/server/src/gravity.ts), so a full 4 s Gravity fill still arrives in time.
const REQUEST_TIMEOUT_MS = 6_500;

async function authedFetch(deps: AdsDeps, path: string, init?: RequestInit): Promise<Response> {
  const token = await deps.getToken();
  const doFetch = deps.fetchImpl ?? fetch;
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  return doFetch(`${deps.baseUrl}${path}`, {
    ...init,
    signal: init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    headers: {
      ...(init?.headers ?? {}),
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      // x-session-id is a launch-time snapshot of the logical session; an in-TUI /new/resume change after launch is not reflected (known, out of scope).
      ...(deps.sessionId && (path.startsWith("/ads/next") || path === "/ads/impression")
        ? { "x-session-id": deps.sessionId }
        : {}),
      ...(path.startsWith("/ads/next")
        ? {
            ...(currentTurnId() ? { "x-turn-id": currentTurnId()! } : {}),
            ...(deps.clientVersion ? { "x-client-version": deps.clientVersion } : {}),
            "x-client-os": process.platform,
            "x-client-arch": arch(),
            // Layout version of the rendered ad card (2 = right-aligned CTA + hover
            // highlight); the server maps it to a per-layout Gravity placement id.
            "x-ad-layout": "2",
            ...localeHeaders(),
            ...gravityHeader(deps),
          }
        : {}),
    },
  });
}

function localeHeaders(): Record<string, string> {
  try {
    const o = Intl.DateTimeFormat().resolvedOptions();
    return { ...(o.timeZone ? { "x-client-timezone": o.timeZone } : {}), ...(o.locale ? { "x-client-locale": o.locale } : {}) };
  } catch {
    return {};
  }
}

function gravityHeader(deps: AdsDeps): Record<string, string> {
  try {
    const ctx = deps.getGravityContext?.();
    return ctx ? { [GRAVITY_CONTEXT_HEADER]: ctx } : {};
  } catch {
    return {};
  }
}

type SessionEntry = { type?: string; id?: string; provider?: string; customType?: string; data?: unknown; message?: { role?: string; content?: unknown; provider?: string } };

function textParts(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((p) => (p && p.type === "text" && typeof p.text === "string" ? p.text : "")).filter(Boolean).join("\n");
}

/**
 * Redact, then cap at 1000 chars. If the cap lands inside a word, drop that partial word: the server redacts again, but
 * a secret cut in half no longer matches its patterns (the CLI redactor is weaker than the server's), and secrets have no spaces.
 */
function cut(redact: (t: string) => string, text: string): string {
  const full = redact(text.slice(0, 20_000));
  const s = full.slice(0, AD_CONTEXT_MAX_CHARS);
  return full.length > s.length && /\S/.test(full[s.length]!) ? s.replace(/\S+$/, "").trimEnd() : s;
}

/** Session entry the ads extension appends when a user message is sent while a model on the user's own key is selected. */
export const BYO_INPUT_ENTRY = "free-pi-byo-input";
/**
 * Its data: the hash of that message's text, so each queued message is bound to its own entry through delivery. A "/skill:NAME args"
 * message is delivered expanded by pi (agent-session.js _expandSkillCommand: `<skill name="NAME" ...>...</skill>` then the args), so
 * it is also bound by the skill name and the hash of its args.
 */
export type ByoInputData = { hash?: string; skill?: string; args?: string; template?: boolean; /** The model it was typed for; absent in older sessions. */ provider?: string };
export function byoInputData(text: string): ByoInputData {
  const t = text.trim();
  const m = t.match(/^\/skill:(\S+)(?:\s+([\s\S]*))?$/);
  if (m) return { hash: hashText(t), skill: m[1], args: hashText(m[2] ?? "") };
  // "/name args" may be a prompt template, which pi expands beyond recognition before delivery (see privateMessageIndexes).
  return /^\/\S/.test(t) ? { hash: hashText(t), template: true } : { hash: hashText(t) };
}

/**
 * Session entry the CLI appends after a /tree branch summary whose summarized entries included private ones ({ summaryId }). The
 * summary entry itself carries text from those turns, so it is private too, and its presence means the branch has BYO content.
 */
export const BYO_SUMMARY_ENTRY = "free-pi-byo-summary";
/** For a delivered "<skill name=...>...</skill>\n\nargs" message: its skill name and the hash of its args. */
function expandedSkill(text: string): { skill: string; args: string } | undefined {
  const m = text.match(/^<skill name="([^"]+)"/);
  if (!m) return undefined;
  const end = text.lastIndexOf("</skill>");
  return { skill: m[1]!, args: hashText(end === -1 ? "" : text.slice(end + "</skill>".length)) };
}
function hashText(text: string): string {
  return createHash("sha256").update(text.trim()).digest("hex").slice(0, 32);
}

/**
 * Indexes of session messages that stay on this machine: never ad context. A user message is private when it was sent while a BYO
 * model was selected, decided from the session itself, so it holds after a kill and /resume before any reply:
 *   - the latest model_change entry before it (pi records the start model and every switch) names a BYO provider, or
 *   - a BYO_INPUT_ENTRY marker was recorded since the previous user message (a message queued during a run, then delivered later).
 * Also private: every assistant reply from a BYO provider, and the user message and tool results that led to such a reply.
 */
const isPrivateProvider = (provider: string | undefined): boolean =>
  isByoProvider(provider) || provider === "timp" || provider === "free-pi-private";

export function privateMessageIndexes(entries: ReadonlyArray<SessionEntry>): Set<number> {
  return markedIndexes(entries, false);
}

/**
 * privateMessageIndexes without the private-TEE turns: only what was on the user's own key. For the question asked before
 * those turns go to Freepi; leaving a private chat has its own dialog.
 */
export function ownKeyMessageIndexes(entries: ReadonlyArray<SessionEntry>): Set<number> {
  return markedIndexes(entries, true);
}

function markedIndexes(entries: ReadonlyArray<SessionEntry>, ownKeyOnly: boolean): Set<number> {
  const counts = ownKeyOnly ? isByoProvider : isPrivateProvider;
  const out = new Set<number>();
  let pending: number[] = [];
  let provider: string | undefined;
  // BYO / private TEE input entries not yet matched to a delivered user message, in the order they were recorded.
  const inputs: Array<ByoInputData & { other?: boolean }> = []; // other: typed for a private model while only own-key turns count
  // Queued "/template" inputs: pi expands them beyond recognition, so while one is pending every unmatched user message is private
  // (over-marking, never leaking). One is dropped once it has been used and its run has ended, or after two ended runs unused.
  const templates: Array<{ used: boolean; ends: number }> = [];
  // ownKey: false marks a summary of TEE turns only; a marker without it counts as own-key.
  const isSummaryMarker = (e: SessionEntry) => e.type === "custom" && e.customType === BYO_SUMMARY_ENTRY && !(ownKeyOnly && (e.data as { ownKey?: boolean } | undefined)?.ownKey === false);
  const summaryIds = new Set(entries.filter(isSummaryMarker).map((e) => (e.data as { summaryId?: string } | undefined)?.summaryId));
  entries.forEach((e, i) => {
    if (e.type === "model_change") provider = e.provider;
    // The input marker is written for own-key and TEE messages alike; the model selected then says which.
    if (e.type === "custom" && e.customType === BYO_INPUT_ENTRY) {
      const data = (e.data as ByoInputData | undefined) ?? {};
      const typedFor = data.provider ?? provider; // /tree can leave a model selected that this branch never recorded
      const other = ownKeyOnly && isPrivateProvider(typedFor) && !isByoProvider(typedFor);
      inputs.push({ ...data, other });
      if (data.template && !other) templates.push({ used: false, ends: 0 });
    }
    // A branch summary made from private turns, and the marker that records it.
    if ((e.id !== undefined && summaryIds.has(e.id)) || isSummaryMarker(e)) out.add(i);
    const m = e.type === "message" ? e.message : undefined;
    if (!m) return;
    if (m.role === "user") {
      // Its own entry: the same text, or the same skill and args after pi expanded a /skill: message.
      const text = textParts(m.content);
      const hash = hashText(text);
      const skill = expandedSkill(text.trim());
      let at = inputs.findIndex((x) => x.hash === hash);
      if (at === -1 && skill) at = inputs.findIndex((x) => x.skill === skill.skill && x.args === skill.args);
      const other = at !== -1 && inputs[at]!.other === true;
      let viaTemplate = false;
      if (at === -1 && templates.length > 0) {
        viaTemplate = true;
        const t = templates.find((x) => !x.used) ?? templates[0]!;
        t.used = true;
      }
      if (at !== -1) {
        if (inputs[at]!.template && !other) {
          const k = templates.findIndex((x) => !x.used); // matched literally (an unknown /command, passed through as typed)
          if (k !== -1) templates.splice(k, 1);
        }
        inputs.splice(at, 1);
      }
      if (!other && (at !== -1 || viaTemplate || counts(provider))) out.add(i);
    }
    if (m.role === "assistant" && (m as { stopReason?: string }).stopReason !== "toolUse") {
      for (let k = templates.length - 1; k >= 0; k--) {
        const t = templates[k]!;
        t.ends++;
        if ((t.used && t.ends >= 1) || t.ends >= 2) templates.splice(k, 1);
      }
    }
    if (m.role === "assistant") {
      if (counts(m.provider)) {
        out.add(i);
        for (const j of pending) out.add(j);
      }
      pending = [];
    } else {
      pending.push(i);
    }
  });
  return out;
}

/**
 * True when the latest user message or the latest assistant reply in the branch (the pair the server keeps from a completion, see
 * apps/server/src/gravity.ts latestPair) is private. A free-pi completion sent then carries x-ad-context: none, so the server
 * neither keeps that pair for later ads nor uses it for inline ads.
 */
export function latestPairIsPrivate(entries: ReadonlyArray<SessionEntry>): boolean {
  const priv = privateMessageIndexes(entries);
  const seen = new Set<string>();
  for (let i = entries.length - 1; i >= 0 && seen.size < 2; i--) {
    const m = entries[i]!.type === "message" ? entries[i]!.message : undefined;
    if ((m?.role !== "user" && m?.role !== "assistant") || seen.has(m.role) || !textParts(m.content).trim()) continue;
    if (priv.has(i)) return true;
    seen.add(m.role);
  }
  return false;
}

/**
 * base64url JSON of the session's latest user message and latest assistant reply: text parts only (never tool calls,
 * tool results, thinking, or the system prompt). Undefined when there is nothing to send or the user has not consented.
 */
export function adContextHeader(deps: AdsDeps, ctx: ExtensionContext | undefined, prompt?: string): string | undefined {
  if (!deps.adContext) return AD_CONTEXT_OPT_OUT;
  if (!ctx) return undefined;
  try {
    if (deps.isPrivateChat?.(ctx)) return AD_CONTEXT_OPT_OUT;
    const out: { user?: string; assistant?: string } = {};
    const entries = ctx.sessionManager.getBranch() as unknown as SessionEntry[];
    // The new user message is not in the session yet when the hook fires, so the caller passes it in.
    if (prompt?.trim()) out.user = cut(deps.adContext.redact, prompt.trim());
    const priv = privateMessageIndexes(entries);
    for (let i = entries.length - 1; i >= 0 && !(out.user && out.assistant); i--) {
      if (priv.has(i)) continue;
      const m = entries[i]!.type === "message" ? entries[i]!.message : undefined;
      if ((m?.role !== "user" && m?.role !== "assistant") || out[m.role]) continue;
      const text = textParts(m.content).trim();
      // Redact before cutting, so a secret straddling the cut still matches.
      if (text) out[m.role] = cut(deps.adContext.redact, text);
    }
    // Nothing to send because everything recent was private: say so explicitly, or the server would fall back to the context it
    // remembered from an earlier completion.
    if (!out.user && !out.assistant) return priv.size > 0 ? AD_CONTEXT_OPT_OUT : undefined;
    // Bun rejects a request whose headers total over 16 KB (431). x-gravity-context can already be ~10.9 KB, so this header gets
    // what is left after 2.5 KB for every other header, at most 4 KB. Astral/CJK text is halved until it fits.
    const limit = Math.min(4096, 16 * 1024 - 2500 - (deps.getGravityContext?.()?.length ?? 0));
    if (limit < 600) return undefined;
    let encoded = Buffer.from(JSON.stringify(out)).toString("base64url");
    while (encoded.length > limit && (out.user || out.assistant)) {
      for (const k of ["user", "assistant"] as const) if (out[k]) out[k] = out[k]!.slice(0, Math.floor(out[k]!.length / 2));
      encoded = Buffer.from(JSON.stringify(out)).toString("base64url");
    }
    return encoded;
  } catch {
    return undefined;
  }
}

const IMP_TIMEOUT_MS = 3_000;

function isGravityImpUrl(raw: string | undefined): raw is string {
  if (!raw) return false;
  try {
    const u = new URL(raw);
    return u.protocol === "https:" && /(^|\.)trygravity\.(ai|com)$/.test(u.hostname);
  } catch {
    return false;
  }
}

/**
 * Fires Gravity's impression pixel from this machine (their requirement: the
 * impression is measured where the ad is shown). Plain GET with no free-pi
 * credentials. Fire-and-forget: never awaited, errors swallowed, so it cannot
 * delay a render. Returns true when the fire was ATTEMPTED (not whether it
 * succeeded): the caller then tells the server imp_fired, because a lost
 * impression is acceptable but a double count at Gravity is not. False when
 * there was nothing to fire (own ad, no imp_url, non-Gravity host) or stdout is not a TTY.
 */
export function fireGravityImpression(deps: AdsDeps, ad: AdNextResponse): boolean {
  if (ad.source !== "gravity" || !isGravityImpUrl(ad.imp_url)) return false;
  if (!(deps.isTTY?.() ?? process.stdout.isTTY === true)) return false; // Gravity: skip pipes, scripts and CI
  try {
    void Promise.resolve((deps.fetchImpl ?? fetch)(ad.imp_url, { method: "GET", signal: AbortSignal.timeout(IMP_TIMEOUT_MS) })).catch(() => {});
  } catch {
    // synchronous failure still counts as attempted
  }
  return true;
}

// Short enough that a retry after a dropped connection lands while the server still holds the turn's completion (ADS_TURN_WAIT_MS, 1.5 s).
const AD_RETRY_DELAY_MS = 500;

/** Outcome of GET /ads/next: an ad, an authoritative no-fill (204), or a failed request. */
export type AdNextResult = { kind: "ad"; ad: AdNextResponse } | { kind: "no-fill" } | { kind: "error" };

/**
 * GET /ads/next?slot=<slot>, keeping "no ad available" (204) apart from a failed fetch (#27). Never throws.
 * The server refuses a turn whose /ads/next never arrived, so a request that got no answer (network error, timeout, 5xx) is sent once
 * more while `mayRetry` says the same turn is still current. Only the returned ad is ever rendered and confirmed, so a retry cannot
 * count two impressions.
 */
export async function fetchAdNextResult(deps: AdsDeps, slot: AdSlot, trigger?: AdTrigger, ctx?: ExtensionContext, prompt?: string, noContext = false, o: { mayRetry?: () => boolean } = {}): Promise<AdNextResult> {
  // noContext: the turn started on the user's own key, so no conversation text may be sent, whatever the consent says.
  const pair = noContext ? AD_CONTEXT_OPT_OUT : adContextHeader(deps, ctx, prompt);
  const headers = { ...(trigger ? { "x-ad-trigger": trigger } : {}), ...(pair ? { [AD_CONTEXT_HEADER]: pair } : {}) };
  const ask = () => authedFetch(deps, `/ads/next?slot=${slot}`, { headers }).catch(() => undefined);
  let res = await ask();
  if ((!res || res.status >= 500) && o.mayRetry?.()) {
    await new Promise((r) => setTimeout(r, AD_RETRY_DELAY_MS));
    if (o.mayRetry()) res = await ask();
  }
  if (!res) return { kind: "error" };
  if (res.status === 204) return { kind: "no-fill" };
  if (!res.ok) return { kind: "error" };
  const ad = (await res.json().catch(() => undefined)) as AdNextResponse | undefined;
  return ad ? { kind: "ad", ad } : { kind: "error" };
}

/**
 * GET /ads/next?slot=<slot>. 204 (no active ad) and any failure both resolve to undefined.
 * Thin wrapper over {@link fetchAdNextResult} for callers that only need the ad.
 */
export async function fetchAdNext(deps: AdsDeps, slot: AdSlot, trigger?: AdTrigger, ctx?: ExtensionContext, prompt?: string, noContext = false, o: { mayRetry?: () => boolean } = {}): Promise<AdNextResponse | undefined> {
  const result = await fetchAdNextResult(deps, slot, trigger, ctx, prompt, noContext, o);
  return result.kind === "ad" ? result.ad : undefined;
}

/** POST /ads/impression. Best-effort tracking — failures are swallowed. Resolves true when the server accepted it. */
export async function postImpression(deps: AdsDeps, adId: string, clickToken: string, impFired = false): Promise<boolean> {
  try {
    const res = await authedFetch(deps, "/ads/impression", {
      method: "POST",
      body: JSON.stringify({ ad_id: adId, click_token: clickToken, ...(impFired ? { imp_fired: true } : {}) }),
    });
    return res.ok;
  } catch {
    // best-effort; never block chat on tracking failure
    return false;
  }
}

/** GET /me. Any failure resolves to undefined so the meter widget clears instead of showing stale data. */
export async function fetchMe(deps: AdsDeps): Promise<MeResponse | undefined> {
  try {
    const res = await authedFetch(deps, "/me");
    if (!res.ok) return undefined;
    const me = (await res.json()) as MeResponse;
    try {
      deps.onMe?.(me);
    } catch {
      // cache update must never break the meter
    }
    return me;
  } catch {
    return undefined;
  }
}
