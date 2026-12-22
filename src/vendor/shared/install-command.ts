// Install-command rewrite and referral link/line helpers. A leaf file (no
// barrel import) so the web app can pull it in through the narrow
// "@freepi/shared/install-command" subpath. Mirrored to the public CLI repo.
import { parseReferralCode } from "./referral-code";
import { parseSignupSrc, SIGNUP_SRC_MAX } from "./signup-src";
import { parseStcSrc } from "./send-to-computer";

/** Where `?ref=<code>` lands. The code is only ever shown inside the CLI. */
export const REFERRAL_LANDING_URL = "https://freepi.ai/";

export function referralShareUrl(code: string): string {
  return `${REFERRAL_LANDING_URL}?ref=${encodeURIComponent(code)}`;
}

/** Year-recap share landing. Invite attribution uses the same `?ref=` as other shares, plus `?src=year_recap`. */
export const YEAR_RECAP_LANDING_URL = "https://www.freepi.ai/";
export const YEAR_RECAP_SRC = "year_recap";

export function yearRecapInviteUrl(code: string): string {
  const ref = parseReferralCode(code);
  const url = new URL(YEAR_RECAP_LANDING_URL);
  if (ref) url.searchParams.set("ref", ref);
  url.searchParams.set("src", YEAR_RECAP_SRC);
  return url.toString();
}

/** "Invite a friend: you both get +5k credits/day for 30 days." */
export function referralShareLine(creditsPerDay: number, days: number): string {
  const k = creditsPerDay / 1000;
  const amount = Number.isInteger(k) ? `${k}k` : creditsPerDay.toLocaleString("en-US");
  return `Invite a friend: you both get +${amount} credits/day for ${days} days.`;
}

/** Catalog ids a landing URL may preselect with `?model=` (the CLI's `--model`, 0.6.33+). Exact match only: nothing else reaches the command. */
export const INSTALL_MODEL_IDS: readonly string[] = ["savant-1.4"];

export function parseInstallModel(v: string | null | undefined): string | undefined {
  return v && INSTALL_MODEL_IDS.includes(v) ? v : undefined;
}

/** `npx -y free-pi-cli@latest` plus optional `--ref` / `--src` / `--model`, in that order. Invalid values are dropped. */
export function installCommand(opts: { ref?: string | null; src?: string | null; model?: string | null } = {}): string {
  const parts = ["npx -y free-pi-cli@latest"];
  const ref = parseReferralCode(opts.ref);
  const src = parseSignupSrc(opts.src);
  const model = parseInstallModel(opts.model);
  if (ref) parts.push("--ref", ref);
  if (src) parts.push("--src", src);
  if (model) parts.push("--model", model);
  return parts.join(" ");
}

const UTM_CAMPAIGN_SAFE = /^[a-zA-Z0-9][a-zA-Z0-9_-]*$/;

/** Combines valid `utm_source` and optional `utm_campaign` into a single `signup_src` within `SIGNUP_SRC_MAX`. */
function parseUtmSrc(rawSource: string | null, rawCampaign: string | null): string | undefined {
  const source = parseSignupSrc(rawSource);
  if (!source) return undefined;
  const campaign = typeof rawCampaign === "string" ? rawCampaign.trim() : "";
  if (!campaign || !UTM_CAMPAIGN_SAFE.test(campaign)) return source;
  if (source.length >= SIGNUP_SRC_MAX - 1) return source;
  const combined = `${source}-${campaign}`.toLowerCase().slice(0, SIGNUP_SRC_MAX);
  return parseSignupSrc(combined) ?? source;
}

/**
 * The valid `?ref=` / `?src=` / `?stc=` / `?model=` values in a URL query string; anything invalid is left out.
 * `?utm_source=` (plus optional `?utm_campaign=`) stands in for `?src=` so standard campaign links are counted without extra work.
 * `?stc=<8 hex>` becomes `src=stc_<code>` (not `--ref`) so a share never looks like an invite.
 */
export function parseAttribution(search: string): { ref?: string; src?: string; model?: string } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return {
    ref: parseReferralCode(params.get("ref")),
    src: parseSignupSrc(params.get("src")) ?? parseUtmSrc(params.get("utm_source"), params.get("utm_campaign")) ?? parseStcSrc(params.get("stc")),
    model: parseInstallModel(params.get("model")),
  };
}

/** Homepage rewrite from a URL query string; `?ref=`, `?src=` and `?model=` work alone or together. */
export function installCommandFromSearch(search: string): string {
  return installCommand(parseAttribution(search));
}
