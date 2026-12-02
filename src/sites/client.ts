// Shared helpers for FreePi Sites in the CLI: the feature probe, authenticated calls to the
// server's /sites routes, and short error text. Never throws; page content and visitor data are
// never logged. Every URL shown to the user comes from a server response.
import type { SitesApiError, SitesConfigResponse, SitesLimits } from "@freepi/shared/sites";
import { SitesLimitsSchema } from "@freepi/shared/sites";
import { friendlyStatus, friendlyThrown } from "../friendly-error";

export interface SitesClientOptions {
  apiBase: string;
  /** Reads the current JWT from the cli's credential store. May be async. */
  getToken: () => string | Promise<string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export const SITES_DISABLED_TEXT = "FreePi Sites is not enabled on this server yet.";

const PROBE_TTL_MS = 60_000;
const probeCache = new Map<string, { at: number; config: { limits: SitesLimits } | null }>();
export function resetSitesProbeCache(): void { probeCache.clear(); }

/** Drop the cached probe for one server, e.g. after it answered sites_disabled despite a positive probe. */
export function invalidateSitesProbe(apiBase: string): void { probeCache.delete(apiBase); }

/** Strip control characters from server or visitor text before it reaches the terminal or the model. */
export const cleanText = (t: string) => t.replace(/[\x00-\x1f\x7f-\x9f]/g, "");

/** A URL from the server for display: http(s), printable ASCII only. */
export function safeUrl(u: unknown): string | undefined {
  return typeof u === "string" && /^https?:\/\/[\x21-\x7e]+$/.test(u) ? u : undefined;
}

const timeout = (opts: SitesClientOptions, signal?: AbortSignal) => {
  const t = AbortSignal.timeout(opts.timeoutMs ?? 30_000);
  return signal ? AbortSignal.any([signal, t]) : t;
};

/** GET /sites/config, cached briefly per process. Null means Sites is off (404, error, bad body, enabled:false). */
export async function probeSites(opts: SitesClientOptions, signal?: AbortSignal): Promise<{ limits: SitesLimits } | null> {
  const hit = probeCache.get(opts.apiBase);
  if (hit && Date.now() - hit.at < PROBE_TTL_MS) return hit.config;
  let config: { limits: SitesLimits } | null = null;
  try {
    const res = await (opts.fetchImpl ?? fetch)(`${opts.apiBase}/sites/config`, { signal: timeout({ ...opts, timeoutMs: opts.timeoutMs ?? 5_000 }, signal) });
    if (res.ok) {
      const body = (await res.json()) as SitesConfigResponse;
      if (body && typeof body === "object" && body.enabled === true) {
        const limits = SitesLimitsSchema.safeParse(body.limits ?? {});
        if (limits.success) config = { limits: limits.data };
      }
    }
  } catch { config = null; }
  probeCache.set(opts.apiBase, { at: Date.now(), config });
  return config;
}

export type SitesCall<T> = { ok: true; data: T } | { ok: false; status: number; code?: string; suggestion?: string; text: string };

/** Authenticated call to a /sites route. Errors come back as short text. */
export async function sitesCall<T>(opts: SitesClientOptions, method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<SitesCall<T>> {
  try {
    const token = await opts.getToken();
    const res = await (opts.fetchImpl ?? fetch)(`${opts.apiBase}${path}`, {
      method,
      headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "Content-Type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      redirect: "error",
      signal: timeout(opts, signal),
    });
    if (res.ok) return { ok: true, data: (await res.json()) as T };
    let err: Partial<SitesApiError> = {};
    try { err = (await res.json()) as Partial<SitesApiError>; } catch { /* body is optional */ }
    const code = typeof err.error === "string" ? err.error : undefined;
    const suggestion = typeof err.suggestion === "string" ? cleanText(err.suggestion).slice(0, 40) : undefined;
    return { ok: false, status: res.status, code, suggestion, text: formatSitesError(res.status, err) };
  } catch (e) {
    return { ok: false, status: 0, text: friendlyThrown(e) };
  }
}

export function formatSitesError(status: number, err: Partial<SitesApiError>): string {
  if (err.error === "sites_disabled") return SITES_DISABLED_TEXT;
  if (status === 401) return friendlyStatus(401, "model");
  const message = typeof err.message === "string" ? cleanText(err.message).trim().slice(0, 300) : "";
  const base = message || friendlyStatus(status, "model");
  const hint = typeof err.suggestion === "string" && err.suggestion ? ` Suggested name: ${cleanText(err.suggestion).slice(0, 40)}` : "";
  return `${base}${hint}`;
}
