// Campaign/channel attribution for first-time signups. Compatible with
// the sign-up tracking work (`command_used` / `signup_src`) and the referral work:
// the landing page carries `?src=<channel>`; the CLI forwards it as `--src`
// (or FREEPI_SRC) on the guest start and later GitHub consent. Stored
// first-touch — never overwritten on later logins.

/** Max length of a signup_src value (column, query param, and CLI flag). */
export const SIGNUP_SRC_MAX = 64;

/**
 * Allowed signup_src values: start with alphanumeric, then alphanumeric,
 * underscore, or hyphen. Rejects spaces, slashes, and URLs so a pasted
 * tracking string cannot bloat the users table.
 */
export const SIGNUP_SRC_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

/** Returns a sanitized src, or undefined when the input is missing/invalid. */
export function parseSignupSrc(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > SIGNUP_SRC_MAX) return undefined;
  return SIGNUP_SRC_PATTERN.test(trimmed) ? trimmed : undefined;
}

/** Share-link attribution for the 2026 year-in-Freepi card (`?src=year_recap`). */
export const SIGNUP_SRC_YEAR_RECAP = "year_recap";

/** The CLI's "How did you find free-pi?" answers: the only values POST /me/signup-src accepts. */
export const ASKED_SIGNUP_SRCS = ["asked-youtube", "asked-search", "asked-x", "asked-reddit", "asked-friend", "asked-other"] as const;

/** A signup_src without a trailing ad-click token (`<tag>_<10 base36 characters>`): the part analytics may see. */
export function baseSignupSrc(src: string): string {
  return /^(.+)_[a-z0-9]{10}$/.exec(src)?.[1] ?? src;
}

/** Product surfaces where a Freepi account can be created, decoupled from acquisition channel (`signup_src`). */
export const SIGNUP_SURFACES = ["cli", "bots", "web", "desktop", "handoff", "sites", "workspace"] as const;
export type SignupSurface = (typeof SIGNUP_SURFACES)[number];

/** Returns a valid SignupSurface, or undefined when the input is missing/unknown. */
export function parseSignupSurface(raw: unknown): SignupSurface | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim().toLowerCase();
  return (SIGNUP_SURFACES as readonly string[]).includes(trimmed) ? (trimmed as SignupSurface) : undefined;
}
