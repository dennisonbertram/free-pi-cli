// Bring-your-own-key (BYO) providers. A turn that runs only on one of these shows no ads; a turn that also uses anything
// free-pi serves (a free-pi model, a free-pi subagent, a free-pi server tool) shows ads. The ids are pi's provider ids.
import { AsyncLocalStorage } from "node:async_hooks";

export const BYO_PROVIDER_IDS = ["openai", "anthropic", "opencode-go", "opencode", "openrouter"] as const;

export function isByoProvider(id: string | undefined): boolean {
  return id !== undefined && (BYO_PROVIDER_IDS as readonly string[]).includes(id);
}

export function isByoModel(model: { provider?: string } | undefined): boolean {
  return isByoProvider(model?.provider);
}

/**
 * Set to true only by the CLI's model-runtime wrapper (packages/cli/src/byo.ts guardModelRuntime), and only while pi assembles the
 * headers of a request whose provider is free-pi's AND whose endpoint is free-pi's API base. Nothing in the request (headers,
 * models.json, the selected model) can set it.
 */
export const freePiRequestScope = new AsyncLocalStorage<boolean>();

/**
 * True only inside the header hooks of a request that is going to free-pi's own API. Hooks add the JWT and every x-freepi-* /
 * x-turn-id / cost / tool-metadata header ONLY when this is true.
 */
export function isFreePiRequest(): boolean {
  return freePiRequestScope.getStore() === true;
}
