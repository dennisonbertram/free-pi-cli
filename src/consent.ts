import { mkdir, readFile, writeFile } from "node:fs/promises";

export const CONSENT_TEXT = `
Freepi is free. In exchange, we show you ads and may train on your data.
By using Freepi, you consent to our Terms of Service and Privacy Policy. If you don't, don't use it.
You must be at least 13 in the US, 16 in the EEA/UK, or 18 elsewhere.
Terms: https://freepi.ai/terms   Privacy: https://freepi.ai/privacy
`.trim();

export const CONSENT_VERSION = "4";

/**
 * Shown instead of the consent screen when stdin is not a TTY. Consent is a
 * deliberate, interactive act (it covers ads AND training on sessions), so a
 * non-interactive run cannot accept it — and must not hang waiting for an
 * answer that piped/CI stdin will never deliver.
 */
export const NON_INTERACTIVE_CONSENT_TEXT =
  "Freepi first-run consent needs an interactive terminal (stdin is not a TTY). " +
  "Run `npx -y free-pi-cli@latest` in a terminal once to review and accept; " +
  "after that, non-interactive runs work.";

export const CONSENT_PROMPT = "Accept? [y/N] ";

export function parseConsentAnswer(answer: string): boolean {
  return /^\s*y(es)?\s*$/i.test(answer);
}

/** Consent screen for an already-signed-in user: the same text, plus what declining does. */
export const REPROMPT_CONSENT_TEXT = `${CONSENT_TEXT}\nIf you decline, Freepi exits and asks again next time.`;

const receiptPath = (agentDir: string) => `${agentDir}/consent.json`;

/** Local proof that this device's user accepted a consent version: written whenever the consent screen is accepted. */
export async function saveConsentReceipt(agentDir: string, version = CONSENT_VERSION): Promise<void> {
  await mkdir(agentDir, { recursive: true });
  await writeFile(receiptPath(agentDir), JSON.stringify({ version, accepted_at: new Date().toISOString() }), { mode: 0o600 });
}

/** True only when the local receipt names the current CONSENT_VERSION. A missing or unreadable receipt is false. */
export async function hasCurrentConsentReceipt(agentDir: string): Promise<boolean> {
  try {
    return (JSON.parse(await readFile(receiptPath(agentDir), "utf8")) as { version?: unknown }).version === CONSENT_VERSION;
  } catch {
    return false;
  }
}
