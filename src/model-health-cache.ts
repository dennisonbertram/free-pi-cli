// Cached, non-blocking catalog route-health for the /model picker.
// Seeded from /client-version `healthy` (already on the startup payload).
// A hung refresh must never delay CLI startup or request admission.

const cache = new Map<string, boolean>();

/** Copy `healthy` flags from a catalog list. Sync; never awaits. */
export function seedModelHealthCache(models: Array<{ id: string; healthy?: boolean }>): void {
  for (const m of models) {
    if (typeof m.healthy === "boolean") cache.set(m.id, m.healthy);
  }
}

/** Last known health. undefined = unknown (do not mark). Stale is fine. */
export function cachedModelHealth(id: string): boolean | undefined {
  return cache.get(id);
}

/**
 * Fire-and-forget refresh. Callers must not await this on the startup or
 * admission path. A never-resolving refresh cannot stall the caller.
 */
export function refreshModelHealthInBackground(
  refresh: () => Promise<Array<{ id: string; healthy?: boolean }>>,
): void {
  void Promise.resolve()
    .then(() => refresh())
    .then(seedModelHealthCache)
    .catch(() => {});
}

export function resetModelHealthCacheForTests(): void {
  cache.clear();
}
