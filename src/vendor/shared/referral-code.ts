// Referral-code sanitizer only. Compatible with the referral work's
// `parseReferralCode` contract so a `?ref=` / `--ref` value captured on a
// guest session can be forwarded onto GitHub signup attribution. Bonus
// grants stay GitHub-only and live elsewhere — this file does not award them.

/** Max length of a referral code (column, query param, CLI flag). */
export const REFERRAL_CODE_MAX = 32;

/**
 * Personal and ambassador codes: start with alphanumeric, then alphanumeric,
 * underscore, or hyphen. 4–32 chars. Stored lowercase.
 */
export const REFERRAL_CODE_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{3,31}$/;

/** Returns a lowercase sanitized code, or undefined when missing/invalid. */
export function parseReferralCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > REFERRAL_CODE_MAX) return undefined;
  return REFERRAL_CODE_PATTERN.test(trimmed) ? trimmed.toLowerCase() : undefined;
}
