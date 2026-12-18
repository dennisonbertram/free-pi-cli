// First-launch interactive prompt for Secret Shield.
// Shown once when ~/.free-pi/config.json has no `secretShield` preference yet
// and stdout/stdin are a real interactive TTY.
import { readOneKeypress } from "./resume-on-launch";

export const SECRET_SHIELD_PROMPT_TEXT = [
  "",
  "Secret Shield (best-effort local protection)",
  "  Strips API keys, private keys, and crypto seed phrases before they leave",
  "  your machine, and restores them locally in replies and tool calls.",
  "  Keys stay only on this device (~/.free-pi/agent). Change anytime: /secret-shield",
  "",
  "Enable Secret Shield? [Y/n] ",
].join("\n");

export function parseSecretShieldKey(raw: string): "enable" | "disable" | "aborted" | undefined {
  if (raw === "\r" || raw === "\n" || raw === "y" || raw === "Y") return "enable";
  if (raw === "n" || raw === "N" || raw === "\x1b") return "disable";
  if (raw === "\x03") return "aborted";
  return undefined;
}

export async function promptSecretShieldInteractive(): Promise<"enable" | "disable" | "aborted"> {
  let prompt = SECRET_SHIELD_PROMPT_TEXT;
  for (;;) {
    const choice = parseSecretShieldKey(await readOneKeypress(prompt));
    prompt = "";
    if (choice) return choice;
  }
}
