// Install-command rewrite and referral link/line helpers. A leaf file (no
// barrel import) so the web app can pull it in through the narrow
// "@freepi/shared/install-command" subpath. Mirrored to the public CLI repo.
import { parseReferralCode } from "./referral-code";
import { parseSignupSrc } from "./signup-src";

/** Where `?ref=<code>` lands. The code is only ever shown inside the CLI. */
export const REFERRAL_LANDING_URL = "https://freepi.ai/";

export function referralShareUrl(code: string): string {
  return `${REFERRAL_LANDING_URL}?ref=${encodeURIComponent(code)}`;
}

/** "Invite a friend: you both get +5k credits/day for 30 days." */
export function referralShareLine(creditsPerDay: number, days: number): string {
  const k = creditsPerDay / 1000;
  const amount = Number.isInteger(k) ? `${k}k` : creditsPerDay.toLocaleString("en-US");
  return `Invite a friend: you both get +${amount} credits/day for ${days} days.`;
}

/** `npx -y free-pi-cli@latest` plus optional `--ref` / `--src`, in that order. Invalid values are dropped. */
export function installCommand(opts: { ref?: string | null; src?: string | null } = {}): string {
  const parts = ["npx -y free-pi-cli@latest"];
  const ref = parseReferralCode(opts.ref);
  const src = parseSignupSrc(opts.src);
  if (ref) parts.push("--ref", ref);
  if (src) parts.push("--src", src);
  return parts.join(" ");
}

/**
 * The valid `?ref=` / `?src=` values in a URL query string; anything invalid is left out.
 * `?utm_source=` stands in for `?src=` so standard campaign links are counted without extra work.
 */
export function parseAttribution(search: string): { ref?: string; src?: string } {
  const params = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  return { ref: parseReferralCode(params.get("ref")), src: parseSignupSrc(params.get("src")) ?? parseSignupSrc(params.get("utm_source")) };
}

/** Homepage rewrite from a URL query string; `?ref=` and `?src=` work alone or together. */
export function installCommandFromSearch(search: string): string {
  return installCommand(parseAttribution(search));
}
