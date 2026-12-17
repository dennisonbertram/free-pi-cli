// /model Ctrl+S ("set as default") saves through pi's SettingsManager, but free-pi builds the
// manager in memory so a user's settings.json can never override the settings it pins
// (packages: [], tuiMode, tools). That dropped the saved default at exit. This storage keeps
// the in-memory behavior and mirrors only the two default-model keys to one small file in the
// free-pi agent dir; startup reads it back and checks the model still exists in the catalog.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { PRIVATE_PROVIDER_NAME, PROVIDER_NAME } from "./provider";

export interface SavedDefaultModel {
  provider: string;
  model: string;
}

export const getDefaultModelPath = (agentDir: string): string => join(agentDir, "default-model.json");

/** The saved default, or undefined when the file is missing or malformed. */
export function readDefaultModel(agentDir: string | undefined): SavedDefaultModel | undefined {
  if (!agentDir) return undefined;
  try {
    const v = JSON.parse(readFileSync(getDefaultModelPath(agentDir), "utf8")) as Partial<SavedDefaultModel>;
    return typeof v.provider === "string" && typeof v.model === "string" && v.provider && v.model
      ? { provider: v.provider, model: v.model }
      : undefined;
  } catch {
    return undefined;
  }
}

/** In-memory settings storage that also writes defaultProvider/defaultModel to disk when they change. */
export class DefaultModelStorage {
  private global: string | undefined;
  private project: string | undefined;
  constructor(private readonly agentDir: string | undefined) {}

  withLock(scope: "global" | "project", fn: (current: string | undefined) => string | undefined): void {
    const next = fn(scope === "global" ? this.global : this.project);
    if (next === undefined) return;
    if (scope === "project") {
      this.project = next;
      return;
    }
    const before = this.global;
    this.global = next;
    if (before === undefined || !this.agentDir) return; // the first write is the startup seed
    try {
      const a = JSON.parse(before) as Partial<SavedDefaultModel> & { defaultProvider?: string; defaultModel?: string };
      const b = JSON.parse(next) as typeof a;
      if (a.defaultProvider === b.defaultProvider && a.defaultModel === b.defaultModel) return;
      if (!b.defaultProvider || !b.defaultModel) return;
      mkdirSync(dirname(getDefaultModelPath(this.agentDir)), { recursive: true });
      writeFileSync(getDefaultModelPath(this.agentDir), JSON.stringify({ provider: b.defaultProvider, model: b.defaultModel }));
    } catch {
      // Saving the default is best effort; the session keeps working.
    }
  }
}

/**
 * `--model <id>`: save `id` as the default model when the served catalog lists it, so the session starts on it (buildSettingsManager
 * reads the saved default). Returns a note for the user when the id is not served; nothing is saved then.
 */
export function applyStartModel(
  agentDir: string,
  id: string | undefined,
  served: ReadonlyArray<{ id: string }>,
  privateServed: ReadonlyArray<{ id: string }> = [],
): string | undefined {
  const inMain = Boolean(id && served.some((m) => m.id === id));
  const inPrivate = Boolean(id && privateServed.some((m) => m.id === id));
  if (!id || (!inMain && !inPrivate)) {
    return `--model: ${id ? `"${id}" is not an available model` : "give a model id"}; starting on your usual model. Pick one with /model.`;
  }
  const provider = inMain ? PROVIDER_NAME : PRIVATE_PROVIDER_NAME;
  try {
    mkdirSync(dirname(getDefaultModelPath(agentDir)), { recursive: true });
    writeFileSync(getDefaultModelPath(agentDir), JSON.stringify({ provider, model: id }));
  } catch {
    return "--model: could not save the model choice; starting on your usual model. Pick one with /model.";
  }
  return undefined;
}
