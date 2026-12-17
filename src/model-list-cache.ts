// Resilience for the startup GET /client-version (#2436). When that check fails the model picker would silently
// shrink to one model. This keeps the last good model list (only `models` and `fusion`) in the agent dir, keyed by
// server origin and a SHA-256 of the token (stored credentials have no account id; the token itself is never saved),
// and wraps the check so every call site gets the same fallback, retry and one-line notice.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClientVersionResponseSchema } from "@freepi/shared";
import { atomicRenameSync } from "./atomic-rename";
import type { ClientVersionCheck } from "./update-check";

const ListSchema = ClientVersionResponseSchema.pick({ models: true, fusion: true });
type SavedList = { models: NonNullable<ClientVersionCheck["models"]>; fusion?: ClientVersionCheck["fusion"] };

export const STALE_LIST_NOTE = "Could not refresh the model list, so this is the last saved one. Prices may have changed.";
export const NO_LIST_NOTE = "Could not load the full model list. Restart Freepi to try again.";

/** A model can turn from free to paid, so an older list is not trusted. */
const MAX_AGE_MS = 24 * 3_600_000;

const cachePath = (agentDir: string) => join(agentDir, "model-list-cache.json");
function accountKeySegment(jwt: string | null | undefined): string {
  if (!jwt) return "";
  const parts = jwt.split(".");
  if (parts.length === 3 && parts[1]) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as { sub?: unknown };
      if (typeof payload.sub === "string" && payload.sub) return `sub:${payload.sub}`;
    } catch {
      // Not a decodable JWT; fall through to token hashing.
    }
  }
  return `tok:${jwt}`;
}
const keyOf = (origin: string, jwt: string | null | undefined) =>
  createHash("sha256").update(`${origin}\0${accountKeySegment(jwt)}`).digest("hex");

function load(agentDir: string, key: string): SavedList | undefined {
  try {
    const f = JSON.parse(readFileSync(cachePath(agentDir), "utf8")) as { key?: unknown; saved_at?: unknown };
    if (f.key !== key || typeof f.saved_at !== "number") return undefined;
    const age = Date.now() - f.saved_at;
    if (age < 0 || age > MAX_AGE_MS) return undefined;
    const parsed = ListSchema.safeParse(f);
    return parsed.success && parsed.data.models?.length ? { models: parsed.data.models, fusion: parsed.data.fusion } : undefined;
  } catch {
    return undefined;
  }
}

function save(agentDir: string, key: string, list: SavedList): void {
  try {
    mkdirSync(agentDir, { recursive: true });
    const tmp = `${cachePath(agentDir)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ key, saved_at: Date.now(), ...list }));
    atomicRenameSync(tmp, cachePath(agentDir));
  } catch {
    // Best effort; the session keeps working.
  }
}

/** Wraps the injected check. `addNote`/`dropNote` queue and retract the startup line. */
export function withModelListFallback(opts: {
  check: (jwt: string | null) => Promise<ClientVersionCheck>;
  agentDir: string;
  origin: string;
  addNote: (text: string) => void;
  dropNote: (text: string) => void;
}): ((jwt: string | null) => Promise<ClientVersionCheck>) & { fromSavedList: () => boolean } {
  let usingSaved = false; // the latest check served the saved list
  let good: { key: string; list: SavedList } | undefined; // a good list from earlier in this run
  let shown: string | undefined;
  const setNote = (text: string | undefined) => {
    if (text === shown) return;
    if (shown) opts.dropNote(shown);
    shown = text;
    if (text) opts.addNote(text);
  };
  const run = async (jwt: string | null): Promise<ClientVersionCheck> => {
    usingSaved = false;
    const key = keyOf(opts.origin, jwt);
    let r = await opts.check(jwt).catch((): ClientVersionCheck => ({ action: "ok", failed: true }));
    const saved = good?.key === key ? good.list : load(opts.agentDir, key);
    if (r.failed && !saved) r = await opts.check(jwt).catch((): ClientVersionCheck => ({ action: "ok", failed: true }));
    if (!r.failed) {
      setNote(undefined);
      if (r.models?.length) {
        good = { key, list: { models: r.models, fusion: r.fusion } };
        save(opts.agentDir, key, good.list);
      }
      return r;
    }
    if (saved) {
      usingSaved = true;
      setNote(STALE_LIST_NOTE);
      return { ...r, models: saved.models, ...(saved.fusion ? { fusion: saved.fusion } : {}) };
    }
    setNote(NO_LIST_NOTE);
    return r;
  };
  return Object.assign(run, { fromSavedList: () => usingSaved });
}
