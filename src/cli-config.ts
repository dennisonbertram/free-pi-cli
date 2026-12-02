// Read-only opt-out config. Never creates or writes the file —
// the default (autoUpdate on) needs no state on disk, only an owner-set
// `{"autoUpdate":false}` does. Fails open to `true` on any read/parse error
// so a broken config file can never silently disable the version check's
// safety net.
import { readFileSync } from "node:fs";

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
