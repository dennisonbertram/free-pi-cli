// Every new chat starts on the server's default model (owner, 2027-01-02): a picked model belongs to its own chat, and pi
// restores it from the session file on resume. Only the thinking level (global and per model) is remembered across chats.
// free-pi builds pi's SettingsManager in memory so a user's ~/.pi/agent/settings.json can never override pinned settings
// (packages: [], tuiMode, tools); this storage mirrors the thinking-level keys to one small file in the free-pi agent dir.
// The file is still called default-model.json: older versions also saved a provider and model there. Those keys are ignored
// and go away the next time a thinking level is saved.
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { atomicRenameSync } from "./atomic-rename";
import { PRIVATE_PROVIDER_NAME, PROVIDER_NAME } from "./provider";

export const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const isThinkingLevel = (v: unknown): v is string => typeof v === "string" && THINKING_LEVELS.has(v);

export interface SavedThinking {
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

function writeSavedState(agentDir: string, state: SavedThinking): void {
  const out: SavedThinking = {};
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

/** The saved thinking levels, or undefined when the file is missing, malformed or holds none. */
export function readSavedThinking(agentDir: string | undefined): SavedThinking | undefined {
  if (!agentDir) return undefined;
  try {
    const v = JSON.parse(readFileSync(getDefaultModelPath(agentDir), "utf8")) as Partial<SavedThinking>;
    if (!v || typeof v !== "object" || Array.isArray(v)) return undefined;
    const out: SavedThinking = {};
    if (isThinkingLevel(v.thinkingLevel)) out.thinkingLevel = v.thinkingLevel;
    const perModel = parseModelThinkingLevels(v.modelThinkingLevels);
    if (perModel) out.modelThinkingLevels = perModel;
    return Object.keys(out).length > 0 ? out : undefined;
  } catch {
    return undefined;
  }
}

/** Persists the default thinking level while keeping the per-model ones. */
export function saveDefaultThinkingLevel(agentDir: string | undefined, thinkingLevel: string): void {
  if (!agentDir || !isThinkingLevel(thinkingLevel)) return;
  try {
    const existing = readSavedThinking(agentDir) ?? {};
    writeSavedState(agentDir, { ...existing, thinkingLevel });
  } catch {
    // Best effort; the session keeps working.
  }
}

type StoredSettingsShape = {
  defaultThinkingLevel?: string;
  modelThinkingLevels?: Record<string, string>;
};

/** In-memory settings storage that mirrors thinking levels to disk when they change. */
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
      const thinkingChanged = a.defaultThinkingLevel !== b.defaultThinkingLevel;
      const perModelA = parseModelThinkingLevels(a.modelThinkingLevels);
      const perModelB = parseModelThinkingLevels(b.modelThinkingLevels);
      const perModelChanged = !sameRecord(perModelA, perModelB);
      if (!thinkingChanged && !perModelChanged) return;

      const existing = readSavedThinking(this.agentDir) ?? {};
      const updated: SavedThinking = { ...existing };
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
      // Saving the level is best effort; the session keeps working.
    }
  }
}

/** The model an explicit `--model <id>` starts this launch on, or a note for the user when the id cannot be used. */
export function resolveStartModel(
  id: string | undefined,
  served: ReadonlyArray<{ id: string; unavailable?: boolean }>,
  privateServed: ReadonlyArray<{ id: string; unavailable?: boolean }> = [],
): { start: { provider: string; model: string } } | { problem: string } {
  const main = served.find((m) => m.id === id);
  const found = main ?? privateServed.find((m) => m.id === id);
  if (!id || !found || found.unavailable) {
    return { problem: `--model: ${id ? `"${id}" is not an available model` : "give a model id"}; starting on the default model. Pick one with /model.` };
  }
  return { start: { provider: main ? PROVIDER_NAME : PRIVATE_PROVIDER_NAME, model: id } };
}
