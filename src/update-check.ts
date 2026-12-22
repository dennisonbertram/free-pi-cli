// Startup version check. Offline-safe by construction (R4) — every
// failure mode (throw, non-200, malformed JSON, non-semver, timeout) falls
// through to an `{ action: "ok", failed: true }` result, never to a block. Uses the one shared `compareVersions` (@freepi/shared) — no second
// copy of the semver logic here.
import { ClientVersionResponseSchema, compareVersions, type ChangelogEntry } from "@freepi/shared";
import { COST_EXP_HEADER, type CostArm } from "./cost-experiment";
import { EXACT_SEMVER } from "./npm-cli";

export interface ClientVersionCheck {
  action: "block" | "notice" | "ok";
  latest?: string;
  /** The server's minimum version; set on "block" so the update message can name it. */
  min?: string;
  /** Server-reported active model to display (see /client-version). Display text, not an id. */
  model?: string;
  /** Catalog id of the server's default model; `model` is only its label. */
  defaultModel?: string;
  /** The selectable model catalog (id = request model, name = label). */
  models?: Array<{ id: string; name: string; section?: string; display_name?: string; access?: "free_unlimited" | "free" | "premium_only"; usage_x?: string | null; unavailable?: boolean; healthy?: boolean; vision?: boolean; checkpoint?: string; tier?: "regular" | "premium"; input_credits_per_mtok?: number; output_credits_per_mtok?: number }>;
  /** Optional one-line startup notice (e.g. a trial data-handling disclosure). */
  notice?: string;
  /** Server-chosen Fusion planner/executor catalog ids. */
  fusion?: { planner: string; executor: string };
  /** Sticky A/B assignments from /client-version (absent on old servers). */
  experiments?: Record<string, { variant: "control" | "treatment"; recent_hours?: number }>;
  /** Cost A/B arm for this user (absent on old servers, signed out, or experiment off). */
  costArm?: CostArm;
  /** Recent release highlights from /client-version (versions <= latest). */
  whatsNew?: ChangelogEntry[];
  /** True when the check itself failed (timeout, network error, non-200, bad body); the result is a plain "ok" then. */
  failed?: true;
}

export async function checkClientVersion(
  baseUrl: string,
  cliVersion: string,
  fetchImpl: typeof fetch = fetch,
  jwt?: string | null,
  timeoutMs = 3_000,
): Promise<ClientVersionCheck> {
  try {
    const res = await fetchImpl(new URL("/client-version", baseUrl), {
      signal: AbortSignal.timeout(timeoutMs),
      headers: jwt ? { authorization: `Bearer ${jwt}`, [COST_EXP_HEADER]: "1" } : undefined,
      // Carries the stored JWT when one exists — never forward it across a redirect.
      redirect: "error",
    });
    if (!res.ok) return { action: "ok", failed: true };
    const parsed = ClientVersionResponseSchema.safeParse(await res.json());
    if (!parsed.success) return { action: "ok", failed: true };
    const { min, latest, model, default_model, models, notice, fusion, experiments, cost_experiment, whats_new } = parsed.data;
    // Only attach model/models/notice when present, so a plain {min,latest}
    // response still returns exactly {action,...} (keeps the shape minimal).
    const extra: {
      model?: string;
      defaultModel?: string;
      models?: Array<{ id: string; name: string; section?: string; display_name?: string; access?: "free_unlimited" | "free" | "premium_only"; usage_x?: string | null; unavailable?: boolean; healthy?: boolean; vision?: boolean; checkpoint?: string; tier?: "regular" | "premium"; input_credits_per_mtok?: number; output_credits_per_mtok?: number }>;
      notice?: string;
      fusion?: { planner: string; executor: string };
      experiments?: Record<string, { variant: "control" | "treatment"; recent_hours?: number }>;
      costArm?: CostArm;
      whatsNew?: ChangelogEntry[];
    } = {};
    if (model !== undefined) extra.model = model;
    if (default_model !== undefined) extra.defaultModel = default_model;
    if (models !== undefined) extra.models = models;
    if (notice !== undefined) extra.notice = notice;
    if (fusion !== undefined) extra.fusion = fusion;
    if (cost_experiment !== undefined) extra.costArm = cost_experiment.arm;
    if (experiments !== undefined) extra.experiments = experiments as ClientVersionCheck["experiments"];
    if (whats_new !== undefined && whats_new.length > 0) extra.whatsNew = whats_new;

    if (compareVersions(cliVersion, min) === -1) return { action: "block", latest, min, ...extra };
    if (compareVersions(cliVersion, latest) === -1) return { action: "notice", latest, ...extra };
    return { action: "ok", ...extra };
  } catch {
    return { action: "ok", failed: true };
  }
}

/**
 * Fresh `latest` from GET /client-version. Startup `checkClientVersion` omits
 * `latest` on `ok`, and a mid-session 426 needs the version the server
 * requires *now*, not the one from process start.
 */
export async function fetchExactLatestVersion(
  baseUrl: string,
  jwt: string,
  fetchImpl: typeof fetch = fetch,
): Promise<string | undefined> {
  try {
    const res = await fetchImpl(new URL("/client-version", baseUrl), {
      signal: AbortSignal.timeout(3_000),
      headers: { authorization: `Bearer ${jwt}` },
      redirect: "error",
    });
    if (!res.ok) return undefined;
    const parsed = ClientVersionResponseSchema.safeParse(await res.json());
    if (!parsed.success) return undefined;
    return EXACT_SEMVER.test(parsed.data.latest) ? parsed.data.latest : undefined;
  } catch {
    return undefined;
  }
}
