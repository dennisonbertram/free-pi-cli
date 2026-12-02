// Credit tiers display strings. Display only: credits and premium credits as whole
// numbers; no money reaches this file. The server sends the numbers; the strings below are owner-approved (2026-11-04).
import { formatRefillEt, formatRefillLocal } from "./credits";

const n = (v: number): string => v.toLocaleString("en-US");
const day = (iso: string, timeZone?: string): string =>
  new Intl.DateTimeFormat("en-US", { month: "short", day: "numeric", ...(timeZone ? { timeZone } : {}) }).format(new Date(iso));
const valid = (d?: Date): d is Date => !!d && !Number.isNaN(d.getTime());

/** Footer: "12,400 credits · resets 8:00 PM PDT   8,000 premium credits (5,000 expire Nov 16)". */
export function formatTieredFooter(i: {
  remaining: number;
  /** Unspent regular wallet credit (referral rewards): counted with the daily credits so it never disappears from view. */
  regularWallet?: number;
  premium: number;
  expiring?: number;
  expiresAt?: string;
  refillAt?: Date;
  timeZone?: string;
}): string {
  const total = i.remaining + (i.regularWallet ?? 0);
  const left = valid(i.refillAt) ? `${n(total)} credits · resets ${formatRefillLocal(i.refillAt, i.timeZone)}` : `${n(total)} credits`;
  let prem = `${n(i.premium)} premium credits`;
  if (i.expiring && i.expiring > 0 && i.expiresAt) {
    const when = day(i.expiresAt, i.timeZone);
    prem += i.expiring >= i.premium ? ` (expire ${when})` : ` (${n(i.expiring)} expire ${when})`;
  }
  return `${left}   ${prem}`;
}

/** /usage: the credits line and the premium credits line. */
export function formatTieredUsageLines(i: {
  remaining: number;
  regularWallet?: number;
  allowance: number;
  refillAt: Date;
  premium: number;
  bought: number;
  gifted: number;
  expiring?: number;
  expiresAt?: string;
  timeZone?: string;
}): string[] {
  const credits = `credits: ${n(i.remaining)} / ${n(i.allowance)} left today · refills ${formatRefillEt(i.refillAt, i.timeZone ?? "America/New_York")}`;
  let premium = `premium credits: ${n(i.premium)} (bought ${n(i.bought)} · gifted ${n(i.gifted)})`;
  if (i.expiring && i.expiring > 0 && i.expiresAt) {
    const tz = i.timeZone ?? "America/New_York";
    const when = day(i.expiresAt, tz);
    premium =
      i.expiring >= i.premium
        ? `premium credits: ${n(i.premium)} (all expire ${when} at ${formatRefillEt(new Date(i.expiresAt), tz)})`
        : `premium credits: ${n(i.premium)} (${n(i.expiring)} expire ${when})`;
  }
  // Referral credit is regular credit that does not reset: its own line, only when there is some.
  return [credits, premium, ...(i.regularWallet && i.regularWallet > 0 ? [`referral credits: ${n(i.regularWallet)}`] : [])];
}

/** The status line shown above the /model picker. `getLine` is the server's "how to get premium credits" text. */
export function formatTieredModelStatus(i: { remaining: number; regularWallet?: number; premium: number; getLine?: string }): string {
  const head = `${n(i.remaining + (i.regularWallet ?? 0))} credits · ${n(i.premium)} premium credits`;
  return i.getLine ? `${head}\nGet premium credits: ${i.getLine}` : head;
}

const etDate = (d: Date, timeZone: string): string => new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(d);

/** "5,000 premium credits expire today at 8:00 PM ET" when some expire later today (same calendar date in ET); otherwise undefined. */
export function premiumExpiryWarning(i: { expiring: number; expiresAt: string; now: Date; timeZone?: string }): string | undefined {
  if (!(i.expiring > 0)) return undefined;
  const tz = i.timeZone ?? "America/New_York";
  const at = new Date(i.expiresAt);
  if (!(at.getTime() > i.now.getTime()) || etDate(at, tz) !== etDate(i.now, tz)) return undefined;
  return `${n(i.expiring)} premium credits expire today at ${formatRefillEt(at, tz)}`;
}
