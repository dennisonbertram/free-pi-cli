import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export const FINISH_SIGNIN_LINE = "one step to finish signing in";

export interface PendingLogin {
  session_id: string;
  user_code: string;
  verification_uri: string;
  expires_at: number;
}

export function pendingLoginPath(credentialsPath: string): string {
  return join(dirname(credentialsPath), "pending-login.json");
}

export async function loadPendingLogin(credentialsPath: string, now: number = Date.now()): Promise<PendingLogin | null> {
  try {
    const raw = await readFile(pendingLoginPath(credentialsPath), "utf8");
    const parsed = JSON.parse(raw) as Partial<PendingLogin>;
    if (
      typeof parsed.session_id !== "string" ||
      typeof parsed.user_code !== "string" ||
      typeof parsed.verification_uri !== "string" ||
      typeof parsed.expires_at !== "number" ||
      parsed.expires_at <= now
    ) {
      return null;
    }
    return {
      session_id: parsed.session_id,
      user_code: parsed.user_code,
      verification_uri: parsed.verification_uri,
      expires_at: parsed.expires_at,
    };
  } catch {
    return null;
  }
}

export async function savePendingLogin(credentialsPath: string, pending: PendingLogin): Promise<void> {
  const path = pendingLoginPath(credentialsPath);
  await mkdir(dirname(path), { recursive: true });
  await writeFile(path, JSON.stringify(pending), { mode: 0o600 });
}

export async function clearPendingLogin(credentialsPath: string): Promise<void> {
  await rm(pendingLoginPath(credentialsPath), { force: true });
}

export function pendingLoginLine(pending: PendingLogin, now: number = Date.now()): string | null {
  if (pending.expires_at <= now) return null;
  return FINISH_SIGNIN_LINE;
}
