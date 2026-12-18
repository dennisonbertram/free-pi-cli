import { homedir } from "node:os";
import { join } from "node:path";

// Fully separate from pi's own `~/.pi/agent` so an existing pi install (and
// its credentials/settings/sessions) is never touched by free-pi-cli.
const FREE_PI_DIR_NAME = ".free-pi";

export function getFreePiAgentDir(): string {
  return join(homedir(), FREE_PI_DIR_NAME, "agent");
}

export function getCredentialsPath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "credentials.json");
}

/** 0.2.6: the last CLI version whose "what's new" the user has already seen. */
export function getLastSeenVersionPath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "last-seen-version");
}

/** The newest available CLI version whose pre-update "what's new" offer was already shown. */
export function getLastSeenUpdateOfferPath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "last-seen-update-offer");
}

/** The index of the last startup tip shown, so it is not repeated back to back. */
export function getLastTipPath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "last-tip");
}

/** The opt-out config file, `~/.free-pi/config.json`. Written only by writeSpendBonusCredits (cli-config.ts). */
export function getConfigPath(): string {
  return join(homedir(), FREE_PI_DIR_NAME, "config.json");
}

/** How tool calls are shown (/tools): compact, full or hidden. */
export function getToolModePath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "tools-mode");
}

/** Local reversible KV vault for Secret Shield (~/.free-pi/agent/secret-vault.json, 0o600). */
export function getSecretVaultPath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "secret-vault.json");
}

/** Per-repo /dream consolidation watermarks and nudge timestamps. */
export function getDreamStatePath(agentDir: string = getFreePiAgentDir()): string {
  return join(agentDir, "dream-state.json");
}
