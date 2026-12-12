// Phone-only "send the install command to my computer" helpers. Leaf file so
// the website can import it through "@freepi/shared/send-to-computer". Do not
// import install-command.ts: that file imports this one for `?stc=` parsing.

/** 8 lowercase hex chars. Deterministic from the visitor cookie on the server. */
export const STC_CODE_RE = /^[a-f0-9]{8}$/;

/** `stc_<8 hex>` as stored on users.signup_src and passed as `--src`. */
export const STC_SRC_RE = /^stc_[a-f0-9]{8}$/;

export function parseStcCode(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const t = raw.trim().toLowerCase();
  return STC_CODE_RE.test(t) ? t : undefined;
}

export function stcSignupSrc(code: string): string {
  return `stc_${code}`;
}

/** `?stc=<code>` → a valid signup_src, or undefined. */
export function parseStcSrc(raw: unknown): string | undefined {
  const code = parseStcCode(raw);
  return code ? stcSignupSrc(code) : undefined;
}

export function parseStcCodeFromSrc(src: string | undefined): string | undefined {
  if (!src || !STC_SRC_RE.test(src)) return undefined;
  return src.slice(4);
}

/** Tablets are never enrolled, even when the UA also says Mobile. */
export function isTabletUserAgent(ua: string): boolean {
  return /iPad|Tablet|PlayBook|Silk|Kindle/i.test(ua);
}

/**
 * Phone UA only. iPad / Android tablets are out. Desktop Chrome/Safari/Firefox
 * never match. `Android` without `Mobile` is a tablet.
 */
export function isPhoneUserAgent(ua: string): boolean {
  if (!ua || isTabletUserAgent(ua)) return false;
  if (/iPhone|iPod/i.test(ua)) return true;
  if (/Android/i.test(ua) && /Mobile/i.test(ua)) return true;
  if (/Windows Phone|IEMobile|BlackBerry|BB10|Opera Mini|webOS/i.test(ua)) return true;
  return false;
}

/** Viewport width in CSS pixels. Unset means "unknown" (server may still enroll on UA). */
export function isPhoneViewport(width: number): boolean {
  return Number.isFinite(width) && width > 0 && width <= 768;
}

/** Desktop OS UA (Mac / Windows / Linux desktop / ChromeOS). Never enrolled. */
export function isDesktopUserAgent(ua: string): boolean {
  if (isPhoneUserAgent(ua) || isTabletUserAgent(ua)) return false;
  return /Macintosh|Windows NT|X11|CrOS/i.test(ua);
}

/**
 * Phone visitor: a phone UA (or Client Hint `mobile=true` without a desktop UA)
 * and, when a viewport is supplied, a phone-sized width. Desktop UA never
 * enrolls, even at 375px or with `Sec-CH-UA-Mobile=?1`.
 */
export function isPhoneVisitor(opts: { ua: string; viewportWidth?: number; mobileHint?: boolean }): boolean {
  if (isTabletUserAgent(opts.ua) || isDesktopUserAgent(opts.ua)) return false;
  const uaPhone = isPhoneUserAgent(opts.ua);
  if (!uaPhone && opts.mobileHint !== true) return false;
  if (opts.viewportWidth !== undefined && !isPhoneViewport(opts.viewportWidth)) return false;
  return true;
}

/** Hosts allowed in a Freepi-branded share/email link. Anything else becomes this origin. */
export const STC_SHARE_ORIGIN = "https://freepi.ai";
const STC_SHARE_HOSTS = new Set(["freepi.ai", "www.freepi.ai"]);

/** Drop a caller-supplied origin unless it is a first-party Freepi https host. */
export function stcShareOrigin(raw: unknown): string {
  if (typeof raw !== "string") return STC_SHARE_ORIGIN;
  try {
    const u = new URL(raw);
    if (u.protocol === "https:" && STC_SHARE_HOSTS.has(u.hostname.toLowerCase())) return u.origin;
  } catch {
    // ignore
  }
  return STC_SHARE_ORIGIN;
}

export function stcShareUrl(origin: string, code: string): string {
  return `${stcShareOrigin(origin)}/?stc=${encodeURIComponent(code)}`;
}

/** Install command tagged so CLI sign-in stores first-touch `signup_src`. */
export function stcInstallCommand(code: string): string {
  return `npx -y free-pi-cli@latest --src ${stcSignupSrc(code)}`;
}

export function stcShareText(code: string, origin: string): string {
  return `${stcInstallCommand(code)}\n\n${stcShareUrl(origin, code)}`;
}

export const STC_SHARE_TITLE = "Run Freepi on your computer";

export const STC_BUTTON_LABEL = "Send this to my computer";
export const STC_COPIED_LABEL = "Copied. Paste it on your computer.";
export const STC_EMAIL_LABEL = "Email me the link";
export const STC_EMAIL_SENT_LABEL = "Sent. Check your inbox.";
export const STC_EMAIL_PLACEHOLDER = "you@example.com";
export const STC_EMAIL_HELP = "We'll send one email with the command. Nothing else.";
