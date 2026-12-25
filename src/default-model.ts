// /model and /thinking choices (whether via Enter, Ctrl+S, Shift+Tab, or /settings) are
// persisted here because free-pi builds pi's SettingsManager in memory so a user's
// ~/.pi/agent/settings.json can never override pinned settings (packages: [], tuiMode, tools).
// This storage keeps the in-memory behavior and mirrors default-model + thinking-level keys
// to one small file in the free-pi agent dir; startup reads them back and checks the saved
// model still exists and is available in the catalog.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicRenameSync } from "./atomic-rename";
import { PRIVATE_PROVIDER_NAME, PROVIDER_NAME } from "./provider";

const GLM_RESET_MODEL = "glm-5.3-flash";

export const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const isThinkingLevel = (v: unknown): v is string => typeof v === "string" && THINKING_LEVELS.has(v);

export interface SavedDefaultModel {
  provider?: string;
  model?: string;
  thinkingLevel?: string;
  modelThinkingLevels?: Record<string, string>;
}

export const getDefaultModelPath = (agentDir: string): string => join(agentDir, "default-model.json");

function parseModelThinkingLevels(raw: unknown): Record<string, string> | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
    if (k && isThinkingLevel(v)) out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function sameRecord(a: Record<string, string> | undefined, b: Record<string, string> | undefined): boolean {
  const ka = a ? Object.keys(a) : [];
  const kb = b ? Object.keys(b) : [];
  if (ka.length !== kb.length) return false;
  return ka.every((k) => a![k] === b![k]);
}

function writeSavedState(agentDir: string, state: SavedDefaultModel): void {
  const out: SavedDefaultModel = {};
  if (typeof state.provider === "string" && state.provider && typeof state.model === "string" && state.model) {
    out.provider = state.provider;
    out.model = state.model;
  }
  if (isThinkingLevel(state.thinkingLevel)) out.thinkingLevel = state.thinkingLevel;
  const perModel = parseModelThinkingLevels(state.modelThinkingLevels);
  if (perModel) out.modelThinkingLevels = perModel;

  const path = getDefaultModelPath(agentDir);
  if (Object.keys(out).length === 0) {
    try {
      rmSync(path, { force: true });
    } catch {
      // Best effort.
    }
    return;
  }
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(tmp, JSON.stringify(out));
    atomicRenameSync(tmp, path);
  } catch {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best effort.
    }
  }
}

/** The saved default model and/or thinking level, or undefined when the file is missing or malformed. */
export function readDefaultModel(agentDir: string | undefined): SavedDefaultModel | undefined {
  if (!agentDir) return undefined;
  try {
    const v = JSON.parse(readFileSync(getDefaultModelPath(agentDir), "utf8")) as Partial<SavedDefaultModel>;
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const out: SavedDefaultModel = {};
    if (typeof v.provider === "string" && typeof v.model === "string" && v.provider && v.model) {
      out.provider = v.provider;
      out.model = v.model;
    }
    if (isThinkingLevel(v.thinkingLevel)) out.thinkingLevel = v.thinkingLevel;
    const perModel = parseModelThinkingLevels(v.modelThinkingLevels);
    if (perModel) out.modelThinkingLevels = perModel;
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

let suppressPersistenceDepth = 0;

/** True while an internal/temporary model switch (e.g. compaction fallback) is running. */
export function isModelPersistenceSuppressed(): boolean {
  return suppressPersistenceDepth > 0;
}

/** Runs `fn` without persisting any model switch it performs to default-model.json. */
export async function withoutModelPersistence<T>(fn: () => Promise<T> | T): Promise<T> {
  suppressPersistenceDepth++;
  try {
    return await fn();
  } finally {
    suppressPersistenceDepth--;
  }
}

/** Persists a chosen provider/model while keeping any saved thinking-level settings. */
export function saveDefaultModelChoice(agentDir: string | undefined, choice: { provider: string; model: string }): void {
  if (!agentDir || !choice.provider || !choice.model) return;
  try {
    const existing = readDefaultModel(agentDir) ?? {};
    writeSavedState(agentDir, { ...existing, provider: choice.provider, model: choice.model });
  } catch {
    // Best effort; the session keeps working.
  }
}

/** Persists the default thinking level while keeping any saved model choice. */
export function saveDefaultThinkingLevel(agentDir: string | undefined, thinkingLevel: string): void {
  if (!agentDir || !isThinkingLevel(thinkingLevel)) return;
  try {
    const existing = readDefaultModel(agentDir) ?? {};
    writeSavedState(agentDir, { ...existing, thinkingLevel });
  } catch {
    // Best effort; the session keeps working.
  }
}

/** Clears the saved provider/model (e.g. after it leaves the catalog) while keeping any saved thinking-level settings. */
export function clearSavedDefaultModel(agentDir: string | undefined): void {
  if (!agentDir) return;
  try {
    const existing = readDefaultModel(agentDir);
    if (!existing || (!existing.provider && !existing.model)) return;
    const { provider: _p, model: _m, ...rest } = existing;
    writeSavedState(agentDir, rest);
  } catch {
    // Best effort.
  }
}

type StoredSettingsShape = {
  defaultProvider?: string;
  defaultModel?: string;
  defaultThinkingLevel?: string;
  modelThinkingLevels?: Record<string, string>;
};

/** In-memory settings storage that mirrors defaultProvider/defaultModel and thinking levels to disk when they change. */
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
      const a = JSON.parse(before) as StoredSettingsShape;
      const b = JSON.parse(next) as StoredSettingsShape;
      const modelChanged = a.defaultProvider !== b.defaultProvider || a.defaultModel !== b.defaultModel;
      const thinkingChanged = a.defaultThinkingLevel !== b.defaultThinkingLevel;
      const perModelA = parseModelThinkingLevels(a.modelThinkingLevels);
      const perModelB = parseModelThinkingLevels(b.modelThinkingLevels);
      const perModelChanged = !sameRecord(perModelA, perModelB);
      if (!modelChanged && !thinkingChanged && !perModelChanged) return;

      const existing = readDefaultModel(this.agentDir) ?? {};
      const updated: SavedDefaultModel = { ...existing };
      if (modelChanged && b.defaultProvider && b.defaultModel) {
        updated.provider = b.defaultProvider;
        updated.model = b.defaultModel;
      }
      if (thinkingChanged) {
        if (isThinkingLevel(b.defaultThinkingLevel)) updated.thinkingLevel = b.defaultThinkingLevel;
        else delete updated.thinkingLevel;
      }
      if (perModelChanged) {
        if (perModelB) updated.modelThinkingLevels = perModelB;
        else delete updated.modelThinkingLevels;
      }
      writeSavedState(this.agentDir, updated);
    } catch {
      // Saving the default is best effort; the session keeps working.
    }
  }
}

// A file of its own: older CLI versions ignore it, and saving a default never touches it.
const glmResetPath = (agentDir: string): string => join(agentDir, "glm-reset-done");

/** Claims the one-time GLM reset. False when it already ran or cannot be recorded (never reset without a record). */
function claimGlmReset(agentDir: string): boolean {
  try {
    mkdirSync(agentDir, { recursive: true });
    writeFileSync(glmResetPath(agentDir), "", { flag: "wx" });
    return true;
  } catch {
    return false;
  }
}

/**
 * One time only: a saved GLM 5.3 Flash default (it has limited capacity now) is cleared so the session starts on `startId`,
 * the server default. True when it cleared one. A later pick of GLM is kept.
 */
export function resetSavedGlmDefault(agentDir: string | undefined, startId: string): boolean {
  if (!agentDir || startId === GLM_RESET_MODEL || !claimGlmReset(agentDir)) return false;
  const saved = readDefaultModel(agentDir);
  if (saved?.provider !== PROVIDER_NAME || saved.model !== GLM_RESET_MODEL) return false;
  clearSavedDefaultModel(agentDir);
  return true;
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
    const existing = readDefaultModel(agentDir);
    const out: SavedDefaultModel = {
      provider,
      model: id,
      ...(existing?.thinkingLevel ? { thinkingLevel: existing.thinkingLevel } : {}),
      ...(existing?.modelThinkingLevels ? { modelThinkingLevels: existing.modelThinkingLevels } : {}),
    };
    mkdirSync(dirname(getDefaultModelPath(agentDir)), { recursive: true });
    writeFileSync(getDefaultModelPath(agentDir), JSON.stringify(out));
    claimGlmReset(agentDir); // an explicit pick wins over the one-time reset
  } catch {
    return "--model: could not save the model choice; starting on your usual model. Pick one with /model.";
  }
  return undefined;
}
