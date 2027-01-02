// Opt-out config at ~/.free-pi/config.json. Readers fail open — a broken file
// can never silently disable the version check's safety net: autoUpdate and
// choicePrompts default ON (only strict `false` turns them off), and
// spendBonusCredits defaults to ask (only strict `true` means auto).
// writeSpendBonusCredits is the file's only writer: it preserves every other
// key, creates the folder when missing, and renames a sibling temp file into
// place.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { atomicRenameSync } from "./atomic-rename";

export function readAutoUpdate(configPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    const autoUpdate = (parsed as { autoUpdate?: unknown } | null)?.autoUpdate;
    return autoUpdate !== false;
  } catch {
    return true;
  }
}

/** Off-switch for ask_user: only an owner-set `{"choicePrompts":false}` turns it off. Fails open (true). */
export function readChoicePrompts(configPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    return (parsed as { choicePrompts?: unknown } | null)?.choicePrompts !== false;
  } catch {
    return true;
  }
}

/** Off-switch for Herdr pane reports: only `{"herdr":false}` turns it off. Fails open (true). */
export function readHerdrEnabled(configPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    return (parsed as { herdr?: unknown } | null)?.herdr !== false;
  } catch {
    return true;
  }
}

/** Automatic guides: on unless `{"autoGuides":false}` (written by /guides off). A file that cannot be read may hold that `false`, so it counts as off. */
export function readAutoGuides(configPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    return (parsed as { autoGuides?: unknown } | null)?.autoGuides !== false;
  } catch (err) {
    return (err as { code?: unknown })?.code === "ENOENT";
  }
}

/** Saved-credits gate: strict `true` = auto (never ask); absent, false, or an unreadable file = ask. */
export function readSpendBonusCredits(configPath: string): boolean {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    return (parsed as { spendBonusCredits?: unknown } | null)?.spendBonusCredits === true;
  } catch {
    return false;
  }
}

/** Secret Shield preference: `true` = enabled, `false` = disabled, `undefined` = not yet asked. */
export function readSecretShield(configPath: string): boolean | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    const v = (parsed as { secretShield?: unknown } | null)?.secretShield;
    return typeof v === "boolean" ? v : undefined;
  } catch {
    return undefined;
  }
}

function writeConfigKey(configPath: string, key: string, value: unknown): boolean {
  const tmpPath = `${configPath}.${process.pid}.tmp`;
  try {
    let parsed: Record<string, unknown> = {};
    try {
      const existing: unknown = JSON.parse(readFileSync(configPath, "utf8"));
      if (existing !== null && typeof existing === "object" && !Array.isArray(existing)) parsed = existing as Record<string, unknown>;
    } catch (err) {
      // Only "does not exist" starts fresh. An unreadable or unparseable existing file writes nothing.
      if ((err as { code?: unknown })?.code !== "ENOENT") return false;
    }
    parsed[key] = value;
    mkdirSync(dirname(configPath), { recursive: true });
    writeFileSync(tmpPath, `${JSON.stringify(parsed, null, 2)}\n`);
    atomicRenameSync(tmpPath, configPath);
    return true;
  } catch {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best effort: a leftover temp file is overwritten by the next write.
    }
    return false;
  }
}

/** Saved TIMP deposit & daily spending limit in USD from ~/.free-pi/config.json (`timp.budgetUsd`). */
export function readTimpBudgetUsd(configPath: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    const v = (parsed as { timp?: { budgetUsd?: unknown } } | null)?.timp?.budgetUsd;
    if (typeof v === "string" && v.trim()) return v.trim();
    if (typeof v === "number" && Number.isFinite(v) && v > 0) return String(v);
    return undefined;
  } catch {
    return undefined;
  }
}

/** Saved TIMP RPC URL override from ~/.free-pi/config.json (`timp.rpcUrl`). */
export function readTimpRpcUrl(configPath: string): string | undefined {
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    const v = (parsed as { timp?: { rpcUrl?: unknown } } | null)?.timp?.rpcUrl;
    return typeof v === "string" && v.trim() ? v.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** Persists `timp.budgetUsd` in ~/.free-pi/config.json while preserving every other key. */
export function writeTimpBudgetUsd(configPath: string, budgetUsd: number): boolean {
  let existingTimp: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(readFileSync(configPath, "utf8"));
    const t = (parsed as { timp?: unknown } | null)?.timp;
    if (t && typeof t === "object" && !Array.isArray(t)) existingTimp = { ...(t as Record<string, unknown>) };
  } catch {}
  existingTimp.budgetUsd = budgetUsd;
  return writeConfigKey(configPath, "timp", existingTimp);
}

/**
 * Sets spendBonusCredits and keeps every other key (notably autoUpdate and choicePrompts). Creates the folder when
 * missing, writes a per-process sibling temp file (so two CLIs cannot rename each other's) and renames it into place.
 * An existing file that cannot be read — a permission error, malformed JSON — is left alone: the user may have
 * hand-edited it, so nothing is written over it. Only a missing file starts a new object. Never throws; false on
 * failure.
 */
export function writeSpendBonusCredits(configPath: string, value: boolean): boolean {
  return writeConfigKey(configPath, "spendBonusCredits", value);
}

/** Persists `secretShield` in ~/.free-pi/config.json while preserving every other key. */
export function writeSecretShield(configPath: string, value: boolean): boolean {
  return writeConfigKey(configPath, "secretShield", value);
}

/** Persists `autoGuides` in ~/.free-pi/config.json while preserving every other key. */
export function writeAutoGuides(configPath: string, value: boolean): boolean {
  return writeConfigKey(configPath, "autoGuides", value);
}
