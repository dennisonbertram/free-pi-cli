import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { parseReferralCode, parseSignupSrc } from "@freepi/shared";

/** First-touch ?ref= / ?src= captured on the guest session, carried into GitHub signup. */
export interface Attribution {
  signup_src?: string;
  referral_code?: string;
}

export function getAttributionPath(agentDir: string): string {
  return `${agentDir}/attribution.json`;
}

export async function loadAttribution(path: string): Promise<Attribution> {
  try {
    const raw = await readFile(path, "utf8");
    const parsed = JSON.parse(raw) as Partial<Attribution>;
    return {
      signup_src: parseSignupSrc(parsed.signup_src),
      referral_code: parseReferralCode(parsed.referral_code),
    };
  } catch {
    return {};
  }
}

export async function saveAttribution(path: string, attribution: Attribution): Promise<void> {
  const next: Attribution = {
    signup_src: parseSignupSrc(attribution.signup_src),
    referral_code: parseReferralCode(attribution.referral_code),
  };
  if (!next.signup_src && !next.referral_code) return;
  await mkdir(dirname(path), { recursive: true });
  const existing = await loadAttribution(path);
  // First-touch: do not overwrite a value already stored.
  const merged: Attribution = {
    signup_src: existing.signup_src ?? next.signup_src,
    referral_code: existing.referral_code ?? next.referral_code,
  };
  await writeFile(path, JSON.stringify(merged), { mode: 0o600 });
}

export async function clearAttribution(path: string): Promise<void> {
  await rm(path, { force: true });
}

export function mergeAttribution(a: Attribution, b: Attribution): Attribution {
  return {
    signup_src: a.signup_src ?? b.signup_src,
    referral_code: a.referral_code ?? b.referral_code,
  };
}
